import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MapContainer, Marker, Popup, TileLayer, Tooltip, useMap } from 'react-leaflet'
import MarkerClusterGroup from 'react-leaflet-cluster'
import 'react-leaflet-cluster/dist/assets/MarkerCluster.css'
import 'react-leaflet-cluster/dist/assets/MarkerCluster.Default.css'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Copy, LocateFixed, Search, Truck } from 'lucide-react'
import toast from 'react-hot-toast'
import { supabase } from '../lib/supabase'
import { fetchFleetTracker } from '../lib/tracker'
import { useAuth } from '../context/useAuth'
import { useCity } from '../context/useCity'
import '../components/stop-map.css'
import './CrewMap.css'

// ── icons ────────────────────────────────────────────────────────────────────

const DESIG_COLORS = [
  '#3471b8', '#1e874b', '#b7791f', '#c0392b',
  '#7c3aed', '#0e7490', '#be185d', '#854d0e',
]
const desigColorMap = {}
let colorIdx = 0
function desigColor(desig) {
  const key = (desig || '').trim().toLowerCase() || '__none__'
  if (!desigColorMap[key]) desigColorMap[key] = DESIG_COLORS[colorIdx++ % DESIG_COLORS.length]
  return desigColorMap[key]
}

function crewPin(desig, label) {
  const color = desigColor(desig)
  const esc = String(label || '').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return L.divIcon({
    className: 'cm-pin-icon',
    html: `<div class="cm-pin-wrap"><svg width="35" height="44" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" style="fill:${color};filter:drop-shadow(0 3px 6px rgba(0,0,0,0.5));display:block;flex-shrink:0;min-width:35px"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg><div class="cm-pin-label" style="background:${color}">${esc}</div></div>`,
    iconSize: [35, 44],
    iconAnchor: [18, 44],
    popupAnchor: [18, -46],
  })
}

const STATUS_COLOR = { green: '#1e874b', red: '#c0392b', yellow: '#b7791f', blue: '#6b7280' }

function vehiclePin(label, status) {
  const color = STATUS_COLOR[status] || '#6b7280'
  const esc = String(label || '').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  return L.divIcon({
    className: 'cm-pin-icon',
    html: `<div class="cm-veh-wrap"><div class="cm-veh-dot" style="background:${color}">🚐</div><div class="cm-veh-label" style="background:${color}">${esc}</div></div>`,
    iconSize: [32, 32],
    iconAnchor: [16, 16],
    popupAnchor: [0, -20],
  })
}

function airportPin() {
  return L.divIcon({
    className: 'cm-pin-icon',
    html: `<div class="cm-airport-wrap"><div class="cm-airport-dot">✈</div></div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 18],
    popupAnchor: [0, -20],
  })
}

// ── map helpers ───────────────────────────────────────────────────────────────

function FixSize() {
  const map = useMap()
  useEffect(() => {
    const fix = () => { try { map.invalidateSize() } catch { /* ignore */ } }
    const t1 = setTimeout(fix, 0)
    const t2 = setTimeout(fix, 300)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fix) : null
    ro?.observe(map.getContainer())
    return () => { clearTimeout(t1); clearTimeout(t2); ro?.disconnect() }
  }, [map])
  return null
}

function FitAll({ pts }) {
  const map = useMap()
  const done = useRef(false)
  useEffect(() => {
    if (done.current || !pts.length) return
    done.current = true
    setTimeout(() => {
      try {
        map.invalidateSize()
        if (pts.length === 1) map.setView([pts[0][0], pts[0][1]], 14)
        else map.fitBounds(L.latLngBounds(pts).pad(0.2))
      } catch { /* ignore */ }
    }, 250)
  }, [map, pts])
  return null
}

function FlyTo({ target }) {
  const map = useMap()
  useEffect(() => {
    if (!target) return
    try { map.flyTo([target.lat, target.lng], Math.max(map.getZoom(), 15), { duration: 0.7 }) }
    catch { /* ignore */ }
  }, [map, target])
  return null
}

// ── page ──────────────────────────────────────────────────────────────────────

export default function CrewMap() {
  const { can } = useAuth()
  const { cityId, allCities } = useCity()

  const [crew, setCrew]           = useState([])
  const [loading, setLoading]     = useState(true)
  const [search, setSearch]       = useState('')
  const [desigFilter, setDesigFilter] = useState('')
  const [flyTarget, setFlyTarget] = useState(null)
  const [selectedId, setSelectedId]   = useState(null)
  const [clustered, setClustered]     = useState(true)
  const [showVehicles, setShowVehicles] = useState(false)
  const [liveVehicles, setLiveVehicles] = useState([])  // { vehicle_no, lat, lng, status, speed }

  // ── fetch ───────────────────────────────────────────────────────────────────
  useEffect(() => {
    if (!can('crew', 'view')) { setLoading(false); return }
    setLoading(true)
    let q = supabase
      .from('crew')
      .select('id, name, stop_name, stop_lat, stop_lng, designation, airport_km, city_id, city:cities(id, name)')
      .eq('is_active', true)
      .order('name')
    if (cityId) q = q.eq('city_id', cityId)
    q.then(({ data }) => { setCrew(data ?? []); setLoading(false) })
  }, [cityId, can])

  // ── live vehicle positions (polls every 15s when showVehicles is on) ────────
  const allCitiesRef = useRef(allCities)
  useEffect(() => { allCitiesRef.current = allCities }, [allCities])

  useEffect(() => {
    if (!showVehicles) { setLiveVehicles([]); return }
    let alive = true
    let retryTimer = null

    const load = async () => {
      const cities = allCitiesRef.current
      const scoped = cityId ? cities.filter((c) => c.id === cityId) : cities
      const urls = scoped.map((c) => c.tracker_url).filter(Boolean)
      if (!urls.length) return

      const results = await Promise.all(urls.map(fetchFleetTracker))
      const all = results.flat()
      const byPlate = {}
      all.forEach((v) => { if (v.name) byPlate[v.name.trim().toUpperCase()] = v })
      const vehicles = Object.values(byPlate)

      if (!alive) return
      setLiveVehicles(vehicles)

      // AI Track server returns empty items on first cold request — retry once
      // after 2 s so the user doesn't wait the full 15 s polling interval
      if (vehicles.length === 0 && alive) {
        retryTimer = setTimeout(() => { if (alive) load() }, 2000)
      }
    }

    load()
    const t = setInterval(load, 15000)
    return () => { alive = false; clearInterval(t); clearTimeout(retryTimer) }
  }, [showVehicles, cityId])  // allCities via ref — no restart on reference change

  // ── derived ─────────────────────────────────────────────────────────────────
  const designations = useMemo(
    () => [...new Set(crew.map((c) => c.designation).filter(Boolean))].sort(),
    [crew],
  )

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return crew.filter((c) => {
      if (desigFilter && c.designation !== desigFilter) return false
      if (!q) return true
      return (
        c.name.toLowerCase().includes(q) ||
        (c.stop_name ?? '').toLowerCase().includes(q) ||
        (c.designation ?? '').toLowerCase().includes(q)
      )
    })
  }, [crew, search, desigFilter])

  const withCoords = useMemo(
    () => filtered.filter((c) => Number.isFinite(c.stop_lat) && Number.isFinite(c.stop_lng)),
    [filtered],
  )
  const noCoords = useMemo(
    () => filtered.filter((c) => !Number.isFinite(c.stop_lat) || !Number.isFinite(c.stop_lng)),
    [filtered],
  )

  const allPts = useMemo(() => withCoords.map((c) => [c.stop_lat, c.stop_lng]), [withCoords])

  // visible airports (from allCities, scoped to current city filter)
  const airports = useMemo(() => {
    const cities = cityId
      ? allCities.filter((c) => c.id === cityId)
      : allCities
    return cities.filter((c) => Number.isFinite(c.airport_lat) && Number.isFinite(c.airport_lng))
  }, [allCities, cityId])

  // ── handlers ────────────────────────────────────────────────────────────────
  const copyCrew = useCallback((c) => {
    navigator.clipboard.writeText(`${c.stop_lat}, ${c.stop_lng}`)
      .then(() => toast.success('Coordinates copied'))
      .catch(() => toast.error('Copy failed'))
  }, [])

  const selectCrew = useCallback((c) => {
    if (!Number.isFinite(c.stop_lat)) { toast('No location saved for this crew member'); return }
    setSelectedId(c.id)
    setFlyTarget({ lat: c.stop_lat, lng: c.stop_lng })
  }, [])

  if (!can('crew', 'view')) return <div className="page"><p className="muted">No access.</p></div>

  return (
    <div className="page cm-page">

      {/* ── header ─────────────────────────────────────────────── */}
      <div className="page-head">
        <h1 className="page-title">Crew Map</h1>
        <div className="cm-stats">
          <span>{loading ? '…' : withCoords.length} on map</span>
          {noCoords.length > 0 && <span className="cm-no-loc">{noCoords.length} no location</span>}
        </div>
        <button
          className={`cm-cluster-btn${showVehicles ? ' active' : ''}`}
          onClick={() => setShowVehicles((v) => !v)}
        >
          <Truck size={13} /> Vehicles {showVehicles && liveVehicles.length > 0 && `(${liveVehicles.length})`}
        </button>
        <button
          className={`cm-cluster-btn${clustered ? ' active' : ''}`}
          onClick={() => setClustered((v) => !v)}
        >
          {clustered ? 'Grouped' : 'Ungrouped'}
        </button>
      </div>

      {/* ── body: left list + map ────────────────────────────────── */}
      <div className="cm-layout">

        {/* left panel */}
        <div className="cm-list">

          {/* search */}
          <div className="cm-search">
            <Search size={13} className="cm-search-icon" />
            <input
              className="cm-search-input"
              placeholder="Search…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button className="cm-search-clear" onClick={() => setSearch('')}>✕</button>
            )}
          </div>

          {/* designation filter */}
          {designations.length > 0 && (
            <select
              className="input cm-desig-select"
              value={desigFilter}
              onChange={(e) => setDesigFilter(e.target.value)}
            >
              <option value="">All designations</option>
              {designations.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
          )}

          {/* legend: designation → color */}
          {designations.length > 1 && !desigFilter && (
            <div className="cm-legend">
              {designations.map((d) => (
                <span key={d} className="cm-legend-item">
                  <svg viewBox="0 0 24 24" width="11" height="11" style={{ fill: desigColor(d), flexShrink: 0 }}><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                  {d}
                </span>
              ))}
            </div>
          )}

          {/* crew list */}
          <div className="cm-list-scroll">
            {loading && <span className="cm-list-empty">Loading…</span>}

            {!loading && filtered.length === 0 && (
              <span className="cm-list-empty">No crew found.</span>
            )}

            {withCoords.map((c) => (
              <button
                key={c.id}
                className={`cm-row${selectedId === c.id ? ' on' : ''}`}
                onClick={() => selectCrew(c)}
                title={c.stop_name || c.name}
              >
                <span className="cm-row-pin-icon" style={{ color: desigColor(c.designation) }}>
                  <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                </span>
                <span className="cm-row-info">
                  <span className="cm-row-name">{c.name}</span>
                  <span className="cm-row-meta">
                    {c.stop_name && <span>{c.stop_name}</span>}
                    {c.airport_km != null && <span className="cm-row-km">{Number(c.airport_km).toFixed(1)} km</span>}
                  </span>
                </span>
                <LocateFixed size={12} className="cm-row-fly" />
              </button>
            ))}

            {noCoords.length > 0 && (
              <>
                <div className="cm-list-divider">No location saved</div>
                {noCoords.map((c) => (
                  <div key={c.id} className="cm-row cm-row-noloc">
                    <span className="cm-row-pin-icon">
                      <svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                    </span>
                    <span className="cm-row-info">
                      <span className="cm-row-name">{c.name}</span>
                      {c.designation && <span className="cm-row-stop">{c.designation}</span>}
                    </span>
                  </div>
                ))}
              </>
            )}
          </div>
        </div>

        {/* map */}
        <div className="cm-map">
          <MapContainer
            center={[31.5, 74.3]}
            zoom={10}
            scrollWheelZoom
            style={{ height: '100%', width: '100%' }}
          >
            <TileLayer
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            />
            <FixSize />
            <FitAll pts={allPts} />
            <FlyTo target={flyTarget} />

            {/* airport markers */}
            {airports.map((city) => (
              <Marker key={city.id} position={[city.airport_lat, city.airport_lng]} icon={airportPin()}>
                <Tooltip permanent direction="top" offset={[0, -16]} className="cm-airport-tooltip">
                  {city.airport_name || `${city.name} Airport`}
                </Tooltip>
              </Marker>
            ))}

            {/* live vehicle markers */}
            {showVehicles && liveVehicles.map((v) => (
              <Marker
                key={v.id}
                position={[v.lat, v.lng]}
                icon={vehiclePin(v.name, v.status)}
              >
                <Popup className="cm-popup-wrap">
                  <div className="cm-popup">
                    <strong className="cm-popup-name">{v.name}</strong>
                    <span className="cm-popup-row cm-popup-desig" style={{ color: STATUS_COLOR[v.status] || '#6b7280' }}>
                      {v.status === 'green' ? 'Moving' : v.status === 'red' ? 'Stopped' : v.status === 'yellow' ? 'Engine on' : 'Offline'}
                    </span>
                    {v.speed > 0 && <span className="cm-popup-row">{v.speed} km/h</span>}
                    {v.address && <span className="cm-popup-row cm-popup-city">{v.address}</span>}
                  </div>
                </Popup>
              </Marker>
            ))}

            {/* crew markers — grouped or individual based on toggle */}
            {(() => {
              const markers = withCoords.map((c) => {
                const label = c.stop_name ? `${c.name} - ${c.stop_name}` : c.name
                return (
                  <Marker
                    key={c.id}
                    position={[c.stop_lat, c.stop_lng]}
                    icon={crewPin(c.designation, label)}
                    eventHandlers={{ click: () => setSelectedId(c.id) }}
                  >
                    <Popup className="cm-popup-wrap">
                      <div className="cm-popup">
                        <strong className="cm-popup-name">{c.name}</strong>
                        {c.stop_name   && <span className="cm-popup-row">{c.stop_name}</span>}
                        {c.designation && <span className="cm-popup-row cm-popup-desig"
                          style={{ color: desigColor(c.designation) }}>{c.designation}</span>}
                        {c.city?.name  && <span className="cm-popup-row cm-popup-city">{c.city.name}</span>}
                        {c.airport_km != null && (
                          <span className="cm-popup-row cm-popup-km">
                            Airport: {Number(c.airport_km).toFixed(2)} km
                          </span>
                        )}
                        <span className="cm-popup-coords">
                          {c.stop_lat.toFixed(6)}, {c.stop_lng.toFixed(6)}
                        </span>
                        <button className="btn cm-copy-btn" onClick={() => copyCrew(c)}>
                          <Copy size={13} /> Copy Coordinates
                        </button>
                      </div>
                    </Popup>
                  </Marker>
                )
              })
              return clustered
                ? <MarkerClusterGroup chunkedLoading maxClusterRadius={60} showCoverageOnHover={false}>{markers}</MarkerClusterGroup>
                : markers
            })()}
          </MapContainer>
        </div>
      </div>
    </div>
  )
}

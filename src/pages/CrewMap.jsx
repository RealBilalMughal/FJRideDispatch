import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MapContainer, Marker, Popup, TileLayer, Tooltip, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Copy, Search } from 'lucide-react'
import toast from 'react-hot-toast'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/useAuth'
import { useCity } from '../context/useCity'
import '../components/stop-map.css'
import './CrewMap.css'

// small accent dot — permanent tooltip carries the label
const DOT_ICON = L.divIcon({
  className: 'cm-dot-icon',
  html: '<div class="cm-dot"></div>',
  iconSize: [12, 12],
  iconAnchor: [6, 6],
  popupAnchor: [0, -10],
})

// Fit all visible markers into view (runs once on initial load)
function FitAll({ markers, done }) {
  const map = useMap()
  const fittedRef = useRef(false)
  useEffect(() => {
    if (fittedRef.current || !markers.length) return
    fittedRef.current = true
    const bounds = L.latLngBounds(markers.map((m) => [m.stop_lat, m.stop_lng]))
    map.fitBounds(bounds, { padding: [48, 48], maxZoom: 14 })
    done()
  }, [markers, map, done])
  return null
}

function FixSize() {
  const map = useMap()
  useEffect(() => {
    const fix = () => map.invalidateSize()
    const t1 = setTimeout(fix, 0)
    const t2 = setTimeout(fix, 300)
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(fix) : null
    ro?.observe(map.getContainer())
    return () => { clearTimeout(t1); clearTimeout(t2); ro?.disconnect() }
  }, [map])
  return null
}

export default function CrewMap() {
  const { can } = useAuth()
  const { cityId } = useCity()
  const [crew, setCrew] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [fitted, setFitted] = useState(false)

  useEffect(() => {
    if (!can('crew', 'view')) { setLoading(false); return }
    setLoading(true)
    let q = supabase
      .from('crew')
      .select('id, name, stop_name, stop_lat, stop_lng, city:cities(id, name)')
      .eq('is_active', true)
      .not('stop_lat', 'is', null)
      .not('stop_lng', 'is', null)
      .order('name')
    if (cityId) q = q.eq('city_id', cityId)
    q.then(({ data }) => { setCrew(data ?? []); setLoading(false); setFitted(false) })
  }, [cityId, can])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return crew
    return crew.filter(
      (c) => c.name.toLowerCase().includes(q) || (c.stop_name ?? '').toLowerCase().includes(q),
    )
  }, [crew, search])

  const copy = useCallback((c) => {
    navigator.clipboard.writeText(`${c.stop_lat}, ${c.stop_lng}`)
      .then(() => toast.success('Coordinates copied'))
      .catch(() => toast.error('Copy failed'))
  }, [])

  if (!can('crew', 'view')) return <div className="page"><p className="muted">No access.</p></div>

  return (
    <div className="page cm-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Crew Map</h1>
        </div>
        <span className="cm-count">{loading ? '…' : `${filtered.length} crew`}</span>
      </div>

      <div className="cm-search-row">
        <div className="cm-search-wrap">
          <Search size={14} className="cm-search-icon" />
          <input
            className="input cm-search-input"
            placeholder="Search name or stop…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {search && (
          <button className="btn btn-ghost cm-clear-btn" onClick={() => setSearch('')}>
            Clear
          </button>
        )}
      </div>

      <div className="cm-map-wrap">
        {!loading && crew.length === 0 && (
          <div className="cm-empty">No crew with saved coordinates{cityId ? ' in this city' : ''}.</div>
        )}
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
          {!fitted && (
            <FitAll markers={crew} done={() => setFitted(true)} />
          )}

          {filtered.map((c) => {
            const label = c.stop_name ? `${c.name} - ${c.stop_name}` : c.name
            return (
              <Marker key={c.id} position={[c.stop_lat, c.stop_lng]} icon={DOT_ICON}>
                <Tooltip permanent direction="auto" offset={[8, 0]} className="cm-tooltip">
                  {label}
                </Tooltip>
                <Popup className="cm-popup-wrap">
                  <div className="cm-popup">
                    <strong className="cm-popup-name">{c.name}</strong>
                    {c.stop_name && <span className="cm-popup-stop">{c.stop_name}</span>}
                    {c.city?.name && <span className="cm-popup-city">{c.city.name}</span>}
                    <span className="cm-popup-coords">
                      {c.stop_lat.toFixed(5)}, {c.stop_lng.toFixed(5)}
                    </span>
                    <button
                      className="btn cm-copy-btn"
                      onClick={() => copy(c)}
                    >
                      <Copy size={13} /> Copy Coordinates
                    </button>
                  </div>
                </Popup>
              </Marker>
            )
          })}
        </MapContainer>
      </div>
    </div>
  )
}

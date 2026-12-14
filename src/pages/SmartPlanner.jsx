import { useState, useCallback, useMemo, useEffect } from 'react'
import { Upload, Trash2, Plus, Download, RefreshCw, UserPlus, X, FileText, Users, MapPin, Search, ChevronDown, ChevronUp } from 'lucide-react'
import toast from 'react-hot-toast'
import { supabase } from '../lib/supabase'
import { useCity } from '../context/useCity'
import { emptyFlight } from '../lib/dutyParse'
import {
  generatePlan,
  exportPlanCsv,
  getBuffers,
  matchCrewRoster,
  detectBlock,
  parseTimeMin,
} from '../lib/plannerCalc'
import { downloadCsv } from '../lib/csv'
import { pkToday } from '../lib/time'
import PdfImportDrawer from './PdfImportDrawer'
import './SmartPlanner.css'

// ── Helpers ───────────────────────────────────────────────────────────────────

const BLOCK_LABEL = { pickup: 'Pickup', dropoff: 'Drop Off', deadhead: 'Deadhead', return_leg: 'Return Leg' }
const BLOCK_CLS   = { pickup: 'block-pickup', dropoff: 'block-dropoff', deadhead: 'block-deadhead', return_leg: 'block-rl' }

function BlockBadge({ type }) {
  return <span className={`sp-block-badge ${BLOCK_CLS[type] ?? ''}`}>{BLOCK_LABEL[type] ?? type}</span>
}

function CrewTag({ name, matched, onRemove }) {
  return (
    <span className={`sp-crew-tag ${matched ? '' : 'sp-crew-tag--unmatched'}`} title={matched ? `Matched: ${matched.name}` : 'No crew record found'}>
      {matched ? matched.name : name}
      {onRemove && <button className="sp-crew-tag-rm" onClick={onRemove} tabIndex={-1}><X size={10}/></button>}
    </span>
  )
}

// ── Flight edit row ───────────────────────────────────────────────────────────

function FlightRow({ flight, roster, onChange, onRemove, idx, cityAptCode }) {
  const [crewInput, setCrewInput] = useState('')

  const update = (field, val) => onChange({ ...flight, [field]: val })

  const addCrewByName = () => {
    const name = crewInput.trim()
    if (!name) return
    update('crew', [...flight.crew, { name, phone: null }])
    setCrewInput('')
  }

  const removeCrew = (i) => {
    const c = [...flight.crew]
    c.splice(i, 1)
    update('crew', c)
  }

  const matched = matchCrewRoster(flight.crew, roster)
  const block = detectBlock(flight.from, flight.to, cityAptCode ? { airport_name: cityAptCode } : null)

  return (
    <tr className="sp-flight-row">
      <td className="sp-num">{idx + 1}</td>
      <td>
        <input
          className="sp-cell-input"
          value={flight.flightNo}
          onChange={(e) => update('flightNo', e.target.value.toUpperCase())}
          placeholder="9P841"
        />
      </td>
      <td>
        <input className="sp-cell-input sp-code" value={flight.from} onChange={(e) => update('from', e.target.value.toUpperCase())} placeholder="LHE" maxLength={3}/>
      </td>
      <td>
        <input className="sp-cell-input sp-code" value={flight.to} onChange={(e) => update('to', e.target.value.toUpperCase())} placeholder="KHI" maxLength={3}/>
      </td>
      <td><BlockBadge type={block}/></td>
      <td>
        <input className="sp-cell-input sp-time" value={flight.etdLoc} onChange={(e) => update('etdLoc', e.target.value)} placeholder="HH:MM" type="time"/>
        {block === 'pickup' && <span className="sp-time-hint">↑ check-in anchor</span>}
      </td>
      <td>
        <input className="sp-cell-input sp-time" value={flight.etaLoc} onChange={(e) => update('etaLoc', e.target.value)} placeholder="HH:MM" type="time"/>
        {block === 'dropoff' && <span className="sp-time-hint">↑ check-out anchor</span>}
      </td>
      <td className="sp-crew-cell">
        <div className="sp-crew-tags">
          {matched.map((c, i) => (
            <CrewTag key={i} name={c.name} matched={c.matched} onRemove={() => removeCrew(i)}/>
          ))}
        </div>
        <div className="sp-crew-add">
          <input
            className="sp-cell-input sp-crew-input"
            value={crewInput}
            onChange={(e) => setCrewInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && addCrewByName()}
            placeholder="Add crew name…"
          />
          <button className="sp-icon-btn" onClick={addCrewByName} title="Add"><UserPlus size={13}/></button>
        </div>
      </td>
      <td>
        <button className="sp-icon-btn sp-rm-btn" onClick={onRemove} title="Remove flight"><Trash2 size={13}/></button>
      </td>
    </tr>
  )
}

// ── Google Maps route builder (per-row, 2 points) ────────────────────────────

// rowBlock: 'deadhead' | 'pickup' | 'dropoff' | 'return_leg'
// crew: single crew entry with .matched coords
// cityData: has airport_lat/lng/airport_name
// Get a point string for one crew member (coords preferred, else stop name, else crew name)
function crewPoint(c) {
  const m = c?.matched
  if (m?.stop_lat && m?.stop_lng) return `${m.stop_lat},${m.stop_lng}`
  return m?.stop_name || c?.name || null
}

// Build a Google Maps directions URL supporting multi-crew club pickups/dropoffs.
// rowBlock: 'pickup'|'dropoff'|'deadhead'|'return_leg'
// crewList: array of crew objects (all crew in the group)
// For deadhead / return_leg only the relevant single crew (first / last) is passed.
function buildRowMapsUrl(rowBlock, crewList, cityData) {
  const aptCoord = (cityData?.airport_lat && cityData?.airport_lng)
    ? `${cityData.airport_lat},${cityData.airport_lng}` : null
  const aptPt = aptCoord ?? cityData?.airport_name ?? 'Airport'

  const crew = Array.isArray(crewList) ? crewList : [crewList]
  const pts  = crew.map(crewPoint).filter(Boolean)
  if (!pts.length) return null

  let origin, destination, waypoints

  if (rowBlock === 'deadhead') {
    // Airport → first crew stop (single point)
    origin      = aptPt
    destination = pts[0]
  } else if (rowBlock === 'return_leg') {
    // Last crew stop → Airport (single point)
    origin      = pts[0]
    destination = aptPt
  } else if (rowBlock === 'pickup') {
    // crew1 → crew2 → … → Airport
    origin      = pts[0]
    destination = aptPt
    if (pts.length > 1) waypoints = pts.slice(1)
  } else {
    // dropoff: Airport → crew1 → crew2 → … → last crew
    origin      = aptPt
    destination = pts[pts.length - 1]
    if (pts.length > 1) waypoints = pts.slice(0, -1)
  }

  let url = `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(origin)}&destination=${encodeURIComponent(destination)}`
  if (waypoints?.length) url += `&waypoints=${waypoints.map(encodeURIComponent).join('|')}`
  return url
}

// ── Generated ride table ──────────────────────────────────────────────────────

// Each group produces flat rows: deadhead+pickup or dropoff+returnleg
// Returns array of <tr> elements
// tripId: pre-formatted "DDMMYY001" string shared between DH+PK (or DO+RL)
function RideRows({ group, rowStart, tripId, cityData }) {
  const flightNo   = group.flightNo
  const flightCode = `${group.from || '?'}-${group.to || '?'}`
  const vehicle    = group.vehicle ?? '—'
  const etdeta     = group.block === 'pickup' ? (group.etdLoc ?? '—') : (group.etaLoc ?? '—')
  const etdetalbl  = group.block === 'pickup' ? 'ETD' : 'ETA'
  const crewCount  = group.crew.length

  const firstCrew = group.crew[0]
  const lastCrew  = group.crew[group.crew.length - 1]

  // All crew names for display — first crew shown first
  const crewNames = group.crew.map((c) => c.matched?.name || c.name).filter(Boolean)
  const crewName  = crewNames.join(', ') || '—'

  const rows = []
  let seq = rowStart

  if (group.block === 'pickup') {
    // ── Deadhead row (Airport → first crew stop) ───────────────────────────
    if (group.deadhead) {
      const dhStop  = firstCrew?.matched?.stop_name || firstCrew?.matched?.name || firstCrew?.name || '—'
      const dhRoute = `${group.airportName} → ${dhStop}`
      const dhUrl   = buildRowMapsUrl('deadhead', firstCrew, cityData)  // single point
      rows.push(
        <tr key={`dh-${seq}`} className="sp-ride-row sp-ride-row--sub">
          <td className="sp-num">{seq++}</td>
          <td className="sp-mono sp-tripid">{tripId}-D</td>
          <td className="sp-mono">{flightNo}</td>
          <td className="sp-mono sp-muted">{flightCode}</td>
          <td><BlockBadge type="deadhead"/></td>
          <td className="sp-mono sp-muted">{dhRoute}</td>
          <td className="sp-mono sp-etdeta">
            <span className="sp-etdeta-label">{etdetalbl}</span>{etdeta}
          </td>
          <td className="sp-muted">{crewName}</td>
          <td className="sp-mono sp-count-cell sp-muted">—</td>
          <td className="sp-mono">{group.deadhead.startTime ?? '—'}</td>
          <td className="sp-mono">{group.deadhead.endTime ?? '—'}</td>
          <td className="sp-mono">{group.deadhead.distanceKm ?? '—'}</td>
          <td className="sp-vehicle">{vehicle}</td>
          <td>
            {dhUrl && (
              <a className="sp-plan-map-btn" href={dhUrl} target="_blank" rel="noreferrer" title="Open route in Google Maps">
                <MapPin size={14}/>
              </a>
            )}
          </td>
        </tr>
      )
    }
    // ── Pickup row ─────────────────────────────────────────────────────────
    const pkStop  = firstCrew?.matched?.stop_name || firstCrew?.name || '—'
    const pkRoute = `${pkStop} → ${group.airportName}`
    const pkUrl   = buildRowMapsUrl('pickup', group.crew, cityData)  // all crew → airport
    rows.push(
      <tr key={`pk-${seq}`} className="sp-ride-row">
        <td className="sp-num">{seq++}</td>
        <td className="sp-mono sp-tripid">{tripId}</td>
        <td className="sp-mono">{flightNo}</td>
        <td className="sp-mono sp-muted">{flightCode}</td>
        <td><BlockBadge type="pickup"/></td>
        <td className="sp-mono">{pkRoute}</td>
        <td className="sp-mono sp-etdeta">
          <span className="sp-etdeta-label">{etdetalbl}</span>{etdeta}
        </td>
        <td>{crewName}</td>
        <td className="sp-mono sp-count-cell">
          <span className="sp-crew-count-badge">{crewCount}</span>
        </td>
        <td className="sp-mono">{group.ride?.startTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.endTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.distanceKm ?? '—'}</td>
        <td className="sp-vehicle">{vehicle}</td>
        <td>
          {pkUrl && (
            <a className="sp-plan-map-btn" href={pkUrl} target="_blank" rel="noreferrer" title="Open route in Google Maps">
              <MapPin size={14}/>
            </a>
          )}
        </td>
      </tr>
    )

  } else {
    // ── Dropoff row ────────────────────────────────────────────────────────
    const doStop  = lastCrew?.matched?.stop_name || lastCrew?.name || '—'
    const doRoute = `${group.airportName} → ${doStop}`
    const doUrl   = buildRowMapsUrl('dropoff', group.crew, cityData)  // airport → all crew
    rows.push(
      <tr key={`do-${seq}`} className="sp-ride-row">
        <td className="sp-num">{seq++}</td>
        <td className="sp-mono sp-tripid">{tripId}</td>
        <td className="sp-mono">{flightNo}</td>
        <td className="sp-mono sp-muted">{flightCode}</td>
        <td><BlockBadge type="dropoff"/></td>
        <td className="sp-mono">{doRoute}</td>
        <td className="sp-mono sp-etdeta">
          <span className="sp-etdeta-label">{etdetalbl}</span>{etdeta}
        </td>
        <td>{crewName}</td>
        <td className="sp-mono sp-count-cell">
          <span className="sp-crew-count-badge">{crewCount}</span>
        </td>
        <td className="sp-mono">{group.ride?.startTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.endTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.distanceKm ?? '—'}</td>
        <td className="sp-vehicle">{vehicle}</td>
        <td>
          {doUrl && (
            <a className="sp-plan-map-btn" href={doUrl} target="_blank" rel="noreferrer" title="Open route in Google Maps">
              <MapPin size={14}/>
            </a>
          )}
        </td>
      </tr>
    )
    // ── Return Leg row (last crew stop → Airport) ──────────────────────────
    if (group.returnLeg) {
      const rlStop  = lastCrew?.matched?.stop_name || lastCrew?.matched?.name || lastCrew?.name || '—'
      const rlRoute = `${rlStop} → ${group.airportName}`
      const rlUrl   = buildRowMapsUrl('return_leg', lastCrew, cityData)  // single point
      rows.push(
        <tr key={`rl-${seq}`} className="sp-ride-row sp-ride-row--sub">
          <td className="sp-num">{seq++}</td>
          <td className="sp-mono sp-tripid">{tripId}-R</td>
          <td className="sp-mono">{flightNo}</td>
          <td className="sp-mono sp-muted">{flightCode}</td>
          <td><BlockBadge type="return_leg"/></td>
          <td className="sp-mono sp-muted">{rlRoute}</td>
          <td className="sp-mono sp-etdeta">
            <span className="sp-etdeta-label">{etdetalbl}</span>{etdeta}
          </td>
          <td className="sp-muted">{crewName}</td>
          <td className="sp-mono sp-count-cell sp-muted">—</td>
          <td className="sp-mono">{group.returnLeg.startTime ?? '—'}</td>
          <td className="sp-mono">{group.returnLeg.endTime ?? '—'}</td>
          <td className="sp-mono">{group.returnLeg.distanceKm ?? '—'}</td>
          <td className="sp-vehicle">{vehicle}</td>
          <td>
            {rlUrl && (
              <a className="sp-plan-map-btn" href={rlUrl} target="_blank" rel="noreferrer" title="Open route in Google Maps">
                <MapPin size={14}/>
              </a>
            )}
          </td>
        </tr>
      )
    }
  }

  return rows
}

// ── Crew Manager Modal ────────────────────────────────────────────────────────

function crewKey(c) {
  return (c.matched?.id ? `id:${c.matched.id}` : `name:${(c.name ?? '').toLowerCase().trim()}`)
}

function CrewManagerModal({ flights, roster, onDeleteCrew, onClose }) {
  const [search,      setSearch]      = useState('')
  const [desigFilter, setDesigFilter] = useState('')   // '' = All designations
  const [selected,    setSelected]    = useState(new Set()) // Set of keys

  // Collect unique crew across all flights
  const uniqueCrew = useMemo(() => {
    const map = new Map()
    flights.forEach((f) => {
      const matched = matchCrewRoster(f.crew, roster)
      matched.forEach((c) => {
        const key = crewKey(c)
        const displayName = c.matched?.name || c.name
        const desig = c.designation || null
        if (!map.has(key)) {
          map.set(key, { key, displayName, desig, matched: c.matched, flights: [] })
        }
        const entry = map.get(key)
        if (!entry.flights.includes(f.flightNo)) entry.flights.push(f.flightNo)
      })
    })
    return [...map.values()].sort((a, b) => a.displayName.localeCompare(b.displayName))
  }, [flights, roster])

  // Sorted list of distinct designations present in this duty sheet
  const desigOptions = useMemo(() => {
    const s = new Set(uniqueCrew.map((c) => c.desig).filter(Boolean))
    return [...s].sort()
  }, [uniqueCrew])

  // Filter by name AND designation
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return uniqueCrew.filter((c) => {
      if (q && !c.displayName.toLowerCase().includes(q)) return false
      if (desigFilter && c.desig !== desigFilter) return false
      return true
    })
  }, [uniqueCrew, search, desigFilter])

  const allFilteredSelected = filtered.length > 0 && filtered.every((c) => selected.has(c.key))
  const someSelected = selected.size > 0

  const toggleOne = (key) =>
    setSelected((prev) => { const s = new Set(prev); s.has(key) ? s.delete(key) : s.add(key); return s })

  const selectAll = () => setSelected((prev) => { const s = new Set(prev); filtered.forEach((c) => s.add(c.key)); return s })
  const deselectAll = () => setSelected((prev) => { const s = new Set(prev); filtered.forEach((c) => s.delete(c.key)); return s })

  const handleBulkDelete = () => {
    onDeleteCrew([...selected])
    setSelected(new Set())
  }

  const handleSingleDelete = (key) => {
    onDeleteCrew([key])
    setSelected((prev) => { const s = new Set(prev); s.delete(key); return s })
  }

  return (
    <>
      <div className="sp-cm-backdrop" onClick={onClose}/>
      <div className="sp-cm-modal">

        {/* Header */}
        <div className="sp-cm-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Users size={15}/>
            <span className="sp-cm-title">Crew Members</span>
            <span className="sp-cm-count">{uniqueCrew.length} unique</span>
          </div>
          <button className="sp-cm-close" onClick={onClose}><X size={15}/></button>
        </div>

        {/* Search + desig filter + select controls */}
        <div className="sp-cm-toolbar">
          <div className="sp-cm-search-wrap">
            <Search size={13} className="sp-cm-search-icon"/>
            <input
              className="sp-cm-search"
              placeholder="Search by name…"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setSelected(new Set()) }}
              autoFocus
            />
            {(search || desigFilter) && (
              <button className="sp-cm-search-clear" onClick={() => { setSearch(''); setDesigFilter(''); setSelected(new Set()) }}>
                <X size={11}/>
              </button>
            )}
          </div>
          {desigOptions.length > 0 && (
            <select
              className="sp-cm-desig-filter"
              value={desigFilter}
              onChange={(e) => { setDesigFilter(e.target.value); setSelected(new Set()) }}
              title="Filter by designation"
            >
              <option value="">All Desig.</option>
              {desigOptions.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
          )}
          <div className="sp-cm-sel-actions">
            <button className="sp-cm-sel-btn" onClick={allFilteredSelected ? deselectAll : selectAll} disabled={filtered.length === 0}>
              {allFilteredSelected ? 'Deselect All' : 'Select All'}
              {filtered.length > 0 && ` (${filtered.length})`}
            </button>
          </div>
        </div>

        {/* Table */}
        <div className="sp-cm-body">
          {filtered.length === 0 ? (
            <p className="sp-cm-empty">
              {uniqueCrew.length === 0
                ? 'No crew members in current flights.'
                : desigFilter && !search
                  ? `No ${desigFilter} crew members.`
                  : `No results for "${search}"${desigFilter ? ` · ${desigFilter}` : ''}`}
            </p>
          ) : (
            <table className="sp-cm-table">
              <thead>
                <tr>
                  <th className="sp-cm-th-chk">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={allFilteredSelected ? deselectAll : selectAll}
                      title="Select / deselect all visible"
                    />
                  </th>
                  <th>#</th>
                  <th>Name</th>
                  <th>Desig.</th>
                  <th>Flights</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((c, i) => (
                  <tr key={c.key} className={selected.has(c.key) ? 'sp-cm-row-sel' : ''} onClick={() => toggleOne(c.key)} style={{ cursor: 'pointer' }}>
                    <td className="sp-cm-th-chk" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(c.key)} onChange={() => toggleOne(c.key)}/>
                    </td>
                    <td className="sp-cm-num">{i + 1}</td>
                    <td>
                      <span className={c.matched ? 'sp-cm-name' : 'sp-cm-name sp-cm-unmatched'}>
                        {c.displayName}
                        {!c.matched && <span className="sp-cm-badge-unmatched">unmatched</span>}
                      </span>
                    </td>
                    <td>{c.desig ? <span className="sp-cm-desig">{c.desig}</span> : <span className="sp-cm-dash">—</span>}</td>
                    <td>
                      <span className="sp-cm-flights" title={c.flights.join(', ')}>
                        {c.flights.slice(0, 3).join(', ')}{c.flights.length > 3 ? ` +${c.flights.length - 3}` : ''}
                      </span>
                    </td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <button className="sp-cm-del" onClick={() => handleSingleDelete(c.key)} title={`Remove ${c.displayName} from all flights`}>
                        <Trash2 size={13}/>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div className="sp-cm-footer">
          {someSelected ? (
            <button className="btn btn-sm sp-cm-del-sel" onClick={handleBulkDelete}>
              <Trash2 size={13}/> Delete Selected ({selected.size})
            </button>
          ) : (
            <span className="sp-cm-hint">Select crew members to delete them from all flights.</span>
          )}
          <button className="btn btn-sm" onClick={onClose}>Close</button>
        </div>
      </div>
    </>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────

const SP_KEY = 'sp_planner_state'

function loadSaved(activeCityId) {
  try {
    const raw = localStorage.getItem(SP_KEY)
    if (!raw) return null
    const saved = JSON.parse(raw)
    // Discard if saved for a different city
    if (saved.cityId && activeCityId && saved.cityId !== activeCityId) return null
    return saved
  } catch { return null }
}

export default function SmartPlanner() {
  const { cityId, allCities, allowedCities } = useCity()

  const activeCityId = cityId ?? allCities?.[0]?.id

  // Initialise from localStorage — read once synchronously so the first
  // render already has the right step/flights/plan (no flash of empty state).
  const [planDate, setPlanDate]     = useState(() => loadSaved(activeCityId)?.planDate ?? pkToday())
  const [flights, setFlights]       = useState(() => loadSaved(activeCityId)?.flights ?? [])
  const [generated, setGenerated]   = useState(() => loadSaved(activeCityId)?.generated ?? null)
  const [generatedByAirport, setGeneratedByAirport] = useState(() => loadSaved(activeCityId)?.generatedByAirport ?? {})
  const [activeAirportCode, setActiveAirportCode] = useState(() => loadSaved(activeCityId)?.activeAirportCode ?? '')
  const [step, setStep]             = useState(() => loadSaved(activeCityId)?.step ?? 'upload')
  const [roster, setRoster]         = useState([])
  const [vehicles, setVehicles]     = useState([])
  const [cityData, setCityData]     = useState(null)
  const [loading, setLoading]       = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [crewModalOpen, setCrewModalOpen] = useState(false)
  const [flightsCollapsed, setFlightsCollapsed] = useState(false)

  const airportTabs = useMemo(() => {
    const airportCodes = new Set((flights || []).flatMap((flight) => [
      String(flight.from || '').trim().toUpperCase(),
      String(flight.to || '').trim().toUpperCase(),
    ]))
    return (allowedCities || []).map((city) => ({
      city,
      code: String(city.airport_name || '').trim().slice(0, 3).toUpperCase(),
    })).filter(({ code }) => code && airportCodes.has(code))
  }, [allowedCities, flights])
  const selectedAirport = airportTabs.find(({ code }) => code === activeAirportCode)
    || airportTabs.find(({ city }) => city.id === activeCityId)
    || airportTabs[0]
  const planningCityId = selectedAirport?.city.id ?? activeCityId
  const activeCityData = cityData?.id === planningCityId
    ? cityData
    : selectedAirport?.city ?? allCities?.find((c) => c.id === planningCityId)
  const airportFlights = selectedAirport
    ? flights.filter((flight) => [flight.from, flight.to].some((code) => String(code || '').trim().toUpperCase() === selectedAirport.code))
    : flights
  const visibleGenerated = selectedAirport
    ? (generatedByAirport[selectedAirport.code] ?? (Object.keys(generatedByAirport).length ? null : generated))
    : generated

  // ── Persist to localStorage whenever key state changes ───────────────────
  useEffect(() => {
    if (!activeCityId) return
    try {
      localStorage.setItem(SP_KEY, JSON.stringify({ cityId: activeCityId, planDate, flights, generated, generatedByAirport, activeAirportCode, step }))
    } catch { /* storage full — ignore */ }
  }, [activeCityId, planDate, flights, generated, generatedByAirport, activeAirportCode, step])

  // ── When topbar city changes, clear stale city cache + saved plan ─────────
  useEffect(() => {
    setCityData(null)
    // Clear saved state for old city so a fresh city starts clean
    const saved = loadSaved(activeCityId)
    if (!saved) {
      setFlights([])
      setGenerated(null)
      setStep('upload')
    }
  }, [activeCityId])

  // ── On mount (or city restore): load roster if flights already exist ───────
  useEffect(() => {
    if (activeCityId && (flights.length > 0 || generated)) {
      loadRoster(activeCityId)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCityId])

  // ── Load crew + vehicles + full city row from DB ──────────────────────────
  const loadRoster = useCallback(async (cid) => {
    if (!cid) return
    const [crewRes, vehicleRes, cityRes] = await Promise.all([
      supabase.from('crew').select('id,name,contact,employee_no,stop_name,stop_lat,stop_lng,city_id').eq('city_id', cid).eq('is_active', true),
      supabase.from('vehicles').select('id,vehicle_no,city_id').eq('city_id', cid).eq('is_active', true),
      supabase.from('cities').select('*').eq('id', cid).maybeSingle(),
    ])
    if (crewRes.data)  setRoster(crewRes.data)
    if (vehicleRes.data) setVehicles(vehicleRes.data)
    if (cityRes.data)  setCityData(cityRes.data)
  }, [])

  useEffect(() => {
    if (planningCityId && planningCityId !== activeCityId) loadRoster(planningCityId)
  }, [planningCityId, activeCityId, loadRoster])

  // ── Drawer: proceed with verified flights ────────────────────────────────
  const handleDrawerProceed = useCallback(async (parsedFlights) => {
    setFlights(parsedFlights)
    setGenerated(null)
    setGeneratedByAirport({})
    const parsedCodes = new Set(parsedFlights.flatMap((flight) => [flight.from, flight.to].map((code) => String(code || '').trim().toUpperCase())))
    const preferredAirport = (allowedCities || []).find((city) => parsedCodes.has(String(city.airport_name || '').trim().slice(0, 3).toUpperCase()))
      || (allowedCities || []).find((city) => city.id === activeCityId)
    if (preferredAirport) setActiveAirportCode(String(preferredAirport.airport_name || '').trim().slice(0, 3).toUpperCase())
    setStep('flights')
    toast.success(`${parsedFlights.length} flight${parsedFlights.length !== 1 ? 's' : ''} imported`)
    await loadRoster(preferredAirport?.id ?? activeCityId)
  }, [activeCityId, allowedCities, loadRoster])

  // ── Generate plan ─────────────────────────────────────────────────────────
  const handleGenerate = async () => {
    const validFlights = airportFlights.filter((f) => f.flightNo && f.from && f.to && (f.etdLoc || f.etaLoc) && f.crew.length)
    if (!validFlights.length) {
      toast.error('No valid flights – add Flight No, From/To, time, and at least one crew member')
      return
    }
    if (!activeCityData || !planningCityId) {
      toast.error('City data not loaded — please wait a moment and retry')
      return
    }

    setLoading(true)
    try {
      // Full city row (with airport_lat/lng + buffers) is loaded by loadRoster.
      // Only fetch again if somehow missing (e.g. manual entry path, no import).
      let city = activeCityData
      if (city?.id !== planningCityId || city?.airport_lat == null) {
        const { data } = await supabase.from('cities').select('*').eq('id', planningCityId).maybeSingle()
        if (data) { city = data; setCityData(data) }
      }

      const [crewRes, vehicleRes] = await Promise.all([
        supabase.from('crew').select('id,name,contact,employee_no,stop_name,stop_lat,stop_lng,city_id').eq('city_id', planningCityId).eq('is_active', true),
        supabase.from('vehicles').select('id,vehicle_no,city_id').eq('city_id', planningCityId).eq('is_active', true),
      ])
      const groups = await generatePlan(validFlights, city, crewRes.data ?? [], vehicleRes.data ?? [])
      // Sort by flight time (ETD for pickup, ETA for dropoff).
      // Treat 00:00–05:59 as "after midnight" (add 1440 min) so night flights
      // (22:00–23:59) appear before after-midnight arrivals (00:30, 01:00 etc.)
      // rather than the alphabetically-correct but operationally-wrong 00:00 → 23:59.
      const DUTY_START = 6 * 60  // 06:00 — anything earlier wraps to next day
      const sortMin = (t) => { const m = parseTimeMin(t); return m == null ? 9999 : m < DUTY_START ? m + 1440 : m }
      groups.sort((a, b) => {
        const tA = sortMin(a.block === 'pickup' ? a.etdLoc : a.etaLoc)
        const tB = sortMin(b.block === 'pickup' ? b.etdLoc : b.etaLoc)
        return tA - tB
      })
      setGenerated(groups)
      if (selectedAirport) setGeneratedByAirport((previous) => ({ ...previous, [selectedAirport.code]: groups }))
      setStep('plan')
      toast.success(`Plan generated: ${groups.length} ride group${groups.length !== 1 ? 's' : ''}`)
    } catch (err) {
      toast.error('Error generating plan: ' + err.message)
      console.error(err)
    } finally {
      setLoading(false)
    }
  }

  // ── Delete crew from all flights ─────────────────────────────────────────
  const deleteCrewFromAll = useCallback((keys) => {
    const keySet = new Set(Array.isArray(keys) ? keys : [keys])
    setFlights((prev) => prev.map((f) => {
      const matched = matchCrewRoster(f.crew, roster)
      const filtered = f.crew.filter((_, i) => !keySet.has(crewKey(matched[i])))
      return { ...f, crew: filtered }
    }))
    setGenerated(null)
    if (selectedAirport) setGeneratedByAirport((previous) => ({ ...previous, [selectedAirport.code]: null }))
    toast.success(keySet.size === 1 ? 'Crew member removed from all flights' : `${keySet.size} crew members removed from all flights`)
  }, [roster, selectedAirport])

  // ── Export CSV ─────────────────────────────────────────────────────────────
  const handleExport = () => {
    if (!visibleGenerated?.length) return
    const csv = exportPlanCsv(visibleGenerated, planDate, selectedAirport?.code || activeCityData?.airport_name?.slice(0, 3) || 'LHE')
    const filename = `ride-plan-${selectedAirport?.code || 'city'}-${planDate}.csv`
    downloadCsv(filename, csv)
    toast.success('CSV downloaded — upload it to Ride Plan page')
  }

  const handleDeleteGeneratedPlan = () => {
    setGenerated(null)
    if (selectedAirport) setGeneratedByAirport((previous) => ({ ...previous, [selectedAirport.code]: null }))
    setStep('flights')
    toast.success('Generated plan deleted. You can adjust the flights and generate again.')
  }

  const buffers = getBuffers(activeCityData)

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="page sp-page">
      <div className="sp-topbar">
        <div>
          <h1 className="page-title">Smart Dispatch Planner</h1>
          {activeCityData && (
            <span className="sp-city-hint">
              {activeCityData.name}
              {activeCityData.airport_name ? ` · ${activeCityData.airport_name}` : ''}
              {activeCityData.airport_lat && activeCityData.airport_lng
                ? ` (${Number(activeCityData.airport_lat).toFixed(4)}, ${Number(activeCityData.airport_lng).toFixed(4)})`
                : ' — no airport coordinates (set in Settings → Airport Locations)'}
            </span>
          )}
        </div>
        <div className="sp-top-actions">
          <div className="sp-date-field">
            <label className="sp-date-label">Plan Date</label>
            <input type="date" className="field-input sp-date-input" value={planDate} onChange={(e) => setPlanDate(e.target.value)}/>
          </div>
          <button className="btn btn-sm" onClick={() => setDrawerOpen(true)}>
            <FileText size={13}/> Import Duty Sheet
          </button>
          {step !== 'upload' && flights.length > 0 && (
            <button className="btn btn-sm" onClick={() => setCrewModalOpen(true)}>
              <Users size={13}/> Crew Members
            </button>
          )}
          {step !== 'upload' && (
            <button className="btn btn-sm" onClick={() => { setStep('upload'); setFlights([]); setGenerated(null); setGeneratedByAirport({}); setActiveAirportCode(''); localStorage.removeItem(SP_KEY) }}>
              <RefreshCw size={13}/> New Plan
            </button>
          )}
          {visibleGenerated?.length > 0 && (
            <button className="btn btn-primary btn-sm" onClick={handleExport}>
              <Download size={13}/> Export Ride Plan CSV
            </button>
          )}
        </div>
      </div>

      {/* ── Step 1: Start screen ───────────────────────────────────────────── */}
      {step === 'upload' && (
        <section className="sp-section">
          <h2 className="sp-section-title">Get Started</h2>

          <div className="sp-start-options">
            <button className="sp-start-card" onClick={() => setDrawerOpen(true)}>
              <FileText size={28} className="sp-start-icon"/>
              <span className="sp-start-label">Import Duty Sheet</span>
              <span className="sp-start-hint">Upload Excel (.xlsx) or PDF duty sheet and review data</span>
            </button>

            <div className="sp-start-or">or</div>

            <button className="sp-start-card sp-start-card--secondary" onClick={() => { setFlights([emptyFlight()]); loadRoster(activeCityId); setStep('flights') }} >
              <Plus size={28} className="sp-start-icon"/>
              <span className="sp-start-label">Enter Manually</span>
              <span className="sp-start-hint">Add flights one by one</span>
            </button>
          </div>
        </section>
      )}

      {/* ── Step 2: Flights table ──────────────────────────────────────────── */}
      {step !== 'upload' && (
        <section className="sp-section">
          {airportTabs.length > 1 && <div className="sp-section-actions" role="tablist" aria-label="Airport plans">
            {airportTabs.map(({ code, city }) => (
              <button key={code} type="button" role="tab" aria-selected={selectedAirport?.code === code}
                className={`btn btn-sm${selectedAirport?.code === code ? ' btn-primary' : ''}`}
                onClick={() => {
                  setActiveAirportCode(code)
                  setGenerated(generatedByAirport[code] ?? null)
                  setStep(generatedByAirport[code]?.length ? 'plan' : 'flights')
                }}>
                {code} · {city.name}
              </button>
            ))}
          </div>}
          <div className="sp-section-head">
            {step !== 'plan' && <button
              className="sp-collapse-btn"
              onClick={() => setFlightsCollapsed((v) => !v)}
              title={flightsCollapsed ? 'Expand flights' : 'Collapse flights'}
            >
              {flightsCollapsed ? <ChevronDown size={16}/> : <ChevronUp size={16}/>}
            </button>}
            <h2 className="sp-section-title">{selectedAirport?.code ? `${selectedAirport.code} Flights` : 'Flights'} <span className="sp-count">({airportFlights.length})</span></h2>
            <div className="sp-section-actions">
              <button className="btn btn-sm" onClick={() => setDrawerOpen(true)}>
                <FileText size={13}/> Re-import
              </button>
              <button className="btn btn-sm" onClick={() => setFlights((f) => [...f, emptyFlight()])}>
                <Plus size={13}/> Add Row
              </button>
            </div>
          </div>

          {!flightsCollapsed && <div className="sp-flights-wrap">
            <table className="sp-table sp-flights-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Flight No</th>
                  <th>From</th>
                  <th>To</th>
                  <th>Block</th>
                  <th>ETD (LOC) <span className="sp-th-hint">departure</span></th>
                  <th>ETA (LOC) <span className="sp-th-hint">arrival</span></th>
                  <th>Crew</th>
                  <th/>
                </tr>
              </thead>
              <tbody>
                {airportFlights.map((f, i) => (
                  <FlightRow
                    key={f.id}
                    flight={f}
                    idx={i}
                    roster={roster}
                    cityAptCode={activeCityData?.airport_name?.slice(0, 3).toUpperCase() ?? ''}
                    onChange={(updated) => setFlights((prev) => prev.map((r) => r.id === f.id ? updated : r))}
                    onRemove={() => setFlights((prev) => prev.filter((r) => r.id !== f.id))}
                  />
                ))}
              </tbody>
            </table>
          </div>}

          {/* Buffers summary */}
          <div className="sp-buffers">
            <span className="sp-buf-label">Buffers (from Settings):</span>
            <span className="sp-buf-item">Check-in: <strong>{buffers.checkin} min</strong></span>
            <span className="sp-buf-item">Check-out: <strong>{buffers.checkout} min</strong></span>
            <span className="sp-buf-item">Deadhead: <strong>{buffers.deadhead} min</strong></span>
            <span className="sp-buf-item">Return Leg: <strong>{buffers.return_leg} min</strong></span>
            <span className="sp-buf-item">Crew Wait: <strong>{buffers.crew_wait} min</strong></span>
          </div>

          <button className="btn btn-primary" onClick={handleGenerate} disabled={loading || !airportFlights.length}>
            {loading ? 'Generating…' : 'Generate Ride Plan'}
          </button>
        </section>
      )}

      {/* ── Step 3: Generated plan ─────────────────────────────────────────── */}
      {step === 'plan' && visibleGenerated?.length > 0 && (
        <section className="sp-section">
          {airportTabs.length > 1 && <div className="sp-section-actions" role="tablist" aria-label="Airport plans">
            {airportTabs.map(({ code, city }) => (
              <button key={code} type="button" role="tab" aria-selected={selectedAirport?.code === code}
                className={`btn btn-sm${selectedAirport?.code === code ? ' btn-primary' : ''}`}
                onClick={() => {
                  setActiveAirportCode(code)
                  setGenerated(generatedByAirport[code] ?? null)
                  setStep(generatedByAirport[code]?.length ? 'plan' : 'flights')
                }}>
                {code} · {city.name}
              </button>
            ))}
          </div>}
          <div className="sp-section-head">
            <h2 className="sp-section-title">{selectedAirport?.code || ''} Generated Plan <span className="sp-count">({visibleGenerated.length} rides · {visibleGenerated.reduce((n, g) => n + 1 + (g.deadhead || g.returnLeg ? 1 : 0), 0)} rows)</span></h2>
            <div className="sp-section-actions">
              <button className="btn btn-sm" onClick={handleDeleteGeneratedPlan}>
                <Trash2 size={13}/> Delete Plan
              </button>
              <button className="btn btn-primary btn-sm" onClick={handleExport}>
                <Download size={13}/> Export Ride Plan CSV
              </button>
            </div>
          </div>

          <div className="sp-flights-wrap">
            <table className="sp-table sp-plan-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Trip ID</th>
                  <th>Flight No</th>
                  <th>Flight Code</th>
                  <th>Block</th>
                  <th>Route</th>
                  <th>ETD/ETA (LOC)</th>
                  <th>Crew</th>
                  <th className="sp-th-count">Count</th>
                  <th>Start</th>
                  <th>End</th>
                  <th>KM est.</th>
                  <th>Vehicle</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {(() => {
                  const [yyyy, mm, dd] = (planDate || '').split('-')
                  const datePfx = dd && mm && yyyy ? `${dd}${mm}${yyyy.slice(2)}` : '000000'
                  let seq = 1
                  let grpSeq = 1
                  let lastFlight = null
                  return visibleGenerated.flatMap((g) => {
                    const dividers = []
                    if (g.flightNo !== lastFlight) {
                      const time = g.block === 'pickup' ? g.etdLoc : g.etaLoc
                      const lbl  = g.block === 'pickup' ? 'ETD' : 'ETA'
                      dividers.push(
                        <tr key={`fdiv-${g.flightNo}-${grpSeq}`} className="sp-flight-divider">
                          <td colSpan={14}>
                            <span className="sp-fdiv-flight">{g.flightNo}</span>
                            <span className="sp-fdiv-sep">·</span>
                            <span className="sp-fdiv-route">{g.from} → {g.to}</span>
                            <span className="sp-fdiv-sep">·</span>
                            <span className="sp-fdiv-time">{lbl} {time ?? '—'}</span>
                          </td>
                        </tr>
                      )
                      lastFlight = g.flightNo
                    }
                    const tripId = `${datePfx}${String(grpSeq).padStart(3, '0')}`
                    const rows = RideRows({ group: g, rowStart: seq, tripId, cityData: activeCityData })
                    seq += rows.length
                    grpSeq++
                    return [...dividers, ...rows]
                  })
                })()}
              </tbody>
            </table>
          </div>

          <p className="sp-note">
            Each crew member has individual Deadhead + Pickup or Dropoff + Return Leg rows. Export CSV → upload to <strong>Ride Plan</strong> page → Follow each row to dispatch.
          </p>
        </section>
      )}

      <PdfImportDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onProceed={handleDrawerProceed}
      />

      {crewModalOpen && (
        <CrewManagerModal
          flights={flights}
          roster={roster}
          onDeleteCrew={deleteCrewFromAll}
          onClose={() => setCrewModalOpen(false)}
        />
      )}
    </div>
  )
}

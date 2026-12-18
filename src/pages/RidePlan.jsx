import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import toast from 'react-hot-toast'
import { Ban, CalendarSearch, Check, ChevronLeft, ChevronRight, Copy, Download, Eye, GanttChart, Globe, Hash, LayoutList, MessageSquare, Navigation, Pencil, Plus, RefreshCw, RotateCcw, Sigma, Trash2, Upload, UserPlus, XCircle } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/useAuth'
import { useCity } from '../context/useCity'
import { fmtDate } from '../lib/format'
import { addDays, fmtTime12, pkNow, pkToday } from '../lib/time'
import { blockExtraKm, blockLabel, buildRoutePoints, displayCrewCount, routeComplete } from '../lib/rideRoute'
import { gmapsRoute, routeInfo } from '../lib/ors'
import { checkHeaders, downloadCsv, parseCsvObjects, toCsv } from '../lib/csv'
import { PLAN_REQUIRED_COLUMNS, buildPlanInitial, buildPlanRows } from '../lib/planImport'
import DateRangePicker from '../components/DateRangePicker'
import Modal from '../components/Modal'
import ConfirmDialog from '../components/ConfirmDialog'
import ConfirmDelete from '../components/ConfirmDelete'
import DataTable from '../components/data/DataTable'
import StatCards from '../components/data/StatCards'
import SearchSelect from '../components/SearchSelect'
import { RideModal } from './Rides'
import QuickReportModal from './QuickReportModal'
import CrewMergeModal from './CrewMergeModal'
import '../components/data/data.css'
import './RidePlan.css'
import './QuickReportModal.css'

// Fixed order for the top KM summary - not the insertion order rows happen
// to appear in.
const SUMMARY_BLOCKS = ['deadhead', 'pickup', 'dropoff', 'return_leg']

// Full ride select - same shape RideModal expects (same as Rides.jsx SELECT).
const RIDE_SELECT = `
  id, ref_no, city_id, flight_id, flight_no, flight_code, block_type, deadhead_mode,
  ride_date, duty_sheet_date, checkin_old, checkin_new, checkout_old, checkout_new, start_at, end_at,
  vehicle_id, driver_id, is_adhoc_vehicle, adhoc_vehicle_no, adhoc_driver_name, adhoc_driver_phone,
  airport_name, airport_lat, airport_lng,
  origin_label, origin_lat, origin_lng, dest_label, dest_lat, dest_lng,
  waypoints, route_geometry, distance_km, extra_km, duration_min, status, shift, return_of_ride_id, notes, created_at,
  cancel_reason, cancelled_at, count_km,
  city:cities(name),
  vehicle:vehicles(ref_no, vehicle_no, tracker_url),
  driver:drivers!rides_driver_id_fkey(ref_no, name),
  ride_crew(seq, crew:crew(id, ref_no, name, stop_name, stop_lat, stop_lng))
`

const SAMPLE_COLS = PLAN_REQUIRED_COLUMNS.map((key) => ({ key, label: key }))
const SAMPLE = [
  {
    date: '2026-09-08',
    base: 'LHE',
    car: 'AUK-980',
    'ad-hoc car': 'No',
    'block type': 'deadhead',
    'trip id': '2026-09-08_1',
    'flight no': '',
    origin: '',
    destination: '',
    'start time': '05:00',
    'end time': '05:39',
    'distance (km)': '26.9',
    'crew count': '',
    crew: '',
  },
  {
    date: '2026-09-08',
    base: 'LHE',
    car: 'AUK-980',
    'ad-hoc car': 'No',
    'block type': 'pickup',
    'trip id': '2026-09-08_1',
    'flight no': '9P841',
    origin: 'LHE',
    destination: 'KHI',
    'start time': '05:39',
    'end time': '06:30',
    'distance (km)': '33.8',
    'crew count': '3',
    crew: '107386 Arfa IJAZ (CC), 107807 Sumaiya Arshad (CC), 104718 Zamar SHAFIQUE (CS)',
  },
]

// A followed row's actual KM, same "cancelled and not counted -> 0" rule the
// Rides page and Dashboard use for every other KM total.
const billableKm = (ride) => {
  if (!ride) return null
  if (ride.status === 'cancelled' && !ride.count_km) return 0
  return ride.distance_km
}

const tierText = (tier) =>
  tier === 'employee_no' || tier === 'exact_name' ? '' : tier === 'fuzzy' ? ' · fuzzy match' : ' · unmatched'
const tierClass = (tier) => (tier === 'unmatched' ? 'bad' : tier === 'fuzzy' ? 'off' : '')

// A followed Pickup/Dropoff whose dispatched ride ended up with a different
// crew count than the plan (e.g. plan had 2, only 1 was actually added).
// Never applies to a synthetic "extra ride" row - there was no plan to
// mismatch against.
const hasCrewMismatch = (row) =>
  !row.isExtra &&
  row.status === 'followed' &&
  (row.block_type === 'pickup' || row.block_type === 'dropoff') &&
  row.actualCrewCount != null &&
  row.actualCrewCount !== (row.crew_matches || []).length

// ISO timestamp -> "HH:MM" (24h, browser-local) - matches the plain 24h
// strings `ride_plan_rows.start_time`/`end_time` already carry, so a
// synthetic extra-ride row can reuse the same "time" column render as a
// real plan row.
const isoHHMM = (iso) => {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function CrewMatchCell({ row, crew, onDispatchCrew, extraCrewSet }) {
  const matches = row.crew_matches
  if (!matches?.length) return <span className="secondary">—</span>
  const showIcons = Boolean(onDispatchCrew && hasCrewMismatch(row))
  const actualSet = showIcons ? new Set(row.actualCrewNames ?? []) : null
  return (
    <div className="crew-cell-stack">
      {matches.map((m, i) => {
        const c = crew.find((x) => x.id === m.crew_id)
        const name = c?.name || m.name
        // Hide icon if crew is in the linked ride OR in any extra child ride
        const isUnserved = showIcons && c && !actualSet.has(name) && !extraCrewSet?.has(name)
        return (
          <div key={i} className="rp-crew-row">
            <span>{name}</span>
            {tierText(m.tier) && <span className={`status-text ${tierClass(m.tier)}`}>{tierText(m.tier)}</span>}
            {isUnserved && (
              <button
                type="button"
                className="icon-btn rp-crew-dispatch-btn"
                title={`Open Add Ride for ${name}`}
                onClick={() => onDispatchCrew(row.id, m.crew_id)}
              >
                <UserPlus size={12} />
              </button>
            )}
          </div>
        )
      })}
      {hasCrewMismatch(row) && (
        <div className="status-text bad">
          Actual: {row.actualCrewCount} of {matches.length} planned
        </div>
      )}
    </div>
  )
}

function StatusCell({ row }) {
  if (row.isExtra)
    return (
      <div className="crew-cell-stack">
        <span className="status-text off">Extra ride</span>
        {row.ride && <span className="secondary">{row.displayRef ?? row.ride.ref_no}</span>}
      </div>
    )
  if (row.status === 'followed')
    return (
      <div className="crew-cell-stack">
        <span className={`status-text ${row.via_no ? 'bad' : 'on'}`}>{row.via_no ? 'No Follow' : 'Followed'}</span>
        {row.ride && <span className="secondary">{row.displayRef ?? row.ride.ref_no}</span>}
      </div>
    )
  if (row.status === 'skipped')
    return (
      <span className="rp-status-cancelled" title={row.skip_reason || ''}>
        Cancelled
      </span>
    )
  return <span className="status-text off">Pending</span>
}

// ─── Vehicle Timeline (Day View) ─────────────────────────────────────────────
function PlanTimeline({ rows }) {
  const toMins = (t) => {
    if (!t) return null
    const [h, m] = t.split(':').map(Number)
    return isNaN(h) || isNaN(m) ? null : h * 60 + m
  }

  const planRows = rows.filter((r) => !r.isExtra && r.start_time && r.end_time)

  if (planRows.length === 0) {
    return <p className="secondary" style={{ padding: '24px 0' }}>No plan rows with time data to display.</p>
  }

  const allMins = planRows.flatMap((r) => [toMins(r.start_time), toMins(r.end_time)].filter((v) => v != null))
  const rangeStart = Math.max(0, Math.min(...allMins) - 30)
  const rangeEnd = Math.min(1440, Math.max(...allMins) + 60)
  const rangeWidth = rangeEnd - rangeStart || 1

  const leftPct = (m) => `${((m - rangeStart) / rangeWidth * 100).toFixed(3)}%`
  const widthPct = (s, e) => `${Math.max(1.2, (e - s) / rangeWidth * 100).toFixed(3)}%`

  const hours = []
  for (let h = Math.ceil(rangeStart / 60); h <= Math.floor(rangeEnd / 60); h++) {
    const pos = ((h * 60 - rangeStart) / rangeWidth * 100)
    if (pos >= 0 && pos <= 100) hours.push({ h, pos })
  }

  const groups = {}
  for (const r of planRows) {
    const key = r.car?.trim() || 'Unassigned'
    if (!groups[key]) groups[key] = []
    groups[key].push(r)
  }
  const sortedVehicles = Object.keys(groups).sort((a, b) => {
    if (a === 'Unassigned') return 1
    if (b === 'Unassigned') return -1
    return a.localeCompare(b)
  })

  const BAR_COLORS = { deadhead: 'var(--warning)', pickup: 'var(--accent)', dropoff: 'var(--success)', return_leg: '#8b5cf6' }
  const BAR_SHORT  = { deadhead: 'DH', pickup: 'PU', dropoff: 'DO', return_leg: 'RL' }

  return (
    <div className="rpt-wrap">
      <div className="rpt-axis">
        <div className="rpt-vcol" />
        <div className="rpt-track">
          {hours.map(({ h, pos }) => (
            <span key={h} className="rpt-hour" style={{ left: `${pos.toFixed(3)}%` }}>
              {String(h).padStart(2, '0')}:00
            </span>
          ))}
        </div>
      </div>
      {sortedVehicles.map((vehicle) => (
        <div key={vehicle} className="rpt-lane">
          <div className="rpt-vcol" title={vehicle}>{vehicle}</div>
          <div className="rpt-track">
            {hours.map(({ h, pos }) => (
              <div key={h} className="rpt-grid" style={{ left: `${pos.toFixed(3)}%` }} />
            ))}
            {groups[vehicle].map((r) => {
              const s = toMins(r.start_time)
              const e = toMins(r.end_time)
              if (s == null || e == null) return null
              const opacity = r.status === 'followed' ? 1 : r.status === 'skipped' ? 0.3 : 0.65
              const strikethrough = r.status === 'skipped'
              return (
                <div
                  key={r.id}
                  className="rpt-bar"
                  style={{ left: leftPct(s), width: widthPct(s, e), background: BAR_COLORS[r.block_type] || 'var(--muted)', opacity }}
                  title={`${blockLabel(r.block_type)}${r.flight_no ? ' · ' + r.flight_no : ''}\n${r.start_time} – ${r.end_time}\nStatus: ${r.status}`}
                >
                  <span className="rpt-bar-text" style={strikethrough ? { textDecoration: 'line-through' } : undefined}>
                    {BAR_SHORT[r.block_type] || '?'}{r.flight_no ? ' ' + r.flight_no : ''}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ))}
      <div className="rpt-legend">
        {Object.entries(BAR_COLORS).map(([bt, color]) => (
          <span key={bt} className="rpt-legend-item">
            <span className="rpt-legend-dot" style={{ background: color }} />
            {blockLabel(bt)}
          </span>
        ))}
        <span className="rpt-legend-item rpt-legend-muted">Full opacity = Followed · Faded = Pending · Dimmer = Cancelled</span>
      </div>
    </div>
  )
}

export default function RidePlan() {
  const { can, profile, isSuperAdmin, roles } = useAuth()
  const { allowedCities, cityId, cityName } = useCity()

  const canView = can('ride_plan', 'view')
  const canAdd = can('ride_plan', 'add')
  const canEdit = can('ride_plan', 'edit')
  const canDelete = can('ride_plan', 'delete')
  const canAddRide = can('rides', 'add')
  const isAdmin = profile?.role === 'admin' || (roles ?? []).includes('admin')

  const [planDate, setPlanDate] = useState(pkToday())
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  // Live Pakistan time, refreshed every minute for deadline warnings.
  const [nowPk, setNowPk] = useState(() => pkNow())
  const [importOpen, setImportOpen] = useState(false)
  const [skipFor, setSkipFor] = useState(null)
  const [cancelFor, setCancelFor] = useState(null)
  const [bulkCancelSel, setBulkCancelSel] = useState(new Set())
  const [bulkCancelOpen, setBulkCancelOpen] = useState(false)
  const [noReasonFor, setNoReasonFor] = useState(null)
  const [reasonFor, setReasonFor] = useState(null)
  const [reportOpen, setReportOpen] = useState(false)
  const [viewMode, setViewMode] = useState('list') // 'list' | 'timeline'
  const [addRideEnabled, setAddRideEnabled] = useState(
    () => localStorage.getItem('rpAddRideEnabled') === 'true',
  )
  const [addRowEnabled, setAddRowEnabled] = useState(
    () => localStorage.getItem('rpAddRowEnabled') !== 'false',
  )
  const [showExtraRides, setShowExtraRides] = useState(
    () => localStorage.getItem('rpShowExtraRides') !== 'false',
  )
  const [bufferKmEnabled, setBufferKmEnabled] = useState(
    () => localStorage.getItem('rpBufferKmEnabled') !== 'false',
  )

  // Re-sync from localStorage when Settings changes a key in another tab,
  // or when the user navigates back from Settings in the same tab.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === 'rpAddRideEnabled') setAddRideEnabled(e.newValue === 'true')
      if (e.key === 'rpAddRowEnabled') setAddRowEnabled(e.newValue !== 'false')
      if (e.key === 'rpBufferKmEnabled') setBufferKmEnabled(e.newValue !== 'false')
      if (e.key === 'rpShowExtraRides') setShowExtraRides(e.newValue !== 'false')
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const [quickReport, setQuickReport] = useState(null) // { row, pairedRow } | null
  const [crewMerge, setCrewMerge] = useState(null) // { planRow, crewObj, sameFlightRows } | null
  const [resetConfirm, setResetConfirm] = useState(null) // row to reset | null
  const [deletePlanOpen, setDeletePlanOpen] = useState(false)
  const [exportRangeOpen, setExportRangeOpen] = useState(false)
  const [exportRange, setExportRange] = useState({ preset: 'today', from: pkToday(), to: pkToday() })
  const [exportRangeBusy, setExportRangeBusy] = useState(false)
  const [crewConflict, setCrewConflict] = useState(null) // { names, onProceed }
  const [viewRide, setViewRide] = useState(null) // ride row to view
  const [viewLoading, setViewLoading] = useState(false)
  // Session cache: ride id → full ride object so repeated opens skip the fetch.
  const rideCache = useRef(new Map())
  const [deleting, setDeleting] = useState(false)

  // Inline Add Ride modal (Follow / No / plain Add Ride button)
  const [rideModal, setRideModal] = useState(null) // { initial, planRowId, pairedRowId, viaNo } | null

  // Add Row modal — pick flight + block type + reason, then opens Add Ride pre-filled
  const [addRowOpen, setAddRowOpen] = useState(false)
  const [addRowAfter, setAddRowAfter] = useState(null) // { seq, flightObj } | null — insert after this seq

  // Filters
  const [blockFilter, setBlockFilter] = useState('all')
  const [statusFilter, setStatusFilter] = useState('all')
  const [flightFilter, setFlightFilter] = useState('')
  const [vehicleFilter, setVehicleFilter] = useState('')

  // The page itself never scrolls - only the table does, in its own fixed-
  // height box, with its header frozen inside that box. topBarH re-triggers
  // the table-height recalc below whenever the fixed area above it changes
  // size (the Report panel opening, text wrapping on a narrow screen, etc.).
  const topBarRef = useRef(null)
  const [topBarH, setTopBarH] = useState(0)
  useEffect(() => {
    const el = topBarRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setTopBarH(entry.contentRect.height))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Measure exactly how much viewport height is left below the table's own
  // start (title/summary/date-bar/Report above it, whatever chrome sits
  // above the page) rather than guessing - so the table's box is always
  // sized to make the WHOLE page fit in one viewport with no page scroll.
  const tableWrapRef = useRef(null)
  const [tableMaxH, setTableMaxH] = useState(null)
  // 48px = .app-content's own bottom padding (layout.css) - it sits AFTER
  // .page ends, so it has to come off the table's budget too, or the page
  // is left just tall enough to trigger a few px of page-level scroll.
  const APP_CONTENT_BOTTOM_PAD = 48
  useEffect(() => {
    const el = tableWrapRef.current
    if (!el) return
    const recalc = () => {
      const top = el.getBoundingClientRect().top
      setTableMaxH(Math.max(200, window.innerHeight - top - APP_CONTENT_BOTTOM_PAD))
    }
    recalc()
    window.addEventListener('resize', recalc)
    return () => window.removeEventListener('resize', recalc)
  }, [topBarH, reportOpen])

  const [flights, setFlights] = useState([])
  const [crew, setCrew] = useState([])
  const [vehicles, setVehicles] = useState([])
  const [drivers, setDrivers] = useState([])

  // FJ KM inline edits: { [rowId]: string } — local until blur/Enter saves
  const [fjKmEdits, setFjKmEdits] = useState({})
  const [fjKmLoading, setFjKmLoading] = useState({})

  const saveFjKm = useCallback(async (rowId, raw) => {
    const val = raw.trim() === '' ? null : Number(raw)
    if (raw.trim() !== '' && isNaN(val)) return
    await supabase.from('ride_plan_rows').update({ fj_km: val }).eq('id', rowId)
    setRows((prev) => prev.map((r) => r.id === rowId ? { ...r, fj_km: val } : r))
    setFjKmEdits((prev) => { const n = { ...prev }; delete n[rowId]; return n })
  }, [])

  // FJ Map link inline edits: { [rowId]: string } — local until blur/Enter saves
  const [fjMapLinkEdits, setFjMapLinkEdits] = useState({})

  const saveFjMapLink = useCallback(async (rowId, raw) => {
    const val = raw.trim() === '' ? null : raw.trim()
    await supabase.from('ride_plan_rows').update({ fj_map_link: val }).eq('id', rowId)
    setRows((prev) => prev.map((r) => r.id === rowId ? { ...r, fj_map_link: val } : r))
    setFjMapLinkEdits((prev) => { const n = { ...prev }; delete n[rowId]; return n })
  }, [])

  const fillRepeatedCrewKm = useCallback(async () => {
    const filled = rows.filter((r) => !r.isExtra && r.fj_km != null)
    if (!filled.length) { toast.error('No rows with KM to spread'); return }
    const toUpdate = []
    const seen = new Set()
    for (const src of filled) {
      const srcCrewIds = new Set((src.crew_matches || []).map((m) => m.crew_id))
      if (!srcCrewIds.size) continue
      rows.forEach((r) => {
        if (r.id === src.id || r.isExtra || r.fj_km != null || seen.has(r.id)) return
        if (r.city_id !== src.city_id) return
        const shares = (r.crew_matches || []).some((m) => srcCrewIds.has(m.crew_id))
        if (!shares) return
        seen.add(r.id)
        toUpdate.push({ id: r.id, fj_km: src.fj_km })
      })
    }
    if (!toUpdate.length) { toast('No unfilled rows with matching crew found'); return }
    const byKm = {}
    toUpdate.forEach(({ id, fj_km }) => { (byKm[fj_km] = byKm[fj_km] || []).push(id) })
    await Promise.all(Object.entries(byKm).map(([km, idList]) =>
      supabase.from('ride_plan_rows').update({ fj_km: Number(km) }).in('id', idList)
    ))
    setRows((prev) => prev.map((r) => {
      const match = toUpdate.find((x) => x.id === r.id)
      return match ? { ...r, fj_km: match.fj_km } : r
    }))
    toast.success(`Filled KM for ${toUpdate.length} row${toUpdate.length > 1 ? 's' : ''}`)
  }, [rows])

  const [resetSimKmOpen, setResetSimKmOpen] = useState(false)

  const doResetSimKm = useCallback(async () => {
    const ids = rows.filter((r) => !r.isExtra && r.fj_km != null).map((r) => r.id)
    if (!ids.length) return
    await supabase.from('ride_plan_rows').update({ fj_km: null }).in('id', ids)
    setRows((prev) => prev.map((r) => ids.includes(r.id) ? { ...r, fj_km: null } : r))
    setResetSimKmOpen(false)
    toast.success(`Cleared Sim vs Actual KM for ${ids.length} row${ids.length > 1 ? 's' : ''}`)
  }, [rows])

  const [fillFromDateOpen, setFillFromDateOpen] = useState(false)
  const [fillFromDateVal, setFillFromDateVal] = useState('')
  const [fillToDateVals, setFillToDateVals] = useState(new Set())
  const [fillFromDateLoading, setFillFromDateLoading] = useState(false)

  const toggleFillToDate = useCallback((iso) => {
    setFillToDateVals((prev) => {
      const next = new Set(prev)
      next.has(iso) ? next.delete(iso) : next.add(iso)
      return next
    })
  }, [])

  const runFillFromDate = useCallback(async () => {
    if (!fillFromDateVal || !fillToDateVals.size) return
    setFillFromDateLoading(true)
    try {
      // fetch source rows
      let q = supabase
        .from('ride_plan_rows')
        .select('crew_matches, fj_km, city_id, block_type')
        .eq('plan_date', fillFromDateVal)
        .not('fj_km', 'is', null)
      if (cityId) q = q.eq('city_id', cityId)
      const { data: srcRows } = await q
      if (!srcRows?.length) { toast.error('No Sim vs Actual KM found for that date'); return }

      // build map: "sortedCrewIds|block_type" -> fj_km
      const crewBlockKmMap = {}
      srcRows.forEach((r) => {
        const key = (r.crew_matches || []).map((m) => m.crew_id).sort().join(',') + '|' + r.block_type
        if (key && crewBlockKmMap[key] == null) crewBlockKmMap[key] = r.fj_km
      })

      // for each target date, fetch its rows and apply
      let totalUpdated = 0
      await Promise.all([...fillToDateVals].map(async (targetDate) => {
        let tq = supabase
          .from('ride_plan_rows')
          .select('id, crew_matches, block_type, fj_km')
          .eq('plan_date', targetDate)
          .is('fj_km', null)
        if (cityId) tq = tq.eq('city_id', cityId)
        const { data: targetRows } = await tq
        if (!targetRows?.length) return

        const toUpdate = []
        const seen = new Set()
        targetRows.forEach((r) => {
          if (seen.has(r.id) || r.fj_km != null) return
          const key = (r.crew_matches || []).map((m) => m.crew_id).sort().join(',') + '|' + r.block_type
          if (!key || crewBlockKmMap[key] == null) return
          seen.add(r.id)
          toUpdate.push({ id: r.id, fj_km: crewBlockKmMap[key] })
        })
        if (!toUpdate.length) return

        const byKm = {}
        toUpdate.forEach(({ id, fj_km }) => { (byKm[fj_km] = byKm[fj_km] || []).push(id) })
        await Promise.all(Object.entries(byKm).map(([km, idList]) =>
          supabase.from('ride_plan_rows').update({ fj_km: Number(km) }).in('id', idList)
        ))
        totalUpdated += toUpdate.length

        // update local state only for the currently-viewed date
        if (targetDate === planDate) {
          const updateMap = Object.fromEntries(toUpdate.map(({ id, fj_km }) => [id, fj_km]))
          setRows((prev) => prev.map((r) => updateMap[r.id] != null ? { ...r, fj_km: updateMap[r.id] } : r))
        }
      }))

      if (!totalUpdated) { toast('No matching crew found in selected dates'); return }
      toast.success(`Filled KM for ${totalUpdated} row${totalUpdated > 1 ? 's' : ''} across ${fillToDateVals.size} date${fillToDateVals.size > 1 ? 's' : ''}`)
    } finally {
      setFillFromDateLoading(false)
    }
  }, [fillFromDateVal, fillToDateVals, cityId, planDate])

  const autoFjKm = useCallback(async (r) => {
    if (!r.crew_matches?.length) { toast.error('No crew to calculate route'); return }
    const rowCity = allowedCities.find((c) => c.id === r.city_id)
    if (!rowCity?.airport_lat) { toast.error('Airport not configured for this city'); return }
    const airport = { name: rowCity.airport_name, lat: rowCity.airport_lat, lng: rowCity.airport_lng }
    const crewList = r.crew_matches.map((m) => crew.find((c) => c.id === m.crew_id)).filter(Boolean)
    const dhMode = r.block_type === 'deadhead' ? (crewList.length >= 2 ? 'crew' : 'airport') : null
    const pts = buildRoutePoints(r.block_type, dhMode, crewList, airport)
    const coords = pts.map((p) => [p.lat, p.lng]).filter(([a, b]) => a != null && b != null)
    if (coords.length < 2) { toast.error('Not enough coordinates'); return }
    setFjKmLoading((prev) => ({ ...prev, [r.id]: true }))
    try {
      const info = await routeInfo(coords)
      const km = info?.distanceKm != null ? Number(info.distanceKm).toFixed(2) : ''
      setFjKmEdits((prev) => ({ ...prev, [r.id]: km }))
      if (km) await saveFjKm(r.id, km)
    } catch { toast.error('Route calculation failed') }
    finally { setFjKmLoading((prev) => { const n = { ...prev }; delete n[r.id]; return n }) }
  }, [allowedCities, crew, rows, saveFjKm])

  useEffect(() => {
    if (!canView) return
    supabase
      .from('flights')
      .select('id, ref_no, flight_no, flight_code, route, block_type, flight_time, city_id, is_active')
      .then(({ data }) => setFlights((data ?? []).filter((f) => f.is_active)))
    supabase
      .from('crew')
      .select('id, ref_no, name, employee_no, stop_name, stop_lat, stop_lng, city_id, is_active')
      .then(({ data }) => setCrew(data ?? []))
    supabase
      .from('vehicles')
      .select('id, ref_no, vehicle_no, city_id, is_active, driver_id, night_driver_id')
      .then(({ data }) => setVehicles((data ?? []).filter((v) => v.is_active)))
    supabase
      .from('drivers')
      .select('id, ref_no, name')
      .then(({ data }) => setDrivers(data ?? []))
  }, [canView])

  const fetchRows = useCallback(async (silent = false) => {
    if (!canView) return
    if (!silent) setLoading(true)
    let q = supabase
      .from('ride_plan_rows')
      .select(
        '*, ride:rides(id, ref_no, return_of_ride_id, deadhead_mode, block_type, distance_km, status, count_km, vehicle_id, is_adhoc_vehicle, adhoc_vehicle_no, waypoints)',
      )
      .eq('plan_date', planDate)
      .order('seq')
    if (cityId != null) q = q.eq('city_id', cityId)
    const { data, error } = await q
    if (error) toast.error('Could not load the plan')
    const list = data ?? []

    // Rides dispatched on this same date that no plan row links to - e.g.
    // added straight on the Rides page, outside the Follow/No flow entirely.
    // A Follow-created ride always gets `ride_date = plan_date` (see the
    // planPrefill build in Rides.jsx), so matching on ride_date here finds
    // exactly this plan's would-be rides, no plan_date column needed on
    // `rides` itself.
    const linkedRideIds = new Set(list.filter((r) => r.ride_id).map((r) => r.ride_id))
    let rq = supabase
      .from('rides')
      .select(
        'id, ref_no, return_of_ride_id, deadhead_mode, distance_km, status, count_km, vehicle_id, flight_id, is_adhoc_vehicle, adhoc_vehicle_no, waypoints, block_type, flight_no, origin_label, dest_label, start_at, end_at, city_id',
      )
      .eq('ride_date', planDate)
    if (cityId != null) rq = rq.eq('city_id', cityId)
    const { data: dayRides } = await rq
    const extraRides = (dayRides ?? []).filter((r) => !linkedRideIds.has(r.id))

    // The linked ride's REAL crew (names, for their own column) and vehicle
    // (for the planned-vs-actual check below) - fetched client-side rather
    // than relying on a PostgREST count-aggregate embed that may not be
    // available. Covers both plan-row-linked rides and the extra ones above.
    const rideIds = [
      ...new Set([...list.filter((r) => r.ride?.id).map((r) => r.ride.id), ...extraRides.map((r) => r.id)]),
    ]
    let crewByRide = new Map()
    if (rideIds.length) {
      const { data: rc } = await supabase
        .from('ride_crew')
        .select('ride_id, seq, crew:crew(name)')
        .in('ride_id', rideIds)
        .order('seq')
      crewByRide = (rc ?? []).reduce((m, x) => {
        const arr = m.get(x.ride_id) || []
        if (x.crew?.name) arr.push(x.crew.name)
        return m.set(x.ride_id, arr)
      }, new Map())
    }

    // Build a ref_no lookup for ALL day rides so parent IDs are always
    // resolvable even when a ride is linked to a plan row (excluded from
    // extraRides) but its embedded r.ride comes back null for any reason.
    const refNoById = new Map()
    ;(dayRides ?? []).forEach((r) => refNoById.set(r.id, r.ref_no))
    list.forEach((r) => r.ride?.id && refNoById.set(r.ride.id, r.ride.ref_no))

    const rideDisplayRef = (ride) => {
      if (!ride) return null
      const parentId = ride.return_of_ride_id
      if (!parentId) return String(ride.ref_no)
      const parentRef = refNoById.get(parentId) ?? ride.ref_no
      if (ride.block_type === 'return_leg') return `${parentRef}-R`
      if (ride.block_type === 'deadhead')
        return ride.deadhead_mode === 'airport' ? `${parentRef}-PD` : `${parentRef}-D`
      if (ride.block_type === 'pickup') return `${parentRef}-P`
      return String(ride.ref_no)
    }

    const planRows = list.map((r) => {
      const names = r.ride?.id
        ? crewByRide.get(r.ride.id) || []
        : r.actual_crew_names
          ? r.actual_crew_names.split(',').map((n) => n.trim()).filter(Boolean)
          : null
      const actualVehicleNo = r.ride?.is_adhoc_vehicle
        ? (r.ride.adhoc_vehicle_no || '—').replace(/^Ad-Hoc 0*(\d+)$/, 'Ad-Hoc $1')
        : r.ride?.vehicle_id
          ? vehicles.find((v) => v.id === r.ride.vehicle_id)?.vehicle_no ?? null
          : r.actual_vehicle_no || null  // off-mode No: saved directly on the plan row
      return {
        ...r,
        displayRef: rideDisplayRef(r.ride),
        actualCrewNames: names,
        actualCrewCount: names ? displayCrewCount(names, r.block_type) : null,
        actualVehicleNo,
      }
    })

    // Synthetic rows, client-side only (never written to ride_plan_rows) -
    // `planned_km: null` and `crew_matches: []` are the whole trick: every KM/
    // crew total downstream (top summary, Report panel) sums real plan rows'
    // `planned_km` plus these rows' 0, while `actualKm` still sums their
    // linked ride's billable KM same as any followed row - so an extra ride's
    // distance only ever lands in Actual, never Planned.
    const extraRows = extraRides
      .sort((a, b) => (a.start_at ?? '').localeCompare(b.start_at ?? ''))
      .map((r) => {
      const names = crewByRide.get(r.id) || []
      const actualVehicleNo = r.is_adhoc_vehicle
        ? (r.adhoc_vehicle_no || '—').replace(/^Ad-Hoc 0*(\d+)$/, 'Ad-Hoc $1')
        : r.vehicle_id
          ? vehicles.find((v) => v.id === r.vehicle_id)?.vehicle_no ?? null
          : null
      return {
        id: `extra-${r.id}`,
        isExtra: true,
        seq: Number.MAX_SAFE_INTEGER,
        trip_id: null,
        block_type: r.block_type,
        flight_no: r.flight_no,
        origin: r.origin_label,
        destination: r.dest_label,
        start_time: isoHHMM(r.start_at),
        end_time: isoHHMM(r.end_at),
        planned_km: null,
        crew_matches: [],
        crew_count: null,
        car: null,
        is_adhoc_car: false,
        matched_vehicle_id: null,
        status: 'followed',
        skip_reason: null,
        via_no: false,
        ride: r,
        displayRef: rideDisplayRef(r),
        actualCrewNames: names,
        actualCrewCount: displayCrewCount(names, r.block_type),
        actualVehicleNo,
      }
    })

    // Place each extra ride immediately after the LAST plan row that shares its
    // flight_id, so "remaining crew dispatched separately" groups with the
    // parent pickup/dropoff instead of floating at the bottom.
    const extraByFlight = new Map()
    const extraNoFlight = []
    for (const e of extraRows) {
      const fid = e.ride?.flight_id
      if (fid) { if (!extraByFlight.has(fid)) extraByFlight.set(fid, []); extraByFlight.get(fid).push(e) }
      else extraNoFlight.push(e)
    }
    const result = [...planRows]
    if (showExtraRides) {
      const inserted = new Set()
      for (const [fid, extras] of extraByFlight) {
        let lastIdx = -1
        for (let i = 0; i < result.length; i++) {
          if (!result[i].isExtra && result[i].matched_flight_id === fid) lastIdx = i
        }
        if (lastIdx >= 0) {
          let pos = lastIdx + 1
          while (pos < result.length && result[pos].isExtra) pos++
          result.splice(pos, 0, ...extras.map((e) => ({ ...e, isChild: true })))
          extras.forEach((e) => inserted.add(e.id))
        }
      }
      for (const e of extraRows) {
        if (!inserted.has(e.id)) result.push(e)
      }
    }
    setRows(result)
    if (!silent) setLoading(false)
  }, [canView, planDate, cityId, vehicles, showExtraRides])

  useEffect(() => {
    fetchRows()
  }, [fetchRows])

  // ── Distinct plan dates (for smart prev/next navigation) ─────────────────
  const [planDates, setPlanDates] = useState([])
  const fetchPlanDates = useCallback(async () => {
    let q = supabase.from('ride_plan_rows').select('plan_date').order('plan_date')
    if (cityId != null) q = q.eq('city_id', cityId)
    const { data } = await q
    if (data) setPlanDates([...new Set(data.map((r) => r.plan_date))])
  }, [cityId])
  useEffect(() => { fetchPlanDates() }, [fetchPlanDates])

  // Deadhead / Return Leg rows aren't dispatched directly - they ride along on
  // the ALREADY-BUILT "Also create a Deadhead" (Pickup) / "Also create a
  // Return Leg" (Dropoff) features. Once this row's own sibling is followed,
  // check whether its companion ride now exists and auto-link it. Paired by
  // adjacent `seq`, NOT Trip ID - a Deadhead is the row immediately BEFORE
  // its Pickup, a Return Leg immediately AFTER its Dropoff (confirmed
  // against real data; Trip ID only happens to match for the Deadhead case).
  const siblingBlock = { deadhead: 'pickup', return_leg: 'dropoff' }
  const siblingSeq = (r) => (r.block_type === 'deadhead' ? r.seq + 1 : r.block_type === 'return_leg' ? r.seq - 1 : null)
  const reconciling = useRef(false)
  useEffect(() => {
    if (!canEdit) return
    const pending = rows.filter((r) => r.status === 'pending' && siblingBlock[r.block_type])
    if (!pending.length || reconciling.current) return
    reconciling.current = true
    ;(async () => {
      let changed = false
      for (const r of pending) {
        const sibling = rows.find(
          (s) => s.seq === siblingSeq(r) && s.block_type === siblingBlock[r.block_type] && s.status === 'followed',
        )
        if (!sibling?.ride_id) continue
        const { data: companion } = await supabase
          .from('rides')
          .select('id')
          .eq('return_of_ride_id', sibling.ride_id)
          .eq('block_type', r.block_type)
          .maybeSingle()
        if (companion) {
          await supabase
            .from('ride_plan_rows')
            .update({ status: 'followed', ride_id: companion.id, via_no: sibling.via_no ?? false })
            .eq('id', r.id)
          changed = true
        }
      }
      reconciling.current = false
      if (changed) fetchRows(true)
    })()
  }, [rows, fetchRows, canEdit])

  const canFollow = (r) => r.status === 'pending'

  // Return the adjacent deadhead (seq-1 before a pickup) or return_leg
  // (seq+1 after a dropoff) that pairs with this row, if it's pending.
  const findPairedRow = (r, { ignoreStatus = false } = {}) => {
    if (r.block_type === 'pickup') {
      return rows.find(
        (x) => x.block_type === 'deadhead' && x.seq === r.seq - 1 && x.city_id === r.city_id &&
          (ignoreStatus || x.status === 'pending'),
      ) ?? null
    }
    if (r.block_type === 'dropoff') {
      return rows.find(
        (x) => x.block_type === 'return_leg' && x.seq === r.seq + 1 && x.city_id === r.city_id &&
          (ignoreStatus || x.status === 'pending'),
      ) ?? null
    }
    return null
  }

  // Off-mode export — duty-sheet columns + reporting fields
  const actualCrewMapUrl = (row, actualCrewNames) => {
    const savedRideRoute = gmapsRoute(row.ride?.waypoints)
    if (savedRideRoute) return savedRideRoute

    const names = (actualCrewNames || '').split(',').map((name) => name.trim()).filter(Boolean)
    if (!names.length) return ''
    const crewList = names.map((name) => {
      const cleanName = name.replace(/^\(\d+\)\s*/, '')
      return crew.find((member) => member.name === name || member.name === cleanName)
    })
    if (crewList.some((member) => !member)) return ''

    const city = allowedCities.find((item) => item.id === row.city_id)
    if (!city?.airport_lat || !city?.airport_lng) return ''
    const airport = { name: city.airport_name, lat: city.airport_lat, lng: city.airport_lng }
    const deadheadMode = row.block_type === 'deadhead'
      ? (crewList.length >= 2 ? 'crew' : 'airport')
      : null
    return gmapsRoute(buildRoutePoints(row.block_type, deadheadMode, crewList, airport)) || ''
  }

  // Export the planned route built from the roster matched to this plan row.
  // Keep deadhead routing consistent with the Ride Plan map/KM calculation.
  const plannedCrewMapUrl = (row) => {
    const crewList = (row.crew_matches || [])
      .map((match) => crew.find((member) => member.id === match.crew_id))
      .filter(Boolean)
    if (!crewList.length) return ''
    const city = allowedCities.find((item) => item.id === row.city_id)
    if (!city?.airport_lat || !city?.airport_lng) return ''
    const airport = { name: city.airport_name, lat: city.airport_lat, lng: city.airport_lng }
    const deadheadMode = row.block_type === 'deadhead'
      ? (crewList.length >= 2 ? 'crew' : 'airport')
      : null
    return gmapsRoute(buildRoutePoints(row.block_type, deadheadMode, crewList, airport)) || ''
  }

  const doExportReport = () => {
    const seqMap = new Map(rows.map((r) => [r.seq, r]))
    const cityObj = allowedCities.find((c) => c.id === cityId) || null
    const base = cityObj?.airport_name?.slice(0, 3).toUpperCase() || ''

    const data = rows
      .map((r) => {
        // Deadhead From: for pickups, look for adjacent deadhead at seq-1
        let deadheadFrom = ''
        if (r.block_type === 'pickup') {
          const dh = seqMap.get(r.seq - 1)
          if (dh?.block_type === 'deadhead') deadheadFrom = dh.origin || ''
        }
        return {
          date: r.plan_date,
          base,
          car: r.is_adhoc_car ? '' : (r.car || ''),
          adhoc_car: r.is_adhoc_car ? (r.car || 'Yes') : '',
          block_type: r.block_type,
          trip_id: r.trip_id || '',
          flight_no: r.flight_no || '',
          origin: r.origin || '',
          destination: r.destination || '',
          start_time: r.start_time || '',
          end_time: r.end_time || '',
          distance_km: r.planned_km != null ? Number(r.planned_km).toFixed(2) : '',
          crew_count: r.crew_count != null ? r.crew_count : '',
          crew: r.crew_raw || '',
          actual_crew: r.actual_crew_names || '',
          actual_crew_map_link: actualCrewMapUrl(r, r.actual_crew_names),
          actual_crew_count: (() => {
            if (r.block_type === 'deadhead' || r.block_type === 'return_leg') return 0
            if (!r.actual_crew_names) return ''
            return r.actual_crew_names.split(',').map((s) => s.trim()).filter(Boolean).length
          })(),
          deadhead_from: deadheadFrom,
          return_after_flight: '',
          next_flight_out: '',
          followed: r.status === 'followed' && !r.via_no ? 'Followed'
            : r.status === 'followed' && r.via_no ? 'No'
            : r.status === 'skipped' ? 'Cancelled'
            : 'Pending',
          reason: r.report_reason || r.skip_reason || '',
          actual_km: (() => {
            if (r.status !== 'followed') return ''
            if (r.ride) { const km = billableKm(r.ride); return km != null ? Number(km).toFixed(2) : '' }
            return r.actual_km != null ? Number(r.actual_km).toFixed(2) : ''
          })(),
          actual_vehicle: r.actual_vehicle_no || '',
          reported: r.reported_by_name || '',
          remarks: r.report_remarks || '',
          sim_vs_actual_km: r.fj_km != null ? Number(r.fj_km).toFixed(2) : '',
          map_link: plannedCrewMapUrl(r),
        }
      })

    const cols = [
      { key: 'date', label: 'Date' },
      { key: 'base', label: 'Base' },
      { key: 'car', label: 'Car' },
      { key: 'adhoc_car', label: 'Ad-hoc Car' },
      { key: 'block_type', label: 'Block Type' },
      { key: 'trip_id', label: 'Trip ID' },
      { key: 'flight_no', label: 'Flight No' },
      { key: 'origin', label: 'Origin' },
      { key: 'destination', label: 'Destination' },
      { key: 'start_time', label: 'Start Time' },
      { key: 'end_time', label: 'End Time' },
      { key: 'distance_km', label: 'Distance (km)' },
      { key: 'sim_vs_actual_km', label: 'Sim vs Actual KM' },
      { key: 'map_link', label: 'Map Link' },
      { key: 'actual_km', label: 'Actual KM' },
      { key: 'crew_count', label: 'Crew Count' },
      { key: 'crew', label: 'Crew' },
      { key: 'actual_crew', label: 'Actual Crew' },
      { key: 'actual_crew_map_link', label: 'Actual Crew Map Link' },
      { key: 'actual_crew_count', label: 'A Crew C' },
      { key: 'deadhead_from', label: 'Deadhead From' },
      { key: 'return_after_flight', label: 'Return After Flight' },
      { key: 'next_flight_out', label: 'Next Flight Out' },
      { key: 'followed', label: 'Followed' },
      { key: 'reason', label: 'Reason' },
      { key: 'actual_vehicle', label: 'Actual Vehicle' },
      { key: 'reported', label: 'Reported' },
      { key: 'remarks', label: 'Remarks' },
    ]
    downloadCsv(`ride-plan-report-${planDate}.csv`, toCsv(cols, data))
    toast.success(`Exported ${data.length} row(s)`)
  }

  const doExportRange = async () => {
    const { from, to } = exportRange
    if (!from || !to) return
    setExportRangeBusy(true)
    try {
      // Paginated fetch for the date range
      let allRows = []
      let offset = 0
      const PAGE = 1000
      while (true) {
        let q = supabase
          .from('ride_plan_rows')
          .select('*, ride:rides(id, ref_no, return_of_ride_id, deadhead_mode, block_type, distance_km, status, count_km, vehicle_id, is_adhoc_vehicle, adhoc_vehicle_no, waypoints)')
          .gte('plan_date', from)
          .lte('plan_date', to)
          .order('plan_date')
          .order('seq')
          .range(offset, offset + PAGE - 1)
        if (cityId != null) q = q.eq('city_id', cityId)
        const { data: pageData, error } = await q
        if (error) { toast.error('Export failed'); return }
        allRows = allRows.concat(pageData ?? [])
        if ((pageData ?? []).length < PAGE) break
        offset += PAGE
      }

      // Fetch crew for all linked rides
      const rideIds = [...new Set(allRows.filter((r) => r.ride?.id).map((r) => r.ride.id))]
      let crewByRide = new Map()
      if (rideIds.length) {
        const { data: rc } = await supabase
          .from('ride_crew')
          .select('ride_id, seq, crew:crew(name)')
          .in('ride_id', rideIds)
          .order('seq')
        crewByRide = (rc ?? []).reduce((m, x) => {
          const arr = m.get(x.ride_id) || []
          if (x.crew?.name) arr.push(x.crew.name)
          return m.set(x.ride_id, arr)
        }, new Map())
      }

      // Per-date seq maps for deadhead_from lookup
      const rowsByDate = {}
      allRows.forEach((r) => {
        if (!rowsByDate[r.plan_date]) rowsByDate[r.plan_date] = []
        rowsByDate[r.plan_date].push(r)
      })
      const seqMapsByDate = {}
      Object.entries(rowsByDate).forEach(([d, rs]) => {
        seqMapsByDate[d] = new Map(rs.map((r) => [r.seq, r]))
      })

      const cityMap = Object.fromEntries(allowedCities.map((c) => [c.id, c]))

      const csvData = allRows.map((r) => {
        const cityObj = cityMap[r.city_id] || null
        const base = cityObj?.airport_name?.slice(0, 3).toUpperCase() || ''
        const actualCrewArr = r.ride?.id
          ? (crewByRide.get(r.ride.id) || [])
          : r.actual_crew_names
            ? r.actual_crew_names.split(',').map((n) => n.trim()).filter(Boolean)
            : []
        const actualCrewNames = actualCrewArr.join(', ')
        const actualVehicleNo = r.ride?.is_adhoc_vehicle
          ? (r.ride.adhoc_vehicle_no || '').replace(/^Ad-Hoc 0*(\d+)$/, 'Ad-Hoc $1')
          : r.ride?.vehicle_id
            ? vehicles.find((v) => v.id === r.ride.vehicle_id)?.vehicle_no ?? ''
            : r.actual_vehicle_no || ''
        let deadheadFrom = ''
        if (r.block_type === 'pickup') {
          const sm = seqMapsByDate[r.plan_date] || new Map()
          const dh = sm.get(r.seq - 1)
          if (dh?.block_type === 'deadhead') deadheadFrom = dh.origin || ''
        }
        return {
          date: r.plan_date,
          base,
          car: r.is_adhoc_car ? '' : (r.car || ''),
          adhoc_car: r.is_adhoc_car ? (r.car || 'Yes') : '',
          block_type: r.block_type,
          trip_id: r.trip_id || '',
          flight_no: r.flight_no || '',
          origin: r.origin || '',
          destination: r.destination || '',
          start_time: r.start_time || '',
          end_time: r.end_time || '',
          distance_km: r.planned_km != null ? Number(r.planned_km).toFixed(2) : '',
          actual_km: (() => {
            if (r.status !== 'followed') return ''
            if (r.ride) { const km = billableKm(r.ride); return km != null ? Number(km).toFixed(2) : '' }
            return r.actual_km != null ? Number(r.actual_km).toFixed(2) : ''
          })(),
          crew_count: r.crew_count != null ? r.crew_count : '',
          crew: r.crew_raw || '',
          actual_crew: actualCrewNames,
          actual_crew_map_link: actualCrewMapUrl(r, actualCrewNames),
          actual_crew_count: (() => {
            if (r.block_type === 'deadhead' || r.block_type === 'return_leg') return 0
            if (!actualCrewNames) return ''
            return actualCrewArr.length
          })(),
          deadhead_from: deadheadFrom,
          return_after_flight: '',
          next_flight_out: '',
          followed: r.status === 'followed' && !r.via_no ? 'Followed'
            : r.status === 'followed' && r.via_no ? 'No'
            : r.status === 'skipped' ? 'Cancelled'
            : 'Pending',
          reason: r.report_reason || r.skip_reason || '',
          actual_vehicle: actualVehicleNo,
          reported: r.reported_by_name || '',
          remarks: r.report_remarks || '',
          sim_vs_actual_km: r.fj_km != null ? Number(r.fj_km).toFixed(2) : '',
          map_link: plannedCrewMapUrl(r),
        }
      })

      const cols = [
        { key: 'date', label: 'Date' },
        { key: 'base', label: 'Base' },
        { key: 'car', label: 'Car' },
        { key: 'adhoc_car', label: 'Ad-hoc Car' },
        { key: 'block_type', label: 'Block Type' },
        { key: 'trip_id', label: 'Trip ID' },
        { key: 'flight_no', label: 'Flight No' },
        { key: 'origin', label: 'Origin' },
        { key: 'destination', label: 'Destination' },
        { key: 'start_time', label: 'Start Time' },
        { key: 'end_time', label: 'End Time' },
        { key: 'distance_km', label: 'Distance (km)' },
        { key: 'sim_vs_actual_km', label: 'Sim vs Actual KM' },
        { key: 'map_link', label: 'Map Link' },
        { key: 'actual_km', label: 'Actual KM' },
        { key: 'crew_count', label: 'Crew Count' },
        { key: 'crew', label: 'Crew' },
        { key: 'actual_crew', label: 'Actual Crew' },
        { key: 'actual_crew_map_link', label: 'Actual Crew Map Link' },
        { key: 'actual_crew_count', label: 'A Crew C' },
        { key: 'deadhead_from', label: 'Deadhead From' },
        { key: 'return_after_flight', label: 'Return After Flight' },
        { key: 'next_flight_out', label: 'Next Flight Out' },
        { key: 'followed', label: 'Followed' },
        { key: 'reason', label: 'Reason' },
        { key: 'actual_vehicle', label: 'Actual Vehicle' },
        { key: 'reported', label: 'Reported' },
        { key: 'remarks', label: 'Remarks' },
      ]
      const filename = from === to
        ? `ride-plan-report-${from}.csv`
        : `ride-plan-report-${from}-to-${to}.csv`
      downloadCsv(filename, toCsv(cols, csvData))
      toast.success(`Exported ${csvData.length} row(s)`)
      setExportRangeOpen(false)
    } finally {
      setExportRangeBusy(false)
    }
  }

  // Off-mode Follow confirms the actual vehicle before marking the pair followed.
  const doQuickFollow = (r) => {
    const paired = findPairedRow(r)
    setQuickReport({ row: r, pairedRow: paired, followOnly: true })
  }

  // Off-mode UserPlus: if same-flight pending plan rows exist, show merge picker first.
  // Otherwise fall through to creating a new row via QuickReportModal.
  const openQuickReportForCrew = useCallback((planRowId, crewId) => {
    const planRow = rows.find((r) => r.id === planRowId)
    if (!planRow) return
    const crewObj = crew.find((c) => c.id === crewId) ?? null

    const sameFlightRows = rows.filter(
      (r) =>
        r.id !== planRowId &&
        !r.isExtra &&
        r.matched_flight_id &&
        r.matched_flight_id === planRow.matched_flight_id &&
        r.block_type === planRow.block_type &&
        r.status === 'pending' &&
        r.plan_date === planRow.plan_date &&
        r.city_id === planRow.city_id,
    )

    if (sameFlightRows.length > 0) {
      setCrewMerge({ planRow, crewObj, sameFlightRows })
    } else {
      setQuickReport({ row: planRow, pairedRow: findPairedRow(planRow, { ignoreStatus: true }), singleCrewId: crewId, isNew: true })
    }
  }, [rows, crew, findPairedRow])

  // Open the full ride view modal.  Cache hit = instant; miss = one fetch.
  const openRideView = useCallback(async (rideId) => {
    if (!rideId) return
    if (rideCache.current.has(rideId)) {
      setViewRide(rideCache.current.get(rideId))
      return
    }
    setViewLoading(true)
    const { data, error } = await supabase.from('rides').select(RIDE_SELECT).eq('id', rideId).single()
    setViewLoading(false)
    if (error || !data) return toast.error('Could not load ride details')
    rideCache.current.set(rideId, data)
    setViewRide(data)
  }, [])

  // Refresh Pakistan clock every minute so deadline badges stay current.
  useEffect(() => {
    const id = setInterval(() => setNowPk(pkNow()), 60_000)
    return () => clearInterval(id)
  }, [])

  // Returns minutes until start_time on planDate; null when not applicable.
  // const minutesUntil = useCallback((r) => {
  //   if (!r.start_time || r.status !== 'pending') return null
  //   const [hh, mm] = r.start_time.split(':').map(Number)
  //   const target = new Date(Date.UTC(
  //     ...planDate.split('-').map(Number).map((v, i) => i === 1 ? v - 1 : v),
  //     hh - 5, mm  // planDate is PK date; convert HH:MM PK to UTC
  //   ))
  //   return Math.round((target - nowPk) / 60_000)
  // }, [planDate, nowPk])
  const minutesUntil = useCallback(() => null, [])

  // Fetch a plan row, build the RideModal prefill, open the modal inline.
  const openPlanRideModal = async (planRowId, viaNo = false, skipReason = null) => {
    const { data: planRow, error } = await supabase
      .from('ride_plan_rows')
      .select('*')
      .eq('id', planRowId)
      .single()
    if (error || !planRow) return toast.error('Could not load the plan row')

    let pairedRowId = null
    const pairedBlock = planRow.block_type === 'pickup' ? 'deadhead' : planRow.block_type === 'dropoff' ? 'return_leg' : null
    if (pairedBlock) {
      const targetSeq = planRow.block_type === 'pickup' ? planRow.seq - 1 : planRow.seq + 1
      let pairQ = supabase
        .from('ride_plan_rows')
        .select('id')
        .eq('city_id', planRow.city_id)
        .eq('seq', targetSeq)
        .eq('block_type', pairedBlock)
        .eq('status', 'pending')
      if (planRow.car) pairQ = pairQ.eq('car', planRow.car)
      const { data: pair } = await pairQ.maybeSingle()
      pairedRowId = pair?.id ?? null
    }

    const initial = buildPlanInitial(planRow, { flights, crew, viaNo })
    if (pairedRowId) {
      if (planRow.block_type === 'pickup') initial.alsoDeadhead = true
      else if (planRow.block_type === 'dropoff') initial.alsoReturnLeg = true
    }

    // Crew availability check: warn if any planned crew are already on another
    // ride (any flight) that overlaps this plan row's time window.
    const crewIds = (planRow.crew_matches || []).map((m) => m.crew_id).filter(Boolean)
    if (crewIds.length && planRow.start_time && planRow.plan_date) {
      const dayStart = `${planRow.plan_date}T00:00:00+05:00`
      const dayEnd   = `${planRow.plan_date}T23:59:59+05:00`
      const { data: busyLinks } = await supabase
        .from('ride_crew')
        .select('crew_id, ride:rides!inner(id, ref_no, start_at, end_at, status, flight_no, block_type)')
        .in('crew_id', crewIds)
        .neq('ride.status', 'cancelled')
        .gte('ride.start_at', dayStart)
        .lte('ride.start_at', dayEnd)

      if (busyLinks?.length) {
        // Build a PK ISO timestamp for this plan row's window.
        const planStart = new Date(`${planRow.plan_date}T${planRow.start_time}:00+05:00`)
        const planEnd   = planRow.end_time
          ? new Date(`${planRow.plan_date}T${planRow.end_time}:00+05:00`)
          : new Date(planStart.getTime() + 90 * 60_000)

        const conflicts = busyLinks.filter((lk) => {
          const rStart = new Date(lk.ride.start_at)
          const rEnd   = new Date(lk.ride.end_at)
          return rStart < planEnd && rEnd > planStart
        })

        if (conflicts.length) {
          const conflictNames = conflicts.map((lk) => {
            const c = crew.find((x) => x.id === lk.crew_id)
            return `${c?.name ?? 'Crew'} — Ride ${lk.ride.ref_no} (${lk.ride.flight_no || lk.ride.block_type})`
          })
          // Store conflict info; the modal's "Proceed" callback will open rideModal.
          setCrewConflict({
            names: conflictNames,
            onProceed: () => setRideModal({ initial, planRowId: planRow.id, pairedRowId, viaNo, skipReason }),
          })
          return
        }
      }
    }

    setRideModal({ initial, planRowId: planRow.id, pairedRowId, viaNo, skipReason })
  }

  // Crew-mismatch quick-dispatch: opens Add Ride pre-filled with a SINGLE
  // crew member from a followed plan row where that crew member was not
  // included in the dispatched ride.  No plan row is linked on completion
  // (planRowId: null) - the created ride shows up as an extra row.
  const openCrewDispatchModal = useCallback(async (planRowId, crewId) => {
    const { data: planRow, error } = await supabase
      .from('ride_plan_rows')
      .select('*')
      .eq('id', planRowId)
      .single()
    if (error || !planRow) return toast.error('Could not load plan row')
    const crewObj = crew.find((c) => c.id === crewId)
    const initial = buildPlanInitial(planRow, { flights, crew, viaNo: false })
    if (crewObj) initial.crewList = [crewObj]
    if (planRow.block_type === 'pickup') initial.alsoDeadhead = true
    if (planRow.block_type === 'dropoff') initial.alsoReturnLeg = true
    setRideModal({ initial, planRowId: null, pairedRowId: null, viaNo: false, skipReason: null })
  }, [crew, flights])

  // "No" collects a reason, then opens the inline Add Ride modal.
  // The reason is NOT written to the DB yet — it is saved together with the
  // `followed` update in onRideModalDone, so closing the modal without
  // submitting has zero side-effects on the plan row.
  const doNoReason = (reason) => {
    if (!noReasonFor) return
    const trimmed = reason.trim()
    const id = noReasonFor.id
    setNoReasonFor(null)
    openPlanRideModal(id, true, trimmed || null)
  }

  const onRideModalDone = async (result) => {
    const m = rideModal
    setRideModal(null)

    if (m?.isAddRow) {
      const { flightObj, skipReason } = m.addRowData
      const { afterSeq } = m.addRowData
      const parts = (flightObj.flight_code || '').split('-')
      const origin = parts[0] || ''
      const destination = parts.slice(1).join('-') || ''
      const planRows = rows.filter((r) => !r.isExtra)
      const maxSeq = Math.max(0, ...planRows.map((r) => r.seq))

      // If inserting after a specific row, shift all rows with seq > afterSeq up
      // to make room for the new row(s).
      const totalNew = (result?.deadheadRideId || result?.returnLegRideId) ? 2 : 1
      if (afterSeq != null) {
        const toShift = planRows.filter((r) => r.seq > afterSeq).map((r) => r.id)
        if (toShift.length) {
          // Supabase doesn't support bulk conditional increment, so update in batch
          for (const id of toShift) {
            await supabase.from('ride_plan_rows').update({ seq: planRows.find((r) => r.id === id).seq + totalNew }).eq('id', id)
          }
        }
      }
      const baseSeq = afterSeq != null ? afterSeq + 1 : maxSeq + 1

      // Helper: fetch a ride's actual data + crew, then insert a plan row for it
      const insertAddRow = async (rideId, seqOffset) => {
        let actualCrewNames = null
        let actualVehicleNo = null
        let rideNotes = null
        let actualKm = null
        let blockType = flightObj.block_type || 'pickup'
        if (rideId) {
          const [{ data: rideData }, { data: rc }] = await Promise.all([
            supabase.from('rides').select('notes, distance_km, vehicle_id, is_adhoc_vehicle, adhoc_vehicle_no, block_type').eq('id', rideId).maybeSingle(),
            supabase.from('ride_crew').select('crew:crew(name)').eq('ride_id', rideId).order('seq'),
          ])
          if (rideData) {
            rideNotes = rideData.notes || null
            actualKm = rideData.distance_km || null
            blockType = rideData.block_type || blockType
            if (rideData.is_adhoc_vehicle) {
              actualVehicleNo = rideData.adhoc_vehicle_no || 'Ad-Hoc'
            } else if (rideData.vehicle_id) {
              const v = vehicles.find((vv) => vv.id === rideData.vehicle_id)
              actualVehicleNo = v?.vehicle_no || null
            }
          }
          const names = (rc ?? []).map((x) => x.crew?.name).filter(Boolean)
          if (names.length) actualCrewNames = names.join(', ')
        }
        const { data: imp, error: impErr } = await supabase
          .from('ride_plan_imports')
          .insert({ city_id: flightObj.city_id, file_name: null, row_count: 1, created_by: profile?.id ?? null })
          .select('id').single()
        if (impErr) { toast.error(impErr.message); return false }
        const { error } = await supabase.from('ride_plan_rows').insert({
          plan_date: planDate,
          city_id: flightObj.city_id,
          block_type: blockType,
          matched_flight_id: flightObj.id,
          flight_no: flightObj.flight_no,
          trip_id: '',
          origin,
          destination,
          status: 'followed',
          via_no: true,
          skip_reason: skipReason || null,
          ride_id: rideId,
          crew_matches: [],
          seq: baseSeq + seqOffset - 1,
          import_id: imp.id,
          actual_crew_names: actualCrewNames,
          actual_vehicle_no: actualVehicleNo,
          report_remarks: rideNotes,
          reported_by_name: profile?.full_name || null,
          actual_km: actualKm,
        })
        if (error) { toast.error(error.message); return false }
        return true
      }

      const mainId = result?.rideId ?? null
      const deadheadId = result?.deadheadRideId ?? null
      const returnLegId = result?.returnLegRideId ?? null

      if (deadheadId) {
        // Deadhead comes BEFORE pickup
        await insertAddRow(deadheadId, 1)
        await insertAddRow(mainId, 2)
      } else if (returnLegId) {
        // Return Leg comes AFTER dropoff
        await insertAddRow(mainId, 1)
        await insertAddRow(returnLegId, 2)
      } else {
        await insertAddRow(mainId, 1)
      }
      fetchRows(true)
      fetchPlanDates()
      return
    }

    if (!m?.planRowId) { fetchRows(true); return }
    const rideId = result?.rideId ?? null
    const pairedRideId = result?.deadheadRideId ?? result?.returnLegRideId ?? null
    const actorName = (profile?.full_name || '').trim() || profile?.email || null
    const upd = await supabase
      .from('ride_plan_rows')
      .update({ status: 'followed', ride_id: rideId, via_no: m.viaNo ?? false, skip_reason: m.skipReason ?? null, reported_by_name: actorName, reported_at: new Date().toISOString() })
      .eq('id', m.planRowId)
      .select('id')
    if (upd.error || !upd.data?.length) {
      toast.error(upd.error?.message || 'Ride created, but the plan row could not be updated')
    }
    if (m.pairedRowId && pairedRideId) {
      await supabase
        .from('ride_plan_rows')
        .update({ status: 'followed', ride_id: pairedRideId, via_no: m.viaNo ?? false, reported_by_name: actorName, reported_at: new Date().toISOString() })
        .eq('id', m.pairedRowId)
    } else if (!m.pairedRowId && pairedRideId) {
      const parent = rows.find((planRow) => planRow.id === m.planRowId)
      const { data: pairedRide, error: pairedRideError } = await supabase
        .from('rides')
        .select('id, city_id, flight_no, block_type, ride_date, start_at, end_at, vehicle_id, is_adhoc_vehicle, adhoc_vehicle_no, distance_km, origin_label, dest_label, ride_crew(seq, crew_id, crew:crew(id, name, employee_no, designation))')
        .eq('id', pairedRideId)
        .maybeSingle()
      if (pairedRideError || !pairedRide || !parent) {
        toast.error(pairedRideError?.message || 'Companion ride was created, but its plan row could not be prepared')
      } else {
        const pairBlock = pairedRide.block_type
        const pairSeq = pairBlock === 'deadhead' ? parent.seq : parent.seq + 1
        const { data: existingPair } = await supabase
          .from('ride_plan_rows')
          .select('id')
          .eq('city_id', parent.city_id)
          .eq('plan_date', parent.plan_date)
          .eq('seq', pairSeq)
          .eq('block_type', pairBlock)
          .maybeSingle()
        if (existingPair) {
          await supabase.from('ride_plan_rows').update({
            status: 'followed', ride_id: pairedRideId, via_no: m.viaNo ?? false,
          }).eq('id', existingPair.id)
        } else {
          const shiftQuery = supabase
            .from('ride_plan_rows')
            .select('id, seq')
            .eq('city_id', parent.city_id)
            .eq('plan_date', parent.plan_date)
          const { data: rowsToShift, error: shiftError } = pairBlock === 'deadhead'
            ? await shiftQuery.gte('seq', parent.seq)
            : await shiftQuery.gt('seq', parent.seq)
          if (shiftError) {
            toast.error(`Companion ride created, but plan order could not be shifted: ${shiftError.message}`)
          } else {
            const shifted = await Promise.all((rowsToShift ?? []).sort((a, b) => b.seq - a.seq).map((planRow) =>
              supabase.from('ride_plan_rows').update({ seq: planRow.seq + 1 }).eq('id', planRow.id),
            ))
            const failedShift = shifted.find((item) => item.error)?.error
            if (failedShift) {
              toast.error(`Companion ride created, but plan order could not be shifted: ${failedShift.message}`)
            } else {
              const crewMatches = (pairedRide.ride_crew ?? []).map((link) => ({
                crew_id: link.crew_id,
                ...(link.crew?.name ? { name: link.crew.name } : {}),
                ...(link.crew?.employee_no ? { employee_no: link.crew.employee_no } : {}),
                ...(link.crew?.designation ? { designation: link.crew.designation } : {}),
              }))
              const vehicleNo = pairedRide.is_adhoc_vehicle
                ? pairedRide.adhoc_vehicle_no
                : vehicles.find((vehicle) => vehicle.id === pairedRide.vehicle_id)?.vehicle_no ?? parent.car
              const asPkTime = (value) => value
                ? new Date(value).toLocaleTimeString('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', hour12: false })
                : null
              const { error: insertPairError } = await supabase.from('ride_plan_rows').insert({
                import_id: parent.import_id,
                city_id: parent.city_id,
                plan_date: parent.plan_date,
                trip_id: `${parent.trip_id || parent.flight_no || parent.id}${pairBlock === 'deadhead' ? '-D' : '-R'}`,
                block_type: pairBlock,
                car: vehicleNo || parent.car,
                is_adhoc_car: Boolean(pairedRide.is_adhoc_vehicle),
                flight_no: pairedRide.flight_no || parent.flight_no,
                origin: pairedRide.origin_label,
                destination: pairedRide.dest_label,
                start_time: asPkTime(pairedRide.start_at),
                end_time: asPkTime(pairedRide.end_at),
                planned_km: pairedRide.distance_km,
                crew_count: 0,
                crew_raw: crewMatches.map((match) => match.name).filter(Boolean).join(', ') || null,
                crew_matches: crewMatches,
                matched_flight_id: parent.matched_flight_id,
                matched_vehicle_id: parent.matched_vehicle_id,
                status: 'followed',
                via_no: m.viaNo ?? false,
                skip_reason: m.skipReason ?? null,
                ride_id: pairedRideId,
                actual_crew_names: crewMatches.map((match) => match.name).filter(Boolean).join(', ') || null,
                actual_vehicle_no: vehicleNo || null,
                actual_km: pairedRide.distance_km,
                seq: pairSeq,
              })
              if (insertPairError) toast.error(`Companion ride created, but plan row insert failed: ${insertPairError.message}`)
            }
          }
        }
      }
    }
    fetchRows(true)
  }

  // A "Skip" can instead LINK an already-created ride (e.g. one dispatched
  // manually on the Rides page, outside the Follow flow) by its ref number -
  // the row then counts as followed and its Actual KM feeds the report,
  // same as a row that went through Follow.
  const doSkip = async (reason, refNo) => {
    if (!skipFor) return
    if (refNo) {
      const { data: linkedRide, error: findErr } = await supabase
        .from('rides')
        .select('id')
        .eq('ref_no', Number(refNo))
        .maybeSingle()
      if (findErr) return toast.error(findErr.message)
      if (!linkedRide) return toast.error(`Ride ${refNo} not found`)
      const { error } = await supabase
        .from('ride_plan_rows')
        .update({
          status: 'followed',
          ride_id: linkedRide.id,
          skip_reason: reason.trim() || null,
          via_no: true,
        })
        .eq('id', skipFor.id)
      if (error) return toast.error(error.message)
      toast.success(`Linked to ride ${refNo}`)
      setSkipFor(null)
      return fetchRows(true)
    }
    const pairedPlanRow = findPairedRow(skipFor, { ignoreStatus: true })
    const rowsToCancel = [skipFor, ...(pairedPlanRow ? [pairedPlanRow] : [])]
    const { error } = await supabase
      .from('ride_plan_rows')
      .update({ status: 'skipped', skip_reason: reason.trim() || null, reported_by_name: (profile?.full_name || '').trim() || profile?.email || null, reported_at: new Date().toISOString() })
      .in('id', rowsToCancel.map((row) => row.id))
    if (error) return toast.error(error.message)
    toast.success(pairedPlanRow ? 'Ride and paired leg cancelled' : 'Ride cancelled')
    setSkipFor(null)
    fetchRows(true)
  }

  const doCancelPlanRide = async (reason) => {
    if (!cancelFor?.ride?.id) return
    const cancelPayload = {
      status: 'cancelled',
      cancel_reason: reason,
      cancelled_at: new Date().toISOString(),
      cancelled_by: profile?.id ?? null,
      count_km: false,
    }

    const actorName = (profile?.full_name || '').trim() || profile?.email || null
    await supabase.from('ride_plan_rows')
      .update({ reported_by_name: actorName, reported_at: new Date().toISOString() })
      .eq('id', cancelFor.id)

    // Cancel the main ride
    const { error: rideErr } = await supabase
      .from('rides')
      .update(cancelPayload)
      .eq('id', cancelFor.ride.id)
    if (rideErr) return toast.error(rideErr.message)

    // Cancel any companion rides (deadhead / return leg) chained to this ride
    const { data: companions, error: compErr } = await supabase
      .from('rides')
      .select('id')
      .eq('return_of_ride_id', cancelFor.ride.id)
      .neq('status', 'cancelled')
    if (compErr) toast.error('Companion query error: ' + compErr.message)
    if (companions?.length) {
      await supabase.from('rides').update(cancelPayload).in('id', companions.map((c) => c.id))
    }

    // Also cancel the adjacent paired plan row (deadhead / return leg) if it is still pending
    const pairedPlanRow = findPairedRow(cancelFor, { ignoreStatus: true })
    if (pairedPlanRow && pairedPlanRow.status === 'pending') {
      await supabase
        .from('ride_plan_rows')
        .update({ status: 'skipped', skip_reason: 'Paired ride cancelled', reported_by_name: actorName, reported_at: new Date().toISOString() })
        .eq('id', pairedPlanRow.id)
    }

    // Plan rows stay as 'followed' — the cancelled ride is still linked.
    // SuperAdmin uses the Reset button (RotateCcw) to clear the row back to pending.
    setCancelFor(null)
    fetchRows(true)
  }

  const reopen = async (row) => {
    const { error } = await supabase
      .from('ride_plan_rows')
      .update({ status: 'pending', skip_reason: null, ride_id: null, via_no: false })
      .eq('id', row.id)
    if (error) return toast.error(error.message)
    fetchRows(true)
  }

  // Deletes this day's plan rows only (not the rides they were followed
  // into) - a plan can be re-uploaded after a correction without touching
  // whatever has already been dispatched. `.select('id')` + checking the
  // returned count (rather than trusting a null `error`) matters here - an
  // RLS policy that silently excludes some rows (e.g. a city the caller
  // can't touch) still reports no error, so a delete that quietly did
  // nothing (or did less than expected) used to look identical to success.
  const doDeletePlan = async () => {
    setDeleting(true)
    // `rows` also holds synthetic "Extra ride" entries (see fetchRows below)
    // that were never real ride_plan_rows to begin with - exclude them or
    // this comparison would always look like a partial delete.
    const expected = rows.filter((r) => !r.isExtra).length
    let q = supabase.from('ride_plan_rows').delete().eq('plan_date', planDate)
    if (cityId != null) q = q.eq('city_id', cityId)
    const { data, error } = await q.select('id')
    setDeleting(false)
    if (error) return toast.error(error.message)
    const deleted = data?.length ?? 0
    if (deleted === 0) return toast.error('Nothing was deleted - check your permissions for this city')
    if (deleted < expected) {
      toast.error(`Only ${deleted} of ${expected} row(s) deleted - the rest may belong to a city you can't edit`)
    } else {
      toast.success(`Deleted the plan for ${fmtDate(planDate)}`)
    }
    setDeletePlanOpen(false)
    fetchPlanDates()
    fetchRows(true)
  }

  const doReset = async () => {
    const row = resetConfirm
    setResetConfirm(null)
    const paired = findPairedRow(row, { ignoreStatus: true })
    const ids = [row.id, ...(paired ? [paired.id] : [])]
    const { error } = await supabase.from('ride_plan_rows').update({
      status: 'pending',
      ride_id: null,
      via_no: false,
      skip_reason: null,
      actual_crew_names: null,
      actual_vehicle_no: null,
      actual_km: null,
      report_reason: null,
      report_remarks: null,
      reported_by_name: null,
      reported_at: null,
    }).in('id', ids)
    if (error) { toast.error('Reset failed: ' + error.message); return }
    toast.success(paired ? 'Reset to pending (+ paired row)' : 'Reset to pending')
    fetchRows(true)
  }

  const rowActualKm = (r) => {
    if (r.ride) return Number(billableKm(r.ride)) || 0
    return Number(r.actual_km) || 0
  }

  const [recalcBusy, setRecalcBusy] = useState({})
  const [kmEditId, setKmEditId] = useState(null)
  const [kmEditVal, setKmEditVal] = useState('')

  const saveKmEdit = async (id) => {
    const val = parseFloat(kmEditVal)
    if (!Number.isFinite(val) || val < 0) { setKmEditId(null); return }
    const { error } = await supabase.from('ride_plan_rows')
      .update({ actual_km: parseFloat(val.toFixed(2)) }).eq('id', id)
    if (error) { toast.error(error.message); return }
    setKmEditId(null)
    fetchRows(true)
  }

  // ── Bulk recalculate ────────────────────────────────────────────────────────
  const missingKmRows = useMemo(
    () => rows.filter((r) => !r.isExtra && r.status === 'followed' && r.via_no && !r.ride && r.actual_km == null),
    [rows],
  )
  const [kmBulkOpen, setKmBulkOpen] = useState(false)
  const [kmBulkSel, setKmBulkSel] = useState(new Set())
  const [kmBulkProg, setKmBulkProg] = useState({}) // id -> 'calc'|'done'|'error'
  const [kmBulkRunning, setKmBulkRunning] = useState(false)

  const openKmBulk = () => {
    setKmBulkSel(new Set(missingKmRows.map((r) => r.id)))
    setKmBulkProg({})
    setKmBulkOpen(true)
  }

  const calcKmForRow = async (r) => {
    let crewObjs = []
    if (r.actual_crew_names) {
      crewObjs = r.actual_crew_names.split(',').map((n) => n.trim()).filter(Boolean)
        .map((name) => crew.find((c) => c.name === name)).filter(Boolean)
    }
    if (!crewObjs.length) {
      crewObjs = (r.crew_matches ?? []).filter((m) => m.crew_id)
        .map((m) => crew.find((c) => c.id === m.crew_id)).filter(Boolean)
    }
    const rowCity = allowedCities.find((c) => c.id === r.city_id)
    const airport = rowCity
      ? { name: rowCity.airport_name, lat: rowCity.airport_lat, lng: rowCity.airport_lng }
      : {}
    const pts = buildRoutePoints(r.block_type, null, crewObjs, airport)
    if (!routeComplete(pts) || !import.meta.env.VITE_ORS_API_KEY) return null
    const info = await routeInfo(pts.map((p) => [p.lng, p.lat]))
    if (!info) return null
    return parseFloat((info.distanceKm + blockExtraKm(r.block_type, rowCity)).toFixed(2))
  }

  const runKmBulk = async () => {
    setKmBulkRunning(true)
    const selected = missingKmRows.filter((r) => kmBulkSel.has(r.id))
    for (const r of selected) {
      setKmBulkProg((p) => ({ ...p, [r.id]: 'calc' }))
      const km = await calcKmForRow(r)
      if (km != null) {
        await supabase.from('ride_plan_rows').update({ actual_km: km }).eq('id', r.id)
        setKmBulkProg((p) => ({ ...p, [r.id]: 'done' }))
      } else {
        setKmBulkProg((p) => ({ ...p, [r.id]: 'error' }))
      }
    }
    setKmBulkRunning(false)
    fetchRows(true)
  }

  const toggleBulkRow = (id) => setKmBulkSel((prev) => {
    const next = new Set(prev)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })
  const doRecalcKm = async (r) => {
    setRecalcBusy((p) => ({ ...p, [r.id]: true }))
    // Prefer actual_crew_names (set by QRM) over planned crew_matches
    let crewObjs = []
    if (r.actual_crew_names) {
      crewObjs = r.actual_crew_names.split(',').map((n) => n.trim()).filter(Boolean)
        .map((name) => crew.find((c) => c.name === name)).filter(Boolean)
    }
    if (!crewObjs.length) {
      crewObjs = (r.crew_matches ?? []).filter((m) => m.crew_id)
        .map((m) => crew.find((c) => c.id === m.crew_id)).filter(Boolean)
    }
    const rowCity = allowedCities.find((c) => c.id === r.city_id)
    const airport = rowCity
      ? { name: rowCity.airport_name, lat: rowCity.airport_lat, lng: rowCity.airport_lng }
      : {}
    const pts = buildRoutePoints(r.block_type, null, crewObjs, airport)
    if (!routeComplete(pts)) {
      toast.error('Crew coordinates missing — edit the report to fix')
      setRecalcBusy((p) => ({ ...p, [r.id]: false }))
      return
    }
    if (!import.meta.env.VITE_ORS_API_KEY) {
      toast.error('ORS API key not configured in Vercel env vars')
      setRecalcBusy((p) => ({ ...p, [r.id]: false }))
      return
    }
    const coords = pts.map((p) => [p.lng, p.lat])
    const info = await routeInfo(coords)
    if (!info) {
      toast.error('Route calculation failed')
      setRecalcBusy((p) => ({ ...p, [r.id]: false }))
      return
    }
    const extraKm = blockExtraKm(r.block_type, rowCity)
    const kmVal = parseFloat((info.distanceKm + extraKm).toFixed(2))
    const { error } = await supabase.from('ride_plan_rows').update({ actual_km: kmVal }).eq('id', r.id)
    if (error) { toast.error(error.message) } else { toast.success(`KM updated: ${kmVal}`); fetchRows(true) }
    setRecalcBusy((p) => ({ ...p, [r.id]: false }))
  }

  const report = useMemo(() => {
    const byBlock = {}
    for (const r of rows) {
      const b = (byBlock[r.block_type] ??= {
        block: r.block_type,
        followed: 0,
        plannedKm: 0,
        actualKm: 0,
        crewMismatch: 0,
      })
      if (r.status !== 'followed') continue
      b.followed += 1
      b.plannedKm += Number(r.planned_km) || 0
      b.actualKm += rowActualKm(r)
      if (hasCrewMismatch(r)) b.crewMismatch += 1
    }
    return Object.values(byBlock)
  }, [rows])

  // Top summary: the WHOLE day's planned KM per block type (every row, not
  // just followed ones - this is the plan itself), alongside how much of it
  // has actually happened so far (followed rows only).
  const summary = useMemo(() => {
    const byBlock = Object.fromEntries(SUMMARY_BLOCKS.map((b) => [b, { plannedKm: 0, actualKm: 0, followed: 0 }]))
    for (const r of rows) {
      const b = byBlock[r.block_type]
      if (!b) continue
      b.plannedKm += Number(r.planned_km) || 0
      if (r.status === 'followed') {
        b.followed += 1
        b.actualKm += rowActualKm(r)
      }
    }
    byBlock.total = Object.values(byBlock).reduce(
      (t, b) => ({ plannedKm: t.plannedKm + b.plannedKm, actualKm: t.actualKm + b.actualKm, followed: t.followed + b.followed }),
      { plannedKm: 0, actualKm: 0, followed: 0 },
    )
    return byBlock
  }, [rows])

  const statusCounts = useMemo(() => {
    // Extra (synthetic) rows are not real plan rows — exclude from all counts
    const planRows = rows.filter((r) => !r.isExtra)
    return {
      followed:      planRows.filter((r) => r.status === 'followed' && !r.via_no).length,
      noFollow:      planRows.filter((r) => r.status === 'followed' && r.via_no).length,
      cancelled:     planRows.filter((r) => r.status === 'skipped').length,
      pending:       planRows.filter((r) => r.status === 'pending').length,
      pendingSimKm:  planRows.filter((r) => r.fj_km == null).length,
    }
  }, [rows])
  const totalDelta = summary.total.actualKm - summary.total.plannedKm

  const flightFilterOpts = useMemo(
    () => [
      { value: '', label: 'All flights' },
      ...flights
        .filter((f) => cityId == null || f.city_id === cityId)
        .map((f) => ({ value: f.id, label: f.flight_no, sub: f.flight_code })),
    ],
    [flights, cityId],
  )

  const vehicleFilterOpts = useMemo(
    () => [
      { value: '', label: 'All vehicles' },
      ...vehicles
        .filter((v) => cityId == null || v.city_id === cityId)
        .map((v) => ({ value: v.id, label: v.vehicle_no })),
    ],
    [vehicles, cityId],
  )

  const filteredRows = useMemo(() => {
    const visibleRows = rows.filter((r) => {
      if (blockFilter !== 'all' && r.block_type !== blockFilter) return false
      if (statusFilter !== 'all' && r.status !== statusFilter) return false
      if (flightFilter) {
        const fid = r.isExtra ? r.ride?.flight_id : r.matched_flight_id
        if (fid !== flightFilter) return false
      }
      if (vehicleFilter) {
        const vid = r.isExtra ? r.ride?.vehicle_id : r.matched_vehicle_id
        if (vid !== vehicleFilter) return false
      }
      return true
    })
    // Sort each adjacent Deadhead + Pickup / Dropoff + Return Leg pair as
    // one unit, anchored to the flight's primary Pickup/Dropoff start time.
    const visibleIds = new Set(visibleRows.map((row) => row.id))
    const handled = new Set()
    const units = []
    const pairFor = (row, blockType, seq) => rows.find((candidate) => candidate.block_type === blockType
      && candidate.seq === seq
      && candidate.city_id === row.city_id)
    const sameCityAdjacent = (candidate, row, blockType, seq) => candidate.block_type === blockType
      && candidate.seq === seq
      && candidate.city_id === row.city_id

    for (const row of visibleRows) {
      if (handled.has(row.id)) continue
      let orderedSet = [row]
      let primaryRow = row
      if (row.block_type === 'pickup') {
        const deadhead = pairFor(row, 'deadhead', row.seq - 1)
        if (deadhead) orderedSet = [deadhead, row]
      } else if (row.block_type === 'dropoff') {
        const returnLeg = pairFor(row, 'return_leg', row.seq + 1)
        if (returnLeg) orderedSet = [row, returnLeg]
      } else if (row.block_type === 'deadhead') {
        const pickup = rows.find((candidate) => sameCityAdjacent(candidate, row, 'pickup', row.seq + 1))
        if (pickup) { orderedSet = [row, pickup]; primaryRow = pickup }
      } else if (row.block_type === 'return_leg') {
        const dropoff = rows.find((candidate) => sameCityAdjacent(candidate, row, 'dropoff', row.seq - 1))
        if (dropoff) { orderedSet = [dropoff, row]; primaryRow = dropoff }
      }

      orderedSet.forEach((member) => { if (visibleIds.has(member.id)) handled.add(member.id) })
      const visibleSet = orderedSet.filter((member) => visibleIds.has(member.id))
      units.push({
        rows: visibleSet.length ? visibleSet : [row],
        time: String(primaryRow.start_time || orderedSet.find((member) => member.start_time)?.start_time || '99:99').slice(0, 5),
        flight: String(primaryRow.flight_no || orderedSet.find((member) => member.flight_no)?.flight_no || ''),
        seq: Number(orderedSet[0]?.seq ?? Number.MAX_SAFE_INTEGER),
      })
    }

    units.sort((a, b) => a.time.localeCompare(b.time)
      || a.flight.localeCompare(b.flight, undefined, { numeric: true, sensitivity: 'base' })
      || a.seq - b.seq)
    return units.flatMap((unit) => unit.rows)
  }, [rows, blockFilter, statusFilter, flightFilter, vehicleFilter])

  const hasActiveFilter = blockFilter !== 'all' || statusFilter !== 'all' || flightFilter || vehicleFilter

  const cancelableRows = useMemo(
    () => filteredRows.filter((r) => !r.isExtra && r.status === 'pending'),
    [filteredRows],
  )

  const toggleBulkCancel = (id) =>
    setBulkCancelSel((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })

  const doBulkCancel = async (reason) => {
    const selected = cancelableRows.filter((r) => bulkCancelSel.has(r.id))
    if (!selected.length) return
    const { error } = await supabase
      .from('ride_plan_rows')
      .update({ status: 'skipped', skip_reason: reason, reported_by_name: (profile?.full_name || '').trim() || profile?.email || null, reported_at: new Date().toISOString() })
      .in('id', selected.map((r) => r.id))
    if (error) { toast.error(error.message); return }
    toast.success(`${selected.length} row${selected.length > 1 ? 's' : ''} cancelled`)
    setBulkCancelSel(new Set())
    setBulkCancelOpen(false)
    fetchRows(true)
  }

  const allCancelableSelected = cancelableRows.length > 0 && cancelableRows.every((r) => bulkCancelSel.has(r.id))

  const columns = [
    canEdit ? {
      key: 'bulk_sel',
      header: (
        <input
          type="checkbox"
          title="Select all cancelable rows"
          checked={allCancelableSelected}
          disabled={cancelableRows.length === 0}
          onChange={() =>
            setBulkCancelSel(
              allCancelableSelected ? new Set() : new Set(cancelableRows.map((r) => r.id)),
            )
          }
        />
      ),
      render: (r) => {
        if (r.isExtra || r.status !== 'pending') return null
        return (
          <input
            type="checkbox"
            checked={bulkCancelSel.has(r.id)}
            onChange={() => toggleBulkCancel(r.id)}
          />
        )
      },
    } : null,
    { key: 'trip', header: 'Trip', render: (r) => {
      const mins = minutesUntil(r)
      const badge =
        mins !== null && mins <= 0   ? <span className="rp-deadline-badge rp-deadline-overdue">Overdue</span> :
        mins !== null && mins <= 30  ? <span className="rp-deadline-badge rp-deadline-now">In {mins}m</span> :
        mins !== null && mins <= 90  ? <span className="rp-deadline-badge rp-deadline-soon">In {mins}m</span> :
        null
      if (!r.isExtra) return <>{r.trip_id}{badge}</>
      const ref = r.displayRef ?? r.ride?.ref_no ?? '—'
      return r.isChild ? <span className="rp-child-ref">↳ {ref}</span> : ref
    } },
    { key: 'block', header: 'Block', render: (r) => blockLabel(r.block_type) },
    { key: 'flight', header: 'Flight', render: (r) => {
      const flightObj = r.matched_flight_id ? flights.find((f) => f.id === r.matched_flight_id) : null
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {r.flight_no || '—'}
          {canAddRide && addRowEnabled && flightObj && !r.isExtra && (
            <button
              type="button"
              className="icon-btn"
              style={{ padding: '1px 2px', color: 'var(--accent)', opacity: 0.6 }}
              title={`Add row for ${flightObj.flight_no}`}
              onClick={(e) => {
                e.stopPropagation()
                const lastSeq = Math.max(...rows.filter((x) => !x.isExtra && x.matched_flight_id === flightObj.id).map((x) => x.seq))
                setAddRowAfter({ seq: lastSeq, flightObj })
                setAddRowOpen(true)
              }}
            >
              <Plus size={12} />
            </button>
          )}
        </span>
      )
    } },
    {
      key: 'route',
      header: 'Route',
      render: (r) => (r.origin && r.destination ? `${r.origin} → ${r.destination}` : '—'),
    },
    {
      key: 'time',
      header: 'Time',
      render: (r) =>
        r.end_time
          ? `${fmtTime12(r.start_time) || '—'} - ${fmtTime12(r.end_time)}`
          : fmtTime12(r.start_time) || '—',
    },
    { key: 'crew', header: 'Crew', render: (r) => {
      // Names from extra child rides for this plan row (same flight + block),
      // used to hide the dispatch icon once that crew member's ride exists.
      const extraCrewSet = (!r.isExtra && r.matched_flight_id)
        ? new Set([
            // names from extra/synthetic child rides on the same flight
            ...filteredRows
              .filter((e) => e.isExtra && e.isChild && e.ride?.flight_id === r.matched_flight_id && e.block_type === r.block_type)
              .flatMap((e) => e.actualCrewNames ?? []),
            // names from other real plan rows on the same flight (any status)
            // — so the icon disappears once crew is added to another row via Add In or New Row
            ...filteredRows
              .filter((e) => !e.isExtra && e.id !== r.id && e.matched_flight_id === r.matched_flight_id && e.block_type === r.block_type)
              .flatMap((e) => (e.crew_matches ?? []).map((m) => m.name).filter(Boolean)),
          ])
        : null
      return (
        <CrewMatchCell
          row={r}
          crew={crew}
          onDispatchCrew={
            canEdit && addRideEnabled ? openCrewDispatchModal
            : canEdit && !addRideEnabled ? openQuickReportForCrew
            : null
          }
          extraCrewSet={extraCrewSet}
        />
      )
    } },
    {
      key: 'crewCount',
      header: 'Crew C',
      align: 'right',
      render: (r) => {
        if (r.isExtra) return '—'
        if (r.block_type === 'deadhead' || r.block_type === 'return_leg') return 0
        return r.crew_count ?? r.crew_matches?.length ?? '—'
      },
    },
    {
      key: 'actualCrew',
      header: 'Actual Crew',
      render: (r) =>
        r.status === 'followed' && r.actualCrewNames ? (
          r.actualCrewNames.length ? (
            <div className="crew-cell-stack">
              {r.actualCrewNames.map((n, i) => (
                <div key={i}>{n}</div>
              ))}
            </div>
          ) : (
            <span className="secondary">—</span>
          )
        ) : (
          '—'
        ),
    },
    {
      key: 'actualCrewCount',
      header: 'A Crew C',
      align: 'right',
      render: (r) => (r.status === 'followed' ? r.actualCrewCount ?? '—' : '—'),
    },
    {
      key: 'car',
      header: 'Vehicle',
      render: (r) => {
        if (r.isExtra) return <span className="rp-cell-wrap">{r.actualVehicleNo || '—'}</span>
        return (
          <div className="rp-cell-wrap">
            <div>
              {r.car || '—'}
              {r.is_adhoc_car && <span className="status-text off"> · ad-hoc</span>}
              {!r.is_adhoc_car && r.car && !r.matched_vehicle_id && <span className="status-text bad"> · not in fleet</span>}
            </div>
            {r.status === 'followed' && r.actualVehicleNo && r.actualVehicleNo !== r.car && (
              <div className="status-text bad">Actual: {r.actualVehicleNo}</div>
            )}
          </div>
        )
      },
    },
    { key: 'status', header: 'Status', render: (r) => <StatusCell row={r} /> },
    { key: 'km', header: 'Planned KM', align: 'right', render: (r) => {
      const km = r.planned_km != null ? Number(r.planned_km).toFixed(2) : '—'
      if (!r.via_no || !r.crew_matches?.length) return km
      // Build planned crew route for No Follow rows
      const rowCity = allowedCities.find((c) => c.id === r.city_id)
      const airport = rowCity
        ? { name: rowCity.airport_name, lat: rowCity.airport_lat, lng: rowCity.airport_lng }
        : {}
      const crewList = r.crew_matches
        .map((m) => crew.find((c) => c.id === m.crew_id))
        .filter(Boolean)
      const planUrl = gmapsRoute(buildRoutePoints(r.block_type, null, crewList, airport))
      if (!planUrl) return km
      return (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {km}
          <a href={planUrl} target="_blank" rel="noreferrer" className="icon-btn" title="Planned crew route" style={{ padding: 2 }}>
            <Navigation size={12} />
          </a>
        </span>
      )
    } },
    { key: 'fj_km', header: 'Sim vs Actual', align: 'right', render: (r) => {
      if (r.isExtra) return null
      const mapUrl = plannedCrewMapUrl(r)
      const isEditing = r.id in fjKmEdits
      const editVal = fjKmEdits[r.id] ?? ''
      const savedKm = r.fj_km != null ? Number(r.fj_km).toFixed(2) : null
      const isLoading = !!fjKmLoading[r.id]
      const openEdit = () => setFjKmEdits((prev) => ({ ...prev, [r.id]: savedKm ?? '' }))
      const isEditingLink = r.id in fjMapLinkEdits
      const linkEditVal = fjMapLinkEdits[r.id] ?? ''
      const savedLink = r.fj_map_link || null
      const openLinkEdit = () => setFjMapLinkEdits((prev) => ({ ...prev, [r.id]: savedLink ?? '' }))
      return (
        <span style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
          {/* Row 1: KM value/input + Navigation icon */}
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            {!isEditing && savedKm != null ? (
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
                <span style={{ fontSize: 12 }}>{savedKm}</span>
                <button type="button" onClick={openEdit} title="Edit" style={{ background: 'none', border: 'none', padding: 1, cursor: 'pointer', color: 'var(--muted)', lineHeight: 1 }}>
                  <Pencil size={11} />
                </button>
              </span>
            ) : (
              <input
                type="text"
                autoFocus={isEditing}
                value={editVal}
                placeholder=""
                onChange={(e) => setFjKmEdits((prev) => ({ ...prev, [r.id]: e.target.value }))}
                onBlur={(e) => saveFjKm(r.id, e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') setFjKmEdits((prev) => { const n={...prev}; delete n[r.id]; return n }) }}
                style={{ width: 54, fontSize: 12, padding: '2px 4px', textAlign: 'right', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg)', color: 'var(--heading)', outline: 'none' }}
              />
            )}
            {mapUrl && (
              <a href={mapUrl} target="_blank" rel="noreferrer" title="Open crew route on map" style={{ padding: 1, color: 'var(--muted)', lineHeight: 1, flexShrink: 0 }}>
                <Navigation size={12} />
              </a>
            )}
          </span>
          {/* Row 2: Map link — Globe icon or inline URL input */}
          {!isEditingLink && savedLink ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 1 }}>
              <a href={savedLink} target="_blank" rel="noreferrer" title={savedLink} style={{ padding: 1, color: 'var(--accent)', lineHeight: 1, flexShrink: 0 }}>
                <Globe size={12} />
              </a>
              <button type="button" onClick={openLinkEdit} title="Edit map link" style={{ background: 'none', border: 'none', padding: 1, cursor: 'pointer', color: 'var(--muted)', lineHeight: 1 }}>
                <Pencil size={10} />
              </button>
            </span>
          ) : !isEditingLink ? (
            <button type="button" onClick={openLinkEdit} title="Add map link" style={{ background: 'none', border: 'none', padding: 1, cursor: 'pointer', color: 'var(--muted)', lineHeight: 1, flexShrink: 0 }}>
              <Globe size={12} />
            </button>
          ) : (
            <input
              type="text"
              autoFocus
              value={linkEditVal}
              placeholder="https://..."
              onChange={(e) => setFjMapLinkEdits((prev) => ({ ...prev, [r.id]: e.target.value }))}
              onBlur={(e) => saveFjMapLink(r.id, e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') e.target.blur(); if (e.key === 'Escape') setFjMapLinkEdits((prev) => { const n={...prev}; delete n[r.id]; return n }) }}
              style={{ width: 130, fontSize: 11, padding: '2px 4px', border: '1px solid var(--border)', borderRadius: 4, background: 'var(--bg)', color: 'var(--heading)', outline: 'none' }}
            />
          )}
        </span>
      )
    } },
    {
      key: 'actual',
      header: 'Actual KM',
      align: 'right',
      render: (r) => {
        if (r.status !== 'followed') return '—'
        if (r.ride) { const km = billableKm(r.ride); return km != null ? Number(km).toFixed(2) : '—' }
        if (r.actual_km != null) return Number(r.actual_km).toFixed(2)
        return '—'
      },
    },
    {
      key: 'delta',
      header: 'Difference',
      align: 'right',
      render: (r) => {
        if (r.isExtra) return <span className="secondary">—</span>
        if (r.status !== 'followed') return '—'
        const d = rowActualKm(r) - (Number(r.planned_km) || 0)
        return <span className={`status-text ${d > 0 ? 'bad' : 'on'}`}>{d.toFixed(2)}</span>
      },
    },
    {
      key: 'actions',
      header: 'Action',
      render: (r) => {
        return (
          <div className="rp-row-actions">
            {/* On mode: normal Follow/No via Add Ride modal */}
            {canEdit && canAddRide && addRideEnabled && canFollow(r) && (
              <button
                type="button"
                className="btn btn-ghost btn-square btn-sm rp-follow-btn"
                onClick={() => openPlanRideModal(r.id, false)}
              >
                Follow
              </button>
            )}
            {canEdit && addRideEnabled && canFollow(r) && (
              <button
                type="button"
                className="btn btn-ghost btn-square btn-sm rp-no-btn"
                onClick={() => setNoReasonFor(r)}
              >
                No
              </button>
            )}
            {/* Off mode: Follow = direct mark; No = QuickReportModal */}
            {canEdit && !addRideEnabled && canFollow(r) && (
              <button
                type="button"
                className="btn btn-ghost btn-square btn-sm rp-follow-btn"
                onClick={() => doQuickFollow(r)}
              >
                Follow
              </button>
            )}
            {canEdit && !addRideEnabled && canFollow(r) && (
              <button
                type="button"
                className="btn btn-ghost btn-square btn-sm rp-no-btn"
                onClick={() => setQuickReport({ row: r, pairedRow: findPairedRow(r) })}
              >
                No
              </button>
            )}
            {canEdit && r.status === 'pending' && (
              <button
                type="button"
                className="icon-btn rp-cancel-btn"
                title="Cancel"
                onClick={() => setSkipFor(r)}
              >
                <XCircle size={15} />
              </button>
            )}
            {canEdit && !r.isExtra && r.status === 'followed' && r.ride?.id && r.ride?.status !== 'cancelled' && (
              <button
                type="button"
                className="icon-btn rp-cancel-btn"
                title="Cancel this ride"
                onClick={() => setCancelFor(r)}
              >
                <Ban size={15} />
              </button>
            )}
            {r.skip_reason && (
              <button
                type="button"
                className="icon-btn rp-reason-btn"
                title="View reason"
                onClick={() => setReasonFor(r)}
              >
                <MessageSquare size={15} />
              </button>
            )}
            {!addRideEnabled && !r.isExtra && r.status === 'followed' && (isSuperAdmin || isAdmin) && (
              <button
                type="button"
                className="icon-btn"
                title="Edit report"
                onClick={() => setQuickReport({ row: r, pairedRow: findPairedRow(r, { ignoreStatus: true }), editMode: true })}
              >
                <Pencil size={15} />
              </button>
            )}
            {!r.isExtra && isSuperAdmin && (
              (r.status === 'followed' && (!addRideEnabled || r.ride?.status === 'cancelled')) ||
              r.status === 'skipped'
            ) && (
              <button
                type="button"
                className="icon-btn"
                title="Reset"
                onClick={() => setResetConfirm(r)}
              >
                <RotateCcw size={15} />
              </button>
            )}
            {r.ride?.id && (
              <button
                type="button"
                className="icon-btn"
                title="View ride"
                onClick={() => openRideView(r.ride.id)}
              >
                <Eye size={15} />
              </button>
            )}
          </div>
        )
      },
    },
    {
      key: 'km_help',
      header: 'KM Help',
      render: (r) => {
        // Build route URL from a crew list + airport
        const crewGm = (crewList, rowCityId, blockType) => {
          if (!crewList.length) return null
          const rowCity = allowedCities.find((c) => c.id === rowCityId)
          const airport = rowCity
            ? { name: rowCity.airport_name, lat: rowCity.airport_lat, lng: rowCity.airport_lng }
            : {}
          return gmapsRoute(buildRoutePoints(blockType, null, crewList, airport))
        }
        const gmActual = (() => {
          if (r.status !== 'followed') return null
          const fromRide = gmapsRoute(r.ride?.waypoints)
          if (fromRide) return fromRide
          if (!r.actual_crew_names) return null
          const names = r.actual_crew_names.split(',').map((s) => s.trim()).filter(Boolean)
          const crewList = names.map((n) => crew.find((c) => c.name === n)).filter(Boolean)
          return crewGm(crewList, r.city_id, r.block_type)
        })()

        return (
          <div className="rp-row-actions">
            {!addRideEnabled && !r.isExtra && r.status === 'followed' && r.via_no && !r.ride && r.actual_km == null && (
              <button
                type="button"
                className="icon-btn"
                title="Auto-calculate KM"
                disabled={recalcBusy[r.id]}
                onClick={() => doRecalcKm(r)}
              >
                <RefreshCw size={15} />
              </button>
            )}
            {!addRideEnabled && !r.isExtra && r.status === 'followed' && r.via_no && !r.ride && (
              kmEditId === r.id ? (
                <>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    autoFocus
                    className="input"
                    style={{ width: 72, padding: '2px 6px', fontSize: 12, height: 26 }}
                    value={kmEditVal}
                    onChange={(e) => setKmEditVal(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') saveKmEdit(r.id)
                      if (e.key === 'Escape') setKmEditId(null)
                    }}
                  />
                  <button type="button" className="icon-btn" title="Save" onClick={() => saveKmEdit(r.id)}>
                    <Check size={14} />
                  </button>
                  <button type="button" className="icon-btn" title="Cancel" onClick={() => setKmEditId(null)}>
                    <XCircle size={14} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="icon-btn"
                  title="Enter actual KM"
                  onClick={() => { setKmEditVal(r.actual_km != null ? String(Number(r.actual_km).toFixed(2)) : ''); setKmEditId(r.id) }}
                >
                  <Hash size={15} />
                </button>
              )
            )}
            {gmActual && (
              <a href={gmActual} target="_blank" rel="noreferrer" className="icon-btn" title="Open route in Google Maps">
                <Navigation size={15} />
              </a>
            )}
          </div>
        )
      },
    },
  ].filter(Boolean)

  if (!canView) {
    return (
      <div className="page">
        <h1 className="page-title">Ride Plan</h1>
        <p className="page-subtitle">You don&rsquo;t have access to this page.</p>
      </div>
    )
  }

  return (
    <div className="page">
      <div ref={topBarRef} className="rp-frozen-top">
        <div className="page-header">
          <div>
            <h1 className="page-title">Ride Plan</h1>
            <p className="page-subtitle">
              {rows.length} rows · {cityName}
            </p>
          </div>
          <div className="page-actions">
            <button className="icon-btn" onClick={fetchRows} title="Refresh">
              <RefreshCw size={15} />
            </button>
            {canEdit && bulkCancelSel.size > 0 && (
              <button
                className="btn btn-danger btn-square btn-sm"
                onClick={() => setBulkCancelOpen(true)}
              >
                <Ban size={14} /> Cancel ({bulkCancelSel.size})
              </button>
            )}
            {!addRideEnabled && missingKmRows.length > 0 && (
              <button className="icon-btn" onClick={openKmBulk} title={`Recalculate missing KM (${missingKmRows.length})`}>
                <Globe size={15} />
              </button>
            )}
            <div className="rpt-viewswitch">
              <button className={viewMode === 'list' ? 'on' : ''} onClick={() => setViewMode('list')}>
                <LayoutList size={13} /> List
              </button>
              <button className={viewMode === 'timeline' ? 'on' : ''} onClick={() => setViewMode('timeline')}>
                <GanttChart size={13} /> Timeline
              </button>
            </div>
            <button
              className={`filter-toggle${reportOpen ? ' on' : ''}`}
              onClick={() => setReportOpen((v) => !v)}
            >
              <Sigma size={13} /> Report
            </button>
            {canAddRide && addRowEnabled && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => { setAddRowAfter(null); setAddRowOpen(true) }}>
                <Plus size={14} /> Add Row
              </button>
            )}
            {canAddRide && addRideEnabled && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => setRideModal({ initial: null, planRowId: null, pairedRowId: null, viaNo: false })}>
                <Plus size={14} /> Add Ride
              </button>
            )}
            {rows.some((r) => !r.isExtra && r.fj_km != null) && rows.some((r) => !r.isExtra && r.fj_km == null) && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={fillRepeatedCrewKm} title="Auto-fill Sim vs Actual KM for rows with matching crew">
                <Copy size={14} /> Fill KM
              </button>
            )}
            {rows.some((r) => !r.isExtra && r.fj_km != null) && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => setResetSimKmOpen(true)} title="Clear all Sim vs Actual KM for this date">
                <RotateCcw size={14} /> Reset Sim KM
              </button>
            )}
            {rows.some((r) => !r.isExtra && r.fj_km == null) && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => { setFillFromDateVal(''); setFillToDateVals(new Set()); setFillFromDateOpen(true) }} title="Fill Sim vs Actual KM from a previous date">
                <CalendarSearch size={14} /> Fill from Date
              </button>
            )}
            {rows.length > 0 && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => setExportRangeOpen(true)}>
                <Download size={14} /> Export Report
              </button>
            )}
            {canAdd && (
              <button className="btn btn-ghost btn-square btn-sm" onClick={() => setImportOpen(true)}>
                <Upload size={14} /> Upload plan
              </button>
            )}
            {canDelete && rows.length > 0 && (
              <button className="btn btn-square btn-sm btn-danger" onClick={() => setDeletePlanOpen(true)}>
                <Trash2 size={14} /> Delete plan
              </button>
            )}
          </div>
        </div>

        <StatCards
          items={[
            {
              key: 'total',
              label: 'Total',
              value: `${summary.total.plannedKm.toFixed(2)} km`,
              hint: `Actual: ${summary.total.actualKm.toFixed(2)} km${summary.total.followed ? ` (${summary.total.followed} followed)` : ''}`,
              active: true,
            },
            {
              key: 'difference',
              label: 'Difference',
              value: (
                <span style={{ color: totalDelta > 0 ? 'var(--danger)' : 'var(--success)' }}>
                  {totalDelta >= 0 ? '+' : ''}
                  {totalDelta.toFixed(2)} km
                </span>
              ),
              hint: totalDelta > 0 ? 'over plan' : totalDelta < 0 ? 'under plan' : 'on plan',
            },
            ...SUMMARY_BLOCKS.map((b) => ({
              key: b,
              label: blockLabel(b),
              value: `${summary[b].plannedKm.toFixed(2)} km`,
              hint: `Actual: ${summary[b].actualKm.toFixed(2)} km${summary[b].followed ? ` (${summary[b].followed} followed)` : ''}`,
            })),
            {
              key: 'followed-count',
              label: 'Followed',
              value: statusCounts.followed,
              hint: `${statusCounts.pending} pending`,
            },
            {
              key: 'no-count',
              label: 'No',
              value: statusCounts.noFollow,
              hint: `${statusCounts.pending} pending`,
            },
            {
              key: 'cancelled-count',
              label: 'Cancelled',
              value: statusCounts.cancelled,
              hint: `${statusCounts.pending} pending`,
            },
            {
              key: 'sim-km-pending',
              label: 'Sim KM Pending',
              value: statusCounts.pendingSimKm,
              hint: statusCounts.pendingSimKm > 0 ? 'rows without Sim vs Actual KM' : 'all rows filled',
            },
          ]}
        />

        <div className="rp-datebar">
          <button
            type="button"
            className="icon-btn"
            disabled={planDates.length > 0 && planDate <= planDates[0]}
            onClick={() => {
              const idx = planDates.indexOf(planDate)
              if (idx > 0) setPlanDate(planDates[idx - 1])
              else setPlanDate((d) => addDays(d, -1))
            }}
          >
            <ChevronLeft size={16} />
          </button>
          <input
            type="date"
            className="input"
            value={planDate}
            onChange={(e) => setPlanDate(e.target.value)}
          />

          <button
            type="button"
            className="icon-btn"
            disabled={planDates.length > 0 && planDate >= planDates[planDates.length - 1]}
            onClick={() => {
              const idx = planDates.indexOf(planDate)
              if (idx >= 0 && idx < planDates.length - 1) setPlanDate(planDates[idx + 1])
              else setPlanDate((d) => addDays(d, 1))
            }}
          >
            <ChevronRight size={16} />
          </button>
          {planDate !== pkToday() && (
            <button type="button" className="btn btn-ghost btn-square btn-sm" onClick={() => setPlanDate(pkToday())}>
              Today
            </button>
          )}
          <div className="rp-datebar-sep" />
          <select
            className="filter-select"
            value={blockFilter}
            onChange={(e) => setBlockFilter(e.target.value)}
          >
            <option value="all">All blocks</option>
            <option value="deadhead">Deadhead</option>
            <option value="pickup">Pickup</option>
            <option value="dropoff">Drop Off</option>
            <option value="return_leg">Return Leg</option>
          </select>
          <select
            className="filter-select"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
          >
            <option value="all">All statuses</option>
            <option value="pending">Pending</option>
            <option value="followed">Followed</option>
            <option value="skipped">Cancelled</option>
          </select>
          <div className="filter-searchselect">
            <SearchSelect
              value={flightFilter}
              onChange={setFlightFilter}
              options={flightFilterOpts}
              placeholder="All flights"
            />
          </div>
          <div className="filter-searchselect">
            <SearchSelect
              value={vehicleFilter}
              onChange={setVehicleFilter}
              options={vehicleFilterOpts}
              placeholder="All vehicles"
            />
          </div>
          {hasActiveFilter && (
            <button
              type="button"
              className="btn btn-ghost btn-square btn-sm"
              onClick={() => { setBlockFilter('all'); setStatusFilter('all'); setFlightFilter(''); setVehicleFilter('') }}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {reportOpen && (
        <div className="rp-report">
          <h3>Plan vs Actual · {fmtDate(planDate)}</h3>
          {report.length === 0 ? (
            <p className="secondary">No followed rows yet for this date.</p>
          ) : (
            <table className="data-table dense">
              <thead>
                <tr>
                  <th>Block</th>
                  <th>Followed</th>
                  <th>Planned KM</th>
                  <th>Actual KM</th>
                  <th>Δ</th>
                  <th>Crew mismatch</th>
                </tr>
              </thead>
              <tbody>
                {report.map((b) => (
                  <tr key={b.block}>
                    <td>{blockLabel(b.block)}</td>
                    <td>{b.followed}</td>
                    <td>{b.plannedKm.toFixed(2)}</td>
                    <td>{b.actualKm.toFixed(2)}</td>
                    <td className={b.actualKm - b.plannedKm > 0 ? 'status-text bad' : 'status-text on'}>
                      {(b.actualKm - b.plannedKm).toFixed(2)}
                    </td>
                    <td className={b.crewMismatch > 0 ? 'status-text bad' : 'status-text off'}>{b.crewMismatch}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {viewMode === 'timeline' ? (
        <div className="rp-timeline-wrap">
          <PlanTimeline rows={filteredRows} />
        </div>
      ) : (
        <div
          ref={tableWrapRef}
          className="rp-plan-table"
          style={tableMaxH ? { '--rp-table-max-h': `${tableMaxH}px` } : undefined}
        >
          <DataTable
            columns={columns}
            rows={filteredRows}
            rowKey={(r) => r.id}
            loading={loading}
            emptyLabel="No plan uploaded for this date"
            rowClassName={(r) => {
              if (r.status === 'followed') return 'rp-row-followed'
              if (r.status === 'skipped') return 'rp-row-cancelled'
              const mins = minutesUntil(r)
              if (mins !== null && mins <= 90 && mins > 0) return 'rp-row-urgent'
              if (mins !== null && mins <= 0) return 'rp-row-overdue'
              return ''
            }}
          />
        </div>
      )}

      {importOpen && (
        <ImportModal
          allowedCities={allowedCities}
          flights={flights}
          crew={crew}
          vehicles={vehicles}
          cityId={cityId}
          createdBy={profile?.id}
          onClose={() => setImportOpen(false)}
          onDone={(earliestDate) => {
            setImportOpen(false)
            fetchPlanDates()
            if (earliestDate && earliestDate !== planDate) setPlanDate(earliestDate)
            else fetchRows(true)
          }}
        />
      )}

      {crewConflict && (
        <Modal title="Crew conflict" onClose={() => setCrewConflict(null)} size="sm">
          <p style={{ marginBottom: 10 }}>Ye crew members is waqt already kisi aur ride pe hain:</p>
          <ul style={{ margin: '0 0 16px 18px', lineHeight: 1.7 }}>
            {crewConflict.names.map((n, i) => <li key={i}>{n}</li>)}
          </ul>
          <p style={{ marginBottom: 16, color: 'var(--muted)', fontSize: 13 }}>
            Phir bhi Follow karna chahte hain?
          </p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setCrewConflict(null)}>Cancel</button>
            <button
              className="btn btn-sm"
              style={{ background: 'var(--danger)', color: '#fff', borderColor: 'var(--danger)' }}
              onClick={() => { crewConflict.onProceed(); setCrewConflict(null) }}
            >
              Follow anyway
            </button>
          </div>
        </Modal>
      )}
      {viewLoading && (
        <Modal title="Loading ride…" onClose={() => setViewLoading(false)} size="sm">
          <p style={{ padding: '12px 0', color: 'var(--muted)' }}>Ride data load ho rahi hai…</p>
        </Modal>
      )}
      {viewRide && (
        <RideModal
          row={viewRide}
          startInEdit={false}
          canEdit={canEdit}
          flights={flights}
          crew={crew}
          vehicles={vehicles}
          drivers={drivers}
          allowedCities={allowedCities}
          createdBy={profile?.id}
          onClose={() => setViewRide(null)}
          onDone={() => {
            rideCache.current.delete(viewRide.id) // invalidate so edit changes reflect
            setViewRide(null)
            fetchRows(true)
          }}
        />
      )}
      {skipFor && <SkipModal row={skipFor} onClose={() => setSkipFor(null)} onSkip={doSkip} />}
      {cancelFor && <CancelPlanRideModal row={cancelFor} onClose={() => setCancelFor(null)} onConfirm={doCancelPlanRide} />}
      {bulkCancelOpen && (
        <BulkCancelModal
          count={bulkCancelSel.size}
          onClose={() => setBulkCancelOpen(false)}
          onConfirm={doBulkCancel}
        />
      )}
      {noReasonFor && (
        <NoReasonModal row={noReasonFor} onClose={() => setNoReasonFor(null)} onContinue={doNoReason} />
      )}
      {reasonFor && <ReasonPopup row={reasonFor} onClose={() => setReasonFor(null)} />}

      {crewMerge && (
        <CrewMergeModal
          crewObj={crewMerge.crewObj}
          planRow={crewMerge.planRow}
          sameFlightRows={crewMerge.sameFlightRows}
          onAddIn={() => { setCrewMerge(null); fetchRows(true) }}
          onNewRide={() => {
            const { planRow, crewObj } = crewMerge
            setCrewMerge(null)
            setQuickReport({
              row: planRow,
              pairedRow: findPairedRow(planRow, { ignoreStatus: true }),
              singleCrewId: crewObj?.id ?? null,
              isNew: true,
            })
          }}
          onClose={() => setCrewMerge(null)}
        />
      )}

      {quickReport && (
        <QuickReportModal
          row={quickReport.row}
          pairedRow={quickReport.pairedRow}
          crew={crew}
          vehicles={vehicles}
          cityId={cityId}
          city={allowedCities.find((c) => c.id === (quickReport.row.city_id ?? cityId)) ?? null}
          rows={rows}
          singleCrewId={quickReport.singleCrewId ?? null}
          editMode={quickReport.editMode ?? false}
          isNew={quickReport.isNew ?? false}
          followOnly={quickReport.followOnly ?? false}
          bufferKmAllowed={bufferKmEnabled}
          onDone={() => { setQuickReport(null); fetchRows(true) }}
          onClose={() => setQuickReport(null)}
        />
      )}

      {addRowOpen && (
        <AddRowModal
          flights={cityId != null ? flights.filter((f) => f.city_id === cityId) : flights}
          preselectedFlight={addRowAfter?.flightObj ?? null}
          onClose={() => { setAddRowOpen(false); setAddRowAfter(null) }}
          onContinue={(flightObj, skipReason) => {
            const fakeRow = {
              matched_flight_id: flightObj.id,
              flight_no: flightObj.flight_no,
              block_type: flightObj.block_type || 'pickup',
              city_id: flightObj.city_id,
              plan_date: planDate,
              is_adhoc_car: false,
              matched_vehicle_id: null,
              crew_matches: [],
              trip_id: '',
              start_time: null,
            }
            const initial = { ...buildPlanInitial(fakeRow, { flights, crew, viaNo: false }), notes: '' }
            setAddRowOpen(false)
            const afterSeq = addRowAfter?.seq ?? null
            setAddRowAfter(null)
            setRideModal({ initial, planRowId: null, pairedRowId: null, viaNo: false, isAddRow: true, addRowData: { flightObj, skipReason, afterSeq } })
          }}
        />
      )}

      {rideModal && (
        <RideModal
          flights={flights}
          crew={crew}
          vehicles={vehicles}
          drivers={drivers}
          allowedCities={allowedCities}
          defaultCityId={cityId}
          createdBy={profile?.id}
          initial={rideModal.initial}
          onClose={() => setRideModal(null)}
          onDone={onRideModalDone}
        />
      )}

      <ConfirmDelete
        open={deletePlanOpen}
        title={`Delete the plan for ${fmtDate(planDate)}`}
        message={`This permanently deletes ${rows.length} plan row(s) for ${fmtDate(planDate)}${cityName !== 'All cities' ? ` · ${cityName}` : ''}. Rides already dispatched from them are NOT affected.`}
        busy={deleting}
        onConfirm={doDeletePlan}
        onClose={() => setDeletePlanOpen(false)}
      />

      <ConfirmDialog
        open={resetSimKmOpen}
        title="Reset Sim vs Actual KM?"
        message={`This will clear all Sim vs Actual KM values for ${planDate}. This cannot be undone.`}
        confirmLabel="Reset"
        tone="danger"
        onConfirm={doResetSimKm}
        onClose={() => setResetSimKmOpen(false)}
      />

      <ConfirmDialog
        open={Boolean(resetConfirm)}
        title="Reset report?"
        message={`This will clear all reported fields (actual crew, vehicle, KM, reason) and set the row back to pending.${resetConfirm && findPairedRow(resetConfirm, { ignoreStatus: true }) ? ' The paired deadhead / return leg row will also be reset.' : ''}`}
        confirmLabel="Reset"
        tone="danger"
        onConfirm={doReset}
        onClose={() => setResetConfirm(null)}
      />

      {/* ── Bulk Recalculate KM modal ── */}
      {kmBulkOpen && (
        <Modal
          open
          title={`Recalculate Missing KM · ${missingKmRows.length} row${missingKmRows.length !== 1 ? 's' : ''}`}
          width="min(560px, 97vw)"
          onClose={() => !kmBulkRunning && setKmBulkOpen(false)}
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setKmBulkOpen(false)} disabled={kmBulkRunning}>
                Close
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={kmBulkRunning || kmBulkSel.size === 0}
                onClick={runKmBulk}
              >
                {kmBulkRunning ? 'Calculating…' : `Recalculate (${kmBulkSel.size})`}
              </button>
            </>
          }
        >
          <div style={{ marginBottom: 10, display: 'flex', gap: 12 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setKmBulkSel(new Set(missingKmRows.map((r) => r.id)))}
            >
              Select all
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setKmBulkSel(new Set())}
            >
              Deselect all
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {missingKmRows.map((r) => {
              const prog = kmBulkProg[r.id]
              return (
                <label
                  key={r.id}
                  style={{
                    display: 'flex', alignItems: 'center', gap: 10,
                    padding: '6px 8px', borderRadius: 6,
                    background: prog === 'done' ? 'var(--success-bg, #f0fdf4)' : prog === 'error' ? 'var(--danger-bg, #fef2f2)' : 'transparent',
                    cursor: kmBulkRunning ? 'default' : 'pointer',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={kmBulkSel.has(r.id)}
                    disabled={kmBulkRunning}
                    onChange={() => toggleBulkRow(r.id)}
                  />
                  <span style={{ flex: 1, fontSize: 13 }}>
                    <span style={{ fontWeight: 500 }}>{r.flight_no || '—'}</span>
                    <span className="secondary" style={{ marginLeft: 6 }}>
                      {r.block_type?.replace('_', ' ')} · {r.origin} → {r.destination}
                    </span>
                  </span>
                  {prog === 'calc' && <span className="secondary" style={{ fontSize: 11 }}>Calculating…</span>}
                  {prog === 'done' && <span style={{ fontSize: 11, color: 'var(--success, #16a34a)' }}>Done</span>}
                  {prog === 'error' && <span style={{ fontSize: 11, color: 'var(--danger)' }}>Failed</span>}
                </label>
              )
            })}
          </div>
        </Modal>
      )}

      {/* ── Export Report · Date Range modal ── */}
      {fillFromDateOpen && (
        <Modal open title="Fill Sim vs Actual KM" width="min(680px, 97vw)" onClose={() => !fillFromDateLoading && setFillFromDateOpen(false)}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', borderBottom: '1px solid var(--border)' }}>
            <div style={{ borderRight: '1px solid var(--border)', paddingBottom: 8 }}>
              <p style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em', margin: '14px 20px 4px' }}>Fill from (source)</p>
              <FillFromDateCalendar selected={fillFromDateVal} onSelect={setFillFromDateVal} />
            </div>
            <div style={{ paddingBottom: 8 }}>
              <p style={{ fontSize: 11, fontWeight: 600, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em', margin: '14px 20px 4px' }}>
                Apply to · {fillToDateVals.size > 0 ? `${fillToDateVals.size} selected` : 'click dates to select'}
              </p>
              <FillFromDateCalendar
                selected={null}
                multiSelected={fillToDateVals}
                onSelect={toggleFillToDate}
              />
            </div>
          </div>
          <div className="modal-footer">
            <button className="btn btn-ghost" onClick={() => setFillFromDateOpen(false)} disabled={fillFromDateLoading}>Cancel</button>
            <button className="btn" onClick={runFillFromDate} disabled={!fillFromDateVal || !fillToDateVals.size || fillFromDateLoading}>
              {fillFromDateLoading ? 'Filling…' : `Apply to ${fillToDateVals.size || 0} date${fillToDateVals.size !== 1 ? 's' : ''}`}
            </button>
          </div>
        </Modal>
      )}

      {exportRangeOpen && (
        <Modal
          open
          title="Export Report"
          width="min(560px, 97vw)"
          onClose={() => !exportRangeBusy && setExportRangeOpen(false)}
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => setExportRangeOpen(false)} disabled={exportRangeBusy}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={exportRangeBusy || !exportRange.from || !exportRange.to}
                onClick={doExportRange}
              >
                {exportRangeBusy ? 'Exporting…' : 'Export CSV'}
              </button>
            </>
          }
        >
          <div className="field">
            <label>Date range</label>
            <DateRangePicker value={exportRange} onChange={setExportRange} />
          </div>
          <p className="secondary" style={{ marginTop: 10, fontSize: 12 }}>
            Exports all plan rows for the selected range{cityName !== 'All cities' ? ` · ${cityName}` : ''}.
          </p>
        </Modal>
      )}
    </div>
  )
}

const NO_REASON_OPTIONS = [
  'CP/FO Not Sharing Car',
  'Crew Change',
  'Foreigner FO',
  'Route Change',
  '2 Pickup / 3',
  'Ride Time Mismatched',
  'Flight Change',
  'Combine with other',
  'Double Sector',
  'Single Pickup / Combine',
  'Flight Delay',
  'Flight Cancel',
  'Off Load',
  'Completed with Off load',
  'Extra Pickup',
]

function AddRowModal({ flights, preselectedFlight, onClose, onContinue }) {
  const [flightId, setFlightId] = useState(preselectedFlight?.id ?? '')
  const [reason, setReason] = useState('')

  const flightOptions = flights.map((f) => ({
    value: f.id,
    label: `${f.flight_no} · ${f.route || f.flight_code || ''}`,
  }))

  return (
    <Modal open onClose={onClose} title="Add Row" width={440}>
      <div className="modal-form">
        <div className="field">
          <label>Flight</label>
          {preselectedFlight ? (
            <input className="input" readOnly value={`${preselectedFlight.flight_no} · ${preselectedFlight.route || preselectedFlight.flight_code || ''}`} />
          ) : (
            <SearchSelect options={flightOptions} value={flightId} onChange={setFlightId} placeholder="Search flight..." />
          )}
        </div>
        <div className="field">
          <label>Reason <span style={{ color: 'var(--danger)' }}>*</span></label>
          <div className="rp-reason-checklist">
            {NO_REASON_OPTIONS.map((opt) => (
              <label key={opt} className="rp-reason-check">
                <input type="radio" name="add-row-reason" checked={reason === opt} onChange={() => setReason(opt)} />
                {opt}
              </label>
            ))}
          </div>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="btn btn-square"
            disabled={!flightId || !reason}
            onClick={() => {
              const flightObj = flights.find((f) => f.id === flightId)
              if (!flightObj) return
              onContinue(flightObj, reason)
            }}
          >
            Continue
          </button>
        </div>
      </div>
    </Modal>
  )
}

function NoReasonModal({ row, onClose, onContinue }) {
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)

  return (
    <Modal open onClose={onClose} title={`Trip ${row.trip_id} - Reason for No`} width={440}>
      <div className="modal-form">
        <div className="field">
          <label>
            Reason <span style={{ color: 'var(--danger)' }}>*</span>
          </label>
          <div className="rp-reason-checklist">
            {NO_REASON_OPTIONS.map((opt) => (
              <label key={opt} className="rp-reason-check">
                <input
                  type="radio"
                  name="no-reason"
                  checked={selected === opt}
                  onChange={() => setSelected(opt)}
                />
                {opt}
              </label>
            ))}
          </div>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-square"
            disabled={busy || !selected}
            onClick={async () => {
              setBusy(true)
              await onContinue(selected)
              setBusy(false)
            }}
          >
            {busy ? 'Working…' : 'Continue'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function ReasonPopup({ row, onClose }) {
  return (
    <Modal open onClose={onClose} title={`Trip ${row.trip_id} - Reason`} width={380}>
      <div className="modal-form">
        <p className="confirm-msg">{row.skip_reason}</p>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </Modal>
  )
}

function CancelPlanRideModal({ row, onClose, onConfirm }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = row.displayRef ?? row.ride?.ref_no ?? row.trip_id
  return (
    <Modal open onClose={onClose} title={`Cancel Ride · ${ref}`} width={440}>
      <div className="modal-form">
        <div className="field">
          <label>Reason <span className="required">*</span></label>
          <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="">— Select reason —</option>
            {NO_REASON_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </select>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-square btn-danger"
            disabled={busy || !reason}
            onClick={async () => {
              setBusy(true)
              await onConfirm(reason)
              setBusy(false)
            }}
          >
            {busy ? 'Cancelling…' : 'Cancel Ride'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function BulkCancelModal({ count, onClose, onConfirm }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <Modal open onClose={onClose} title={`Cancel ${count} Ride${count !== 1 ? 's' : ''}`} width={440}>
      <div className="modal-form">
        <div className="field">
          <label>Reason <span className="required">*</span></label>
          <select className="input" value={reason} onChange={(e) => setReason(e.target.value)}>
            <option value="">— Select reason —</option>
            {NO_REASON_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </select>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose} disabled={busy}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-square btn-danger"
            disabled={busy || !reason}
            onClick={async () => {
              setBusy(true)
              await onConfirm(reason)
              setBusy(false)
            }}
          >
            {busy ? 'Cancelling…' : `Cancel ${count} Ride${count !== 1 ? 's' : ''}`}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function SkipModal({ row, onClose, onSkip }) {
  const [selected, setSelected] = useState('')
  const [refNo, setRefNo] = useState('')
  const [busy, setBusy] = useState(false)
  const reason = selected
  return (
    <Modal open onClose={onClose} title={`Trip ${row.trip_id} - Cancel`} width={480}>
      <div className="modal-form">
        <div className="field">
          <label>Reason <span className="required">*</span></label>
          <div className="rp-reason-checklist">
            {NO_REASON_OPTIONS.map((opt) => (
              <label key={opt} className="rp-reason-check">
                <input
                  type="radio"
                  name="skip-reason"
                  checked={selected === opt}
                  onChange={() => setSelected(opt)}
                />
                {opt}
              </label>
            ))}
          </div>
        </div>
        <div className="field">
          <label htmlFor="skip-refno">Ride ID (optional)</label>
          <input
            id="skip-refno"
            className="input"
            inputMode="numeric"
            value={refNo}
            onChange={(e) => setRefNo(e.target.value.replace(/\D/g, ''))}
            placeholder="e.g. 1234 — if this trip was already dispatched separately"
          />
          <span className="field-hint">
            Link an already-created ride&rsquo;s ID — the row counts as followed and its Actual KM feeds the report.
          </span>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-square"
            disabled={busy || (!refNo && !selected)}
            onClick={async () => {
              setBusy(true)
              await onSkip(reason, refNo)
              setBusy(false)
            }}
          >
            {busy ? 'Working…' : refNo ? 'Link ride' : 'Confirm'}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function ImportModal({ allowedCities, flights, crew, vehicles, cityId, createdBy, onClose, onDone }) {
  const [parsed, setParsed] = useState(null) // { ok, skipped, warning }
  const [existing, setExisting] = useState(null) // { total, followed, dates } for dates this file also covers, or null
  const [replaceConfirmed, setReplaceConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  const downloadSample = () => downloadCsv('ride-plan-sample.csv', toCsv(SAMPLE_COLS, SAMPLE))

  const onFile = async (e) => {
    setErr('')
    setParsed(null)
    setExisting(null)
    setReplaceConfirmed(false)
    const file = e.target.files?.[0]
    if (!file) return
    const text = await file.text()
    const { headers, records } = parseCsvObjects(text)
    const hc = checkHeaders(headers, PLAN_REQUIRED_COLUMNS, PLAN_REQUIRED_COLUMNS)
    if (!hc.ok) return setErr(hc.error)
    const { ok, skipped } = buildPlanRows(records, { allowedCities, flights, crew, vehicles })
    setParsed({ ok, skipped, warning: hc.warning })

    // Re-uploading a file that covers dates already imported would otherwise
    // just ADD a second copy of every row (seq collides with the earlier
    // import's own 2.. numbering too, breaking the sheet-order display) -
    // check for that up front so the dispatcher can choose to replace.
    const dates = [...new Set(ok.map((r) => r.plan_date))]
    const cityIds = [...new Set(ok.map((r) => r.city_id))]
    if (dates.length && cityIds.length) {
      const { data: ex } = await supabase
        .from('ride_plan_rows')
        .select('plan_date, status')
        .in('plan_date', dates)
        .in('city_id', cityIds)
      if (ex?.length) {
        setExisting({
          total: ex.length,
          followed: ex.filter((r) => r.status === 'followed').length,
          dates,
          cityIds,
        })
      }
    }
  }

  const matchSummary = useMemo(() => {
    if (!parsed) return null
    let confirmed = 0
    let fuzzy = 0
    const unmatchedRows = []
    for (const r of parsed.ok) {
      for (const m of r.crew_matches) {
        if (m.tier === 'unmatched') unmatchedRows.push({ line: r.line, tripId: r.trip_id, raw: m.raw })
        else if (m.tier === 'fuzzy') fuzzy++
        else confirmed++
      }
    }
    return { confirmed, fuzzy, unmatched: unmatchedRows.length, unmatchedRows }
  }, [parsed])

  const runImport = async () => {
    if (!parsed?.ok.length) return
    if (existing && !replaceConfirmed) return
    setBusy(true)
    // the import batch's own city - the currently filtered city, else the most
    // common Base among the parsed rows (a plan can span more than one city)
    const counts = new Map()
    parsed.ok.forEach((r) => counts.set(r.city_id, (counts.get(r.city_id) || 0) + 1))
    const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
    const importCityId = cityId ?? dominant

    if (existing) {
      const { error: delErr } = await supabase
        .from('ride_plan_rows')
        .delete()
        .in('plan_date', existing.dates)
        .in('city_id', existing.cityIds)
      if (delErr) {
        setBusy(false)
        return setErr(delErr.message)
      }
    }

    const { data: imp, error: impErr } = await supabase
      .from('ride_plan_imports')
      .insert({ city_id: importCityId, file_name: null, row_count: parsed.ok.length, created_by: createdBy ?? null })
      .select('id')
      .single()
    if (impErr) {
      setBusy(false)
      return setErr(impErr.message)
    }
    const nextSeqByPlan = new Map()
    const rowsToInsert = parsed.ok.map(({ line: _line, ...r }) => {
      const key = `${r.plan_date}:${r.city_id}`
      const seq = (nextSeqByPlan.get(key) || 0) + 1
      nextSeqByPlan.set(key, seq)
      return { ...r, seq, import_id: imp.id }
    })
    const { error } = await supabase
      .from('ride_plan_rows')
      .insert(rowsToInsert)
    setBusy(false)
    if (error) return setErr(error.message)
    toast.success(`${parsed.ok.length} plan rows imported`)
    const earliestDate = parsed.ok.map((r) => r.plan_date).sort()[0]
    onDone(earliestDate)
  }

  return (
    <Modal open onClose={onClose} title="Upload Ride Plan" width={520}>
      <div className="modal-form">
        {err && <div className="modal-error">{err}</div>}

        <p className="confirm-msg">
          Upload the plan as a CSV (Save As → CSV from Excel) with columns{' '}
          <b>Date, Base, Car, Ad-hoc Car, Block Type, Trip ID, Flight No, Origin, Destination, Start
          Time, End Time, Distance (km), Crew Count, Crew</b>. Crew cells are matched to the Crew page
          by Employee No first, then by name.
        </p>

        <button type="button" className="btn btn-ghost btn-square btn-sm" onClick={downloadSample}>
          <Download size={13} /> Download sample
        </button>

        <div className="field">
          <label htmlFor="plan-file">CSV file</label>
          <input id="plan-file" type="file" accept=".csv,text/csv" className="input" onChange={onFile} />
        </div>

        {parsed && (
          <div className="import-summary">
            {parsed.warning && <div className="field-error">{parsed.warning}</div>}
            <b>{parsed.ok.length}</b> rows ready
            {matchSummary && (
              <>
                {' · crew: '}
                <b>{matchSummary.confirmed}</b> matched
                {matchSummary.fuzzy > 0 && (
                  <>
                    {', '}
                    <span className="status-text off">{matchSummary.fuzzy} fuzzy</span>
                  </>
                )}
                {matchSummary.unmatched > 0 && (
                  <>
                    {', '}
                    <span className="status-text bad">{matchSummary.unmatched} unmatched</span>
                    <ul className="import-skip-list">
                      {matchSummary.unmatchedRows.slice(0, 10).map((u, i) => (
                        <li key={i}>
                          Row {u.line} (Trip {u.tripId}): {u.raw}
                        </li>
                      ))}
                      {matchSummary.unmatchedRows.length > 10 && (
                        <li>…and {matchSummary.unmatchedRows.length - 10} more</li>
                      )}
                    </ul>
                  </>
                )}
              </>
            )}
            {parsed.skipped.length > 0 && (
              <>
                {' · '}
                <b>{parsed.skipped.length}</b> skipped
                <ul className="import-skip-list">
                  {parsed.skipped.slice(0, 10).map((s) => (
                    <li key={s.line}>
                      Row {s.line}: {s.reason}
                    </li>
                  ))}
                  {parsed.skipped.length > 10 && <li>…and {parsed.skipped.length - 10} more</li>}
                </ul>
              </>
            )}
          </div>
        )}

        {existing && (
          <div className="import-summary">
            <div className="modal-error">
              <b>{existing.total}</b> row(s) already exist for {existing.dates.length} date(s) this file
              covers{existing.followed ? ` — ${existing.followed} already Followed/No` : ''}. Importing will{' '}
              <b>replace</b> them (delete, then re-import), or Cancel and pick a different date range.
            </div>
            <label className="check-line" style={{ marginTop: 6 }}>
              <input
                type="checkbox"
                checked={replaceConfirmed}
                onChange={(e) => setReplaceConfirmed(e.target.checked)}
              />
              Yes, delete the {existing.total} existing row(s) and replace them
            </label>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="btn btn-ghost btn-square" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-square"
            disabled={busy || !parsed?.ok.length || (existing && !replaceConfirmed)}
            onClick={runImport}
          >
            {busy ? 'Importing…' : `Import ${parsed?.ok.length || 0}`}
          </button>
        </div>
      </div>
    </Modal>
  )
}
const CAL_WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']
function calMonthCells(year, month) {
  const first = new Date(Date.UTC(year, month, 1))
  const startDay = (first.getUTCDay() + 6) % 7
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  const cells = []
  for (let i = 0; i < startDay; i++) cells.push(null)
  for (let d = 1; d <= daysInMonth; d++) cells.push(d)
  while (cells.length % 7 !== 0) cells.push(null)
  return cells
}
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']

function FillFromDateCalendar({ selected, onSelect, multiSelected }) {
  const today = pkToday()
  const initYear = selected ? Number(selected.slice(0, 4)) : Number(today.slice(0, 4))
  const initMonth = selected ? Number(selected.slice(5, 7)) - 1 : Number(today.slice(5, 7)) - 1
  const [year, setYear] = useState(initYear)
  const [month, setMonth] = useState(initMonth)
  const [pickingMonth, setPickingMonth] = useState(false)

  const cells = calMonthCells(year, month)
  const isoCell = (d) => `${year}-${String(month + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`

  return (
    <div style={{ padding: '16px 20px 8px', userSelect: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10 }}>
        <button type="button"
          onClick={() => pickingMonth ? setYear(y => y - 1) : (month === 0 ? (setMonth(11), setYear(y => y - 1)) : setMonth(m => m - 1))}
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', padding: '2px 6px', borderRadius: 4 }}>
          <ChevronLeft size={15} />
        </button>
        <button type="button" onClick={() => setPickingMonth(v => !v)}
          style={{ flex: 1, background: 'none', border: 'none', cursor: 'pointer', fontFamily: "'Space Grotesk',sans-serif", fontSize: 14, fontWeight: 600, color: 'var(--heading)', textAlign: 'center', padding: '2px 0' }}>
          {pickingMonth ? year : `${MONTHS[month]} ${year}`}
        </button>
        <button type="button"
          onClick={() => pickingMonth ? setYear(y => y + 1) : (month === 11 ? (setMonth(0), setYear(y => y + 1)) : setMonth(m => m + 1))}
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', padding: '2px 6px', borderRadius: 4 }}>
          <ChevronRight size={15} />
        </button>
      </div>

      {pickingMonth ? (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 4, marginBottom: 4 }}>
          {MONTHS.map((m, i) => (
            <button key={m} type="button"
              onClick={() => { setMonth(i); setPickingMonth(false) }}
              style={{ padding: '7px 4px', borderRadius: 6, border: 'none', cursor: 'pointer', fontSize: 12, fontWeight: 500,
                background: i === month ? 'var(--accent)' : 'var(--surface)',
                color: i === month ? '#fff' : 'var(--body)' }}>
              {m}
            </button>
          ))}
        </div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 2, marginBottom: 4 }}>
          {CAL_WEEKDAYS.map((d) => (
            <div key={d} style={{ textAlign: 'center', fontSize: 11, color: 'var(--muted)', padding: '2px 0', fontWeight: 500 }}>{d}</div>
          ))}
          {cells.map((d, i) => {
            if (!d) return <div key={i} />
            const iso = isoCell(d)
            const isSel = multiSelected ? multiSelected.has(iso) : iso === selected
            const isTod = iso === today
            return (
              <button key={i} type="button" onClick={() => onSelect(iso)}
                style={{ padding: '6px 0', borderRadius: 6, cursor: 'pointer', fontSize: 12, fontWeight: isSel ? 700 : 400,
                  border: isTod && !isSel ? '1px solid var(--accent)' : '1px solid transparent',
                  background: isSel ? 'var(--accent)' : 'transparent',
                  color: isSel ? '#fff' : 'var(--heading)' }}>
                {d}
              </button>
            )
          })}
        </div>
      )}

      {!multiSelected && selected && (
        <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0', textAlign: 'center' }}>
          Selected: {fmtDate(selected)}
        </p>
      )}
    </div>
  )
}

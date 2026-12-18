import { useEffect, useRef, useState } from 'react'
import { GripVertical, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { supabase } from '../lib/supabase'
import { useAuth } from '../context/useAuth'
import ConfirmDialog from '../components/ConfirmDialog'
import Modal from '../components/Modal'
import SearchSelect from '../components/SearchSelect'
import RouteMap from '../components/RouteMap'
import {
  blockExtraKm,
  buildRoutePoints,
  DEFAULT_DEADHEAD_BUFFER_MIN,
  DEFAULT_RETURN_LEG_BUFFER_MIN,
  routeComplete,
} from '../lib/rideRoute'
import { routeInfo } from '../lib/ors'
import { parseTime } from '../lib/time'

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
  'Off Load',
  'Completed with Off load',
  'Extra Pickup',
]

function addTimeMinutes(value, minutes) {
  const parsed = parseTime(value)
  if (!parsed || !Number.isFinite(minutes)) return null
  const [hours, mins] = parsed.split(':').map(Number)
  const total = ((hours * 60 + mins + minutes) % 1440 + 1440) % 1440
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}:00`
}

function initCrew({ row, crew, singleCrewId, editMode }) {
  if (editMode && row.actual_crew_names) {
    // Re-populate from saved names — match against crew list by name
    return row.actual_crew_names
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean)
      .map((name) => crew.find((c) => c.name === name) ?? { id: `name_${name}`, name })
      .filter(Boolean)
  }
  const matches = (row.crew_matches ?? []).filter((m) => m.crew_id)
  if (singleCrewId) {
    const m = matches.find((m) => m.crew_id === singleCrewId)
    if (m) {
      const found = crew.find((c) => c.id === m.crew_id)
      return found ? [found] : [{ id: m.crew_id, name: m.name }]
    }
    return []
  }
  return matches
    .map((m) => crew.find((c) => c.id === m.crew_id) ?? { id: m.crew_id, name: m.name })
    .filter(Boolean)
}

function initVehicleState({ row, vehicles, editMode }) {
  if (!editMode || !row.actual_vehicle_no) return { mode: 'same', type: 'fleet', fleetId: '', adhoc: '' }
  const saved = row.actual_vehicle_no || row.actualVehicleNo
  if (saved === (row.car || null)) return { mode: 'same', type: 'fleet', fleetId: '', adhoc: '' }
  const fleet = vehicles.find((v) => v.vehicle_no === saved)
  if (fleet) return { mode: 'different', type: 'fleet', fleetId: fleet.id, adhoc: '' }
  return { mode: 'different', type: 'adhoc', fleetId: '', adhoc: saved }
}

export default function QuickReportModal({
  row, pairedRow, crew, vehicles, cityId, city, rows,
  singleCrewId = null, editMode = false, isNew = false,
  followOnly = false,
  bufferKmAllowed = true,
  onDone, onClose,
}) {
  const { profile } = useAuth()
  const noFollowMode = !followOnly && (isNew || !editMode || Boolean(row.via_no))
  const requiresNoDetails = !followOnly && (isNew || !editMode || Boolean(row.via_no))

  const [actualCrew, setActualCrew] = useState(() =>
    initCrew({ row, crew, singleCrewId, editMode }),
  )

  const initV = initVehicleState({ row, vehicles, editMode })
  const [vehicleMode, setVehicleMode] = useState(editMode ? initV.mode : '')
  const [vehicleType, setVehicleType] = useState(initV.type)
  const [fleetVehicleId, setFleetVehicleId] = useState(initV.fleetId)
  const [adhocNo, setAdhocNo] = useState(initV.adhoc)

  const [alsoCreatePaired, setAlsoCreatePaired] = useState(() => Boolean(pairedRow && !isNew))
  const [bufferEnabled, setBufferEnabled] = useState(false)
  const [bufferConfirmOpen, setBufferConfirmOpen] = useState(false)
  const [reasons, setReasons] = useState(() =>
    editMode && row.report_reason
      ? row.report_reason.split(', ').filter(Boolean)[0] || ''
      : '',
  )
  const [remarks, setRemarks] = useState(editMode ? (row.report_remarks || '') : '')
  const [routeData, setRouteData] = useState(null)
  const [routeLoading, setRouteLoading] = useState(false)
  const [manualKm, setManualKm] = useState(editMode && row.actual_km != null ? String(Number(row.actual_km).toFixed(2)) : '')
  const [busy, setBusy] = useState(false)
  const routeAlive = useRef(true)
  const dragIdx = useRef(null)
  const [dragging, setDragging] = useState(null)
  const [dragOver, setDragOver] = useState(null)

  // Auto-assign Ad-Hoc number (only for new adhoc, not edit)
  useEffect(() => {
    if (vehicleMode !== 'different' || vehicleType !== 'adhoc' || adhocNo) return
    let alive = true
    supabase
      .from('rides')
      .select('adhoc_vehicle_no')
      .eq('city_id', row.city_id ?? cityId)
      .eq('ride_date', row.plan_date)
      .eq('is_adhoc_vehicle', true)
      .then(({ data }) => {
        if (!alive) return
        const nums = (data ?? [])
          .map((r) => Number(String(r.adhoc_vehicle_no ?? '').match(/(\d+)\s*$/)?.[1]))
          .filter(Number.isFinite)
        const next = nums.length ? Math.max(...nums) + 1 : 1
        setAdhocNo(`Ad-Hoc ${String(next).padStart(2, '0')}`)
      })
    return () => { alive = false }
  }, [vehicleMode, vehicleType, adhocNo, cityId, row.plan_date])

  // Recompute route whenever actualCrew changes
  useEffect(() => {
    const airport = city
      ? { name: city.airport_name, lat: city.airport_lat, lng: city.airport_lng }
      : {}
    const pts = buildRoutePoints(row.block_type, null, actualCrew, airport)
    if (!routeComplete(pts)) { setRouteData(null); return }

    let alive = true
    setRouteLoading(true)
    routeInfo(pts.map((p) => [p.lng, p.lat])).then((info) => {
      if (!alive) return
      setRouteData(info ?? null)
      setRouteLoading(false)
    }).catch(() => { if (alive) setRouteLoading(false) })
    return () => { alive = false }
  }, [actualCrew, row.block_type, city])

  const setVehicleModeSafe = (m) => {
    setVehicleMode(m)
    if (m === 'same') { setFleetVehicleId(''); setAdhocNo('') }
  }
  const setVehicleTypeSafe = (t) => {
    setVehicleType(t)
    if (t === 'fleet') setAdhocNo('')
    if (t === 'adhoc') setFleetVehicleId('')
  }

  const removeCrew = (id) => setActualCrew((c) => c.filter((x) => x.id !== id))
  const addCrewById = (id) => {
    const c = crew.find((x) => x.id === id)
    if (c && !actualCrew.find((x) => x.id === id)) setActualCrew((a) => [...a, c])
  }

  const crewOptions = crew
    .filter((c) => c.is_active && !actualCrew.find((x) => x.id === c.id))
    .map((c) => ({ value: c.id, label: `(${c.ref_no}) ${c.name}` }))

  const effectiveCityId = row.city_id ?? cityId
  const vehicleOptions = vehicles
    .filter((v) => !effectiveCityId || v.city_id === effectiveCityId)
    .map((v) => ({ value: v.id, label: v.vehicle_no }))

  const resolvedVehicleNo = () => {
    if (vehicleMode === 'same') return row.car || null
    if (vehicleType === 'fleet') return vehicles.find((v) => v.id === fleetVehicleId)?.vehicle_no || null
    return adhocNo || null
  }

  const airport = city
    ? { name: city.airport_name, lat: city.airport_lat, lng: city.airport_lng }
    : {}
  const routePts = buildRoutePoints(row.block_type, null, actualCrew, airport)

  const createMissingPairedRow = async (base) => {
    if (!alsoCreatePaired || pairedRow || !['pickup', 'dropoff'].includes(row.block_type)) return null

    const isPickup = row.block_type === 'pickup'
    const pairType = isPickup ? 'deadhead' : 'return_leg'
    const pairCrew = actualCrew.length
      ? [isPickup ? actualCrew[0] : actualCrew[actualCrew.length - 1]]
      : []
    const pairPoints = buildRoutePoints(pairType, isPickup ? 'airport' : null, pairCrew, airport)
    const pairInfo = routeComplete(pairPoints)
      ? await routeInfo(pairPoints.map((point) => [point.lng, point.lat])).catch(() => null)
      : null
    const durationMin = pairInfo?.durationMin == null ? null : Number(pairInfo.durationMin)
    const bufferValue = isPickup ? city?.deadhead_buffer_min : city?.return_leg_buffer_min
    const bufferMin = bufferValue == null
      ? (isPickup ? DEFAULT_DEADHEAD_BUFFER_MIN : DEFAULT_RETURN_LEG_BUFFER_MIN)
      : Number(bufferValue)
    const stop = pairCrew[0]
    const airportName = city?.airport_name || 'Airport'
    const endBaseTime = isPickup ? row.start_time : row.end_time
    const pairStart = isPickup
      ? Number.isFinite(durationMin) ? addTimeMinutes(endBaseTime, -bufferMin - durationMin) : null
      : addTimeMinutes(endBaseTime, bufferMin)
    const pairEnd = isPickup
      ? addTimeMinutes(endBaseTime, -bufferMin)
      : Number.isFinite(durationMin) ? addTimeMinutes(pairStart, durationMin) : null
    const matchedCrew = (row.crew_matches ?? []).find((match) => match.crew_id === stop?.id)
    const crewMatch = stop ? (matchedCrew ?? { crew_id: stop.id, name: stop.name }) : null
    const pairSeq = isPickup ? row.seq : row.seq + 1
    const cityForInsert = row.city_id ?? cityId

    const { data: rowsToShift, error: shiftQueryError } = await supabase
      .from('ride_plan_rows')
      .select('id, seq')
      .eq('plan_date', row.plan_date)
      .eq('city_id', cityForInsert)
      .gt('seq', isPickup ? row.seq - 1 : row.seq)
    if (shiftQueryError) throw new Error(shiftQueryError.message)

    const insertPayload = {
      import_id: row.import_id,
      plan_date: row.plan_date,
      city_id: cityForInsert,
      trip_id: `${row.trip_id || row.flight_no || row.id}${isPickup ? '-D' : '-R'}`,
      block_type: pairType,
      car: row.car,
      is_adhoc_car: row.is_adhoc_car ?? false,
      flight_no: row.flight_no,
      origin: isPickup ? airportName : stop?.stop_name || stop?.name || null,
      destination: isPickup ? stop?.stop_name || stop?.name || null : airportName,
      start_time: pairStart,
      end_time: pairEnd,
      planned_km: pairInfo?.distanceKm == null ? null : Number(pairInfo.distanceKm),
      crew_count: 0,
      crew_raw: stop?.name || null,
      crew_matches: crewMatch ? [crewMatch] : [],
      matched_flight_id: row.matched_flight_id,
      matched_vehicle_id: row.matched_vehicle_id,
      status: 'pending',
      via_no: base.via_no ?? false,
      skip_reason: base.skip_reason ?? null,
      actual_crew_names: stop?.name || null,
      actual_vehicle_no: base.actual_vehicle_no ?? null,
      actual_km: pairInfo?.distanceKm ?? null,
      report_reason: base.report_reason ?? null,
      report_remarks: base.report_remarks ?? null,
      reported_by_name: base.reported_by_name ?? null,
      reported_at: base.reported_at ?? null,
      seq: pairSeq,
    }

    const { data: inserted, error: insertError } = await supabase
      .from('ride_plan_rows')
      .insert(insertPayload)
      .select('id')
      .single()
    if (insertError) throw new Error(insertError.message)

    const idsToShift = (rowsToShift ?? [])
      .sort((a, b) => b.seq - a.seq)
    const shifted = await Promise.all(idsToShift.map((existing) =>
      supabase.from('ride_plan_rows').update({ seq: existing.seq + 1 }).eq('id', existing.id),
    ))
    const shiftError = shifted.find((result) => result.error)?.error
    if (shiftError) {
      await supabase.from('ride_plan_rows').delete().eq('id', inserted.id)
      throw new Error(shiftError.message)
    }

    return { id: inserted.id, actualKm: pairInfo?.distanceKm ?? null, crewName: stop?.name || null }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (requiresNoDetails && !reasons) {
      toast.error('Select a reason')
      return
    }
    if (requiresNoDetails && !remarks.trim()) {
      toast.error('Enter remarks')
      return
    }
    const vehicleNo = resolvedVehicleNo()
    if (!vehicleNo) {
      toast.error(vehicleMode === 'different' && vehicleType === 'fleet'
        ? 'Select the actual vehicle'
        : 'Select an actual vehicle')
      return
    }
    setBusy(true)

    const crewNames = actualCrew.map((c) => c.name).join(', ') || null
    const reporter = (profile?.full_name || '').trim() || profile?.email || ''
    if (followOnly) {
      let insertedPair
      try {
        insertedPair = await createMissingPairedRow({ status: 'followed', via_no: false, actual_vehicle_no: vehicleNo, report_remarks: remarks.trim() || null, reported_by_name: reporter || null, reported_at: new Date().toISOString() })
      } catch (error) {
        setBusy(false)
        toast.error(`Could not create paired leg: ${error.message}`)
        return
      }
      const updates = [
        supabase.from('ride_plan_rows').update({ status: 'followed', via_no: false, actual_vehicle_no: vehicleNo, actual_km: row.planned_km ?? null, report_remarks: remarks.trim() || null, reported_by_name: reporter || null, reported_at: new Date().toISOString() }).eq('id', row.id),
        ...(pairedRow && alsoCreatePaired ? [supabase.from('ride_plan_rows').update({ status: 'followed', via_no: false, actual_vehicle_no: vehicleNo, actual_km: pairedRow.planned_km ?? null, report_remarks: remarks.trim() || null, reported_by_name: reporter || null, reported_at: new Date().toISOString() }).eq('id', pairedRow.id)] : []),
      ]
      const results = await Promise.all(updates)
      const error = results.find((result) => result.error)?.error
      if (!error && insertedPair) {
        const { error: pairedUpdateError } = await supabase.from('ride_plan_rows').update({
          status: 'followed', via_no: false, actual_vehicle_no: vehicleNo,
          actual_crew_names: insertedPair.crewName, actual_km: insertedPair.actualKm,
          report_remarks: remarks.trim() || null,
          reported_by_name: reporter || null, reported_at: new Date().toISOString(),
        }).eq('id', insertedPair.id)
        if (pairedUpdateError) { setBusy(false); toast.error(`Main row followed, but paired leg failed: ${pairedUpdateError.message}`); return }
      }
      setBusy(false)
      if (error) { toast.error(error.message || 'Could not mark as followed'); return }
      toast.success(pairedRow && alsoCreatePaired ? 'Followed (+ paired leg)' : 'Followed')
      onDone()
      return
    }
    const now = new Date().toISOString()
    const extraKm = bufferEnabled ? blockExtraKm(row.block_type, city) : 0
    const kmVal = routeData?.distanceKm != null
      ? parseFloat((routeData.distanceKm + extraKm).toFixed(2))
      : manualKm !== '' ? parseFloat((Number(manualKm) + extraKm).toFixed(2)) : null

    const base = {
      status: 'followed',
      via_no: editMode ? Boolean(row.via_no) : true,
      actual_crew_names: crewNames,
      actual_vehicle_no: vehicleNo,
      actual_km: kmVal,
      report_reason: reasons || null,
      report_remarks: remarks.trim() || null,
      reported_by_name: reporter || null,
      reported_at: now,
    }

    // ── isNew: INSERT new row(s) right below the original pickup/deadhead group ──
    if (isNew) {
      const crewMatches = actualCrew.map((c) => ({ crew_id: c.id, name: c.name }))
      const withPaired = Boolean(pairedRow && alsoCreatePaired)
      const insertCount = withPaired ? 2 : 1

      // Anchor = last seq in the original group we insert after:
      // pickup: insert after the pickup itself (deadhead at row.seq-1, pickup at row.seq)
      // dropoff + paired return_leg: insert after the return_leg (pairedRow.seq)
      // dropoff without paired: insert after the dropoff (row.seq)
      const anchorSeq = (row.block_type === 'dropoff' && withPaired && pairedRow)
        ? pairedRow.seq
        : row.seq

      // Shift all rows after anchor to make room
      const effectiveCityId2 = row.city_id ?? cityId
      const { data: shiftRows, error: shiftFetchErr } = await supabase
        .from('ride_plan_rows')
        .select('id, seq')
        .eq('plan_date', row.plan_date)
        .eq('city_id', effectiveCityId2)
        .gt('seq', anchorSeq)
      if (shiftFetchErr) { toast.error('Seq shift failed: ' + shiftFetchErr.message); setBusy(false); return }
      if (shiftRows?.length) {
        const results = await Promise.all(
          shiftRows.map((sr) =>
            supabase.from('ride_plan_rows').update({ seq: sr.seq + insertCount }).eq('id', sr.id),
          ),
        )
        const shiftErr = results.find((r) => r.error)?.error
        if (shiftErr) { toast.error('Seq shift failed: ' + shiftErr.message); setBusy(false); return }
      }

      const newMain = {
        import_id: row.import_id,
        plan_date: row.plan_date,
        city_id: row.city_id,
        trip_id: row.trip_id,
        block_type: row.block_type,
        flight_no: row.flight_no,
        matched_flight_id: row.matched_flight_id,
        origin: row.origin,
        destination: row.destination,
        start_time: row.start_time,
        end_time: row.end_time,
        planned_km: null,
        crew_raw: crewNames,
        crew_matches: crewMatches,
        crew_count: actualCrew.length,
        car: vehicleNo,
        matched_vehicle_id: null,
        is_adhoc_car: vehicleType === 'adhoc',
        ...base,
      }

      const toInsert = []
      if (withPaired) {
        const newPaired = {
          import_id: pairedRow.import_id,
          plan_date: pairedRow.plan_date,
          city_id: pairedRow.city_id,
          trip_id: pairedRow.trip_id,
          block_type: pairedRow.block_type,
          flight_no: pairedRow.flight_no,
          matched_flight_id: pairedRow.matched_flight_id,
          origin: pairedRow.origin,
          destination: pairedRow.destination,
          start_time: pairedRow.start_time,
          end_time: pairedRow.end_time,
          planned_km: null,
          crew_raw: crewNames,
          crew_matches: crewMatches,
          crew_count: actualCrew.length,
          car: vehicleNo,
          matched_vehicle_id: null,
          is_adhoc_car: vehicleType === 'adhoc',
          ...base,
        }
        if (row.block_type === 'pickup') {
          // deadhead first (anchorSeq+1), pickup after (anchorSeq+2)
          toInsert.push({ ...newPaired, seq: anchorSeq + 1 })
          toInsert.push({ ...newMain, seq: anchorSeq + 2 })
        } else {
          // dropoff first (anchorSeq+1), return_leg after (anchorSeq+2)
          toInsert.push({ ...newMain, seq: anchorSeq + 1 })
          toInsert.push({ ...newPaired, seq: anchorSeq + 2 })
        }
      } else {
        toInsert.push({ ...newMain, seq: anchorSeq + 1 })
      }

      const { error } = await supabase.from('ride_plan_rows').insert(toInsert)
      if (error) { toast.error('Insert failed: ' + error.message); setBusy(false); return }
      toast.success('Ride dispatched')
      setBusy(false)
      onDone()
      return
    }

    // ── editMode: UPDATE existing row ──
    let insertedPair
    try {
      insertedPair = await createMissingPairedRow(base)
    } catch (error) {
      setBusy(false)
      toast.error(`Could not create paired leg: ${error.message}`)
      return
    }
    const { error: e1 } = await supabase
      .from('ride_plan_rows')
      .update(base)
      .eq('id', row.id)

    if (e1) { toast.error('Save failed: ' + e1.message); setBusy(false); return }

    // Update paired row silently with same data
    if (pairedRow && (editMode || alsoCreatePaired)) {
      const { error: pairedError } = await supabase.from('ride_plan_rows').update({ ...base }).eq('id', pairedRow.id)
      if (pairedError) { toast.error('Main row saved, but paired leg failed: ' + pairedError.message); setBusy(false); return }
    }
    if (insertedPair) {
      const { error: pairedError } = await supabase.from('ride_plan_rows').update({
        ...base, actual_crew_names: insertedPair.crewName, actual_km: insertedPair.actualKm,
      }).eq('id', insertedPair.id)
      if (pairedError) { toast.error('Main row saved, but paired leg failed: ' + pairedError.message); setBusy(false); return }
    }

    toast.success(editMode ? 'Report updated' : 'Report saved')

    setBusy(false)
    onDone()
  }

  const blockLabel = row.block_type?.replace('_', ' ') || '—'
  const modalTitle = followOnly
    ? `Follow · ${blockLabel} · ${row.flight_no || '—'}`
    : isNew
    ? `Dispatch · ${blockLabel} · ${row.flight_no || '—'}`
    : editMode
    ? `Edit Report · ${blockLabel} · ${row.flight_no || '—'}`
    : `Report · ${blockLabel} · ${row.flight_no || '—'}`

  return (
    <>
    <Modal
      open
      width={followOnly ? 'min(560px, 97vw)' : 'min(860px, 97vw)'}
      title={modalTitle}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" form="qrm-form" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving…' : followOnly ? 'Follow' : editMode ? 'Update Report' : 'Save Report'}
          </button>
        </>
      }
    >
      <form id="qrm-form" onSubmit={handleSubmit} className={`qrm-layout${followOnly ? ' qrm-follow-only' : ''}`}>

        {/* ── Left column: all fields ── */}
        <div className="qrm-fields">

          {/* subtitle: date · route · KM badge */}
          <p className="qrm-subtitle" hidden={followOnly}>
            {row.plan_date} &nbsp;·&nbsp; {row.origin} → {row.destination}
          </p>

          {/* KM + buffer row */}
          <div className="qrm-km-row" hidden={followOnly}>
            {routeLoading
              ? <span className="secondary" style={{ fontSize: 11 }}>Calculating…</span>
              : routeData?.distanceKm != null
                ? (() => {
                    const extra = bufferEnabled ? blockExtraKm(row.block_type, city) : 0
                    const total = routeData.distanceKm + extra
                    return (
                      <span className="qrm-km-badge">
                        {extra > 0
                          ? `${routeData.distanceKm.toFixed(2)} + ${extra.toFixed(2)} = ${total.toFixed(2)} km`
                          : `${total.toFixed(2)} km`}
                      </span>
                    )
                  })()
                : (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      className="input"
                      style={{ width: 100, padding: '3px 8px', fontSize: 13 }}
                      placeholder="KM"
                      value={manualKm}
                      onChange={(e) => setManualKm(e.target.value)}
                    />
                    <span className="secondary" style={{ fontSize: 11 }}>km (enter manually)</span>
                  </div>
                )
            }
            {['pickup', 'dropoff'].includes(row.block_type) && (
              <label className="qrm-radio">
                <input
                  type="checkbox"
                  checked={bufferEnabled}
                  disabled={noFollowMode || !bufferKmAllowed}
                  onChange={(e) => {
                    if (e.target.checked) setBufferConfirmOpen(true)
                    else setBufferEnabled(false)
                  }}
                />
                Buffer KM
              </label>
            )}
          </div>

          {/* ── Crew ── */}
          <div className="field" hidden={followOnly}>
            <label>Crew</label>
            {actualCrew.length > 0 && (
              <ol className="ride-crew-list">
                {actualCrew.map((c, i) => (
                  <li
                    key={c.id}
                    draggable
                    className={[dragging === i ? 'dragging' : '', dragOver === i ? 'drag-over' : ''].filter(Boolean).join(' ')}
                    onDragStart={() => { dragIdx.current = i; setDragging(i) }}
                    onDragOver={(e) => {
                      e.preventDefault()
                      if (i !== dragIdx.current) setDragOver(i)
                    }}
                    onDragLeave={() => setDragOver(null)}
                    onDrop={() => {
                      const from = dragIdx.current
                      setDragOver(null)
                      if (from == null || from === i) return
                      setActualCrew((prev) => {
                        const next = [...prev]
                        const [moved] = next.splice(from, 1)
                        next.splice(i, 0, moved)
                        return next
                      })
                      dragIdx.current = null
                    }}
                    onDragEnd={() => { dragIdx.current = null; setDragging(null); setDragOver(null) }}
                  >
                    <span className="ride-crew-drag"><GripVertical size={13} /></span>
                    <span className="ride-crew-seq">{i + 1}</span>
                    <span className="ride-crew-name">
                      {c.ref_no ? `(${c.ref_no}) ` : ''}{c.name}
                      {c.stop_name ? ` · ${c.stop_name}` : ''}
                    </span>
                    <button type="button" className="ride-crew-x" onClick={() => removeCrew(c.id)}>
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ol>
            )}
            <SearchSelect
              value=""
              onChange={addCrewById}
              options={crewOptions}
              placeholder="Add crew…"
            />
          </div>

          {/* ── Keep the companion Deadhead / Return Leg action optional ── */}
          {(pairedRow || (!isNew && ['pickup', 'dropoff'].includes(row.block_type))) && (
            <div className="field">
              {editMode && pairedRow
                ? <span className="field-hint">{row.block_type === 'pickup' ? 'Deadhead' : 'Return Leg'} will also update automatically.</span>
                : (
                  <label className="qrm-radio" style={{ fontWeight: 500 }}>
                    <input
                      type="checkbox"
                      checked={alsoCreatePaired}
                      onChange={(e) => setAlsoCreatePaired(e.target.checked)}
                    />
                    {isNew
                      ? row.block_type === 'pickup' ? 'Also create Deadhead' : 'Also create Return Leg'
                      : followOnly
                        ? `${pairedRow ? 'Also follow' : 'Create & follow'} ${row.block_type === 'pickup' ? 'Deadhead' : 'Return Leg'}`
                        : editMode
                          ? `Create & update ${row.block_type === 'pickup' ? 'Deadhead' : 'Return Leg'}`
                          : `${pairedRow ? 'Also mark' : 'Create & mark'} ${row.block_type === 'pickup' ? 'Deadhead' : 'Return Leg'} as No`}
                  </label>
                )}
            </div>
          )}

          {/* ── Actual Vehicle ── */}
          <div className="field">
            <label>
              {followOnly ? 'Vehicle' : 'Actual vehicle'} <span style={{ color: 'var(--danger)' }}>*</span>
            </label>
            <div className="qrm-radio-row">
              <label className="qrm-radio">
                <input
                  type="radio"
                  name="vmode"
                  checked={vehicleMode === 'same'}
                  onChange={() => setVehicleModeSafe('same')}
                />
                Yes — same{row.car ? ` (${row.car})` : ''}
              </label>
              <label className="qrm-radio">
                <input
                  type="radio"
                  name="vmode"
                  checked={vehicleMode === 'different'}
                  onChange={() => setVehicleModeSafe('different')}
                />
                No — different
              </label>
            </div>

            {vehicleMode === 'different' && (
              <div className="qrm-vehicle-sub">
                <div className="qrm-radio-row">
                  <label className="qrm-radio">
                    <input
                      type="radio"
                      name="vtype"
                      checked={vehicleType === 'fleet'}
                      onChange={() => setVehicleTypeSafe('fleet')}
                    />
                    Fleet vehicle
                  </label>
                  <label className="qrm-radio">
                    <input
                      type="radio"
                      name="vtype"
                      checked={vehicleType === 'adhoc'}
                      onChange={() => setVehicleTypeSafe('adhoc')}
                    />
                    Ad-Hoc
                  </label>
                </div>
                {vehicleType === 'fleet' && (
                  <SearchSelect
                    value={fleetVehicleId}
                    onChange={setFleetVehicleId}
                    options={[{ value: '', label: 'Select vehicle…' }, ...vehicleOptions]}
                    placeholder="Search vehicle…"
                  />
                )}
                {vehicleType === 'adhoc' && adhocNo && (
                  <span className="qrm-adhoc-tag">{adhocNo}</span>
                )}
                {vehicleType === 'adhoc' && !adhocNo && (
                  <span className="secondary" style={{ fontSize: 12 }}>Assigning…</span>
                )}
              </div>
            )}
          </div>

          {/* ── Reason ── */}
          <div className="field" hidden={followOnly}>
            <label>
              Reason {requiresNoDetails && <span style={{ color: 'var(--danger)' }}>*</span>}
            </label>
            <select className="input" value={reasons} onChange={(e) => setReasons(e.target.value)}>
              <option value="">— Select reason —</option>
              {NO_REASON_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          </div>

          {/* ── Remarks ── */}
          <div className="field">
            <label>
              Remarks {requiresNoDetails
                ? <span style={{ color: 'var(--danger)' }}>*</span>
                : <span className="field-hint">(optional)</span>}
            </label>
            <textarea
              className="textarea"
              rows={3}
              placeholder="Additional notes…"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
            />
          </div>
        </div>

        {/* ── Right column: route map ── */}
        <div className="qrm-map" hidden={followOnly}>
          <RouteMap
            points={routePts}
            line={routeData?.line ?? null}
            totalKm={routeData?.distanceKm ?? null}
            height="100%"
          />
        </div>

      </form>
    </Modal>
    <ConfirmDialog
      open={bufferConfirmOpen}
      title="Add Buffer KM?"
      message={`Confirm to add ${blockExtraKm(row.block_type, city)} km Buffer KM to this ${row.block_type === 'pickup' ? 'Pickup' : 'Drop Off'} ride.`}
      confirmLabel="Add Buffer KM"
      onConfirm={() => { setBufferEnabled(true); setBufferConfirmOpen(false) }}
      onClose={() => setBufferConfirmOpen(false)}
    />
    </>
  )
}

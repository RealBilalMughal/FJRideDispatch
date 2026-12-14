// Smart Dispatch Planner – timing calculations, crew grouping, vehicle reuse,
// and CSV export in Ride Plan format.

import { distanceMeters } from './geo'
import { travelMatrix } from './ors'

// ── Time helpers ──────────────────────────────────────────────────────────────

// "HH:MM" or "H:MM" → minutes since midnight, or null
export function parseTimeMin(s) {
  if (!s) return null
  const m = String(s).match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  return parseInt(m[1]) * 60 + parseInt(m[2])
}

// Minutes since midnight → "HH:MM" (handles overflow/underflow)
export function fmtTimeMin(mins) {
  if (mins == null) return ''
  const m = ((Math.round(mins) % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

export function addMin(timeStr, delta) {
  const base = parseTimeMin(timeStr)
  return base == null ? null : fmtTimeMin(base + delta)
}
export function subMin(timeStr, delta) {
  return addMin(timeStr, -delta)
}

// ── Travel estimation (haversine × road factor ÷ city speed) ─────────────────

const ROAD_FACTOR = 1.4   // straight-line to road distance multiplier
const CITY_KMH = 45        // average city speed

export function travelMin(lat1, lng1, lat2, lng2) {
  if (!Number.isFinite(lat1) || !Number.isFinite(lng1) ||
      !Number.isFinite(lat2) || !Number.isFinite(lng2)) return 20
  const dist = distanceMeters(lat1, lng1, lat2, lng2)
  const roadKm = (dist / 1000) * ROAD_FACTOR
  return Math.max(5, Math.round((roadKm / CITY_KMH) * 60))
}

export function distKm(lat1, lng1, lat2, lng2) {
  if (!Number.isFinite(lat1) || !Number.isFinite(lat2)) return 0
  const dist = distanceMeters(lat1, lng1, lat2, lng2)
  return Math.round((dist / 1000) * ROAD_FACTOR * 10) / 10
}

// ── Pakistan airport IATA codes ───────────────────────────────────────────────

const PAK_AIRPORTS = new Set([
  'LHE','KHI','ISB','LYP','UET','PEW','MUX','SKT','GWD','RYK',
  'BHV','DDU','SWN','WNS','QML','SBQ','REQ','PSI','MFG','CHB',
])

// Determine block type from FROM/TO airport codes.
// cityData optional: checks city's own airport code first (most specific),
// then falls back to the Pakistan airport set.
export function detectBlock(from, to, cityData) {
  const f = from?.trim().toUpperCase()
  const t = to?.trim().toUpperCase()
  if (!f && !t) return 'pickup'

  // Check city's own airport first
  if (cityData?.airport_name) {
    const cityCode = cityData.airport_name.trim().slice(0, 3).toUpperCase()
    if (f === cityCode) return 'pickup'
    if (t === cityCode) return 'dropoff'
  }

  // Fallback: Pakistan airport set
  if (f && PAK_AIRPORTS.has(f)) return 'pickup'
  if (t && PAK_AIRPORTS.has(t)) return 'dropoff'

  return 'pickup'
}

// ── Crew helpers ──────────────────────────────────────────────────────────────

// Normalize DB crew row: expose stop_lat/stop_lng as lat/lng so calc functions
// can use a single coord accessor regardless of DB column naming.
function normCoords(r) {
  if (!r) return r
  return { ...r, lat: r.stop_lat ?? null, lng: r.stop_lng ?? null }
}

// Match duty-sheet crew entries against the DB crew roster
// Returns crewEntry with matched { id, lat, lng, stop_name, name } or unmatched coords null
export function matchCrewRoster(entries, roster) {
  return entries.map((e) => {
    // Try phone first (most reliable)
    const byPhone = e.phone
      ? roster.find((r) => r.contact === e.phone || r.contact?.replace(/\s/g,'') === e.phone?.replace(/\s/g,''))
      : null
    if (byPhone) return { ...e, matched: normCoords(byPhone) }

    // Name match (lowercase, normalised)
    const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
    const target = norm(e.name)
    const exact = roster.find((r) => norm(r.name) === target)
    if (exact) return { ...e, matched: normCoords(exact) }

    // Fuzzy: every word in one name appears in the other
    const tWords = target.split(' ')
    const fuzzy = roster.find((r) => {
      const rWords = norm(r.name).split(' ')
      return tWords.every((w) => rWords.includes(w)) || rWords.every((w) => tWords.includes(w))
    })
    if (fuzzy) return { ...e, matched: normCoords(fuzzy) }

    return { ...e, matched: null }
  })
}

// Sort crew for a PICKUP: farthest from airport first (pick them up on the way in)
// Sort crew for a DROP OFF: closest to airport first (they get dropped last → RL easy)
export function sortCrew(crew, airportLat, airportLng, block) {
  const withDist = crew.map((c) => ({
    ...c,
    dist: (c.matched?.lat && c.matched?.lng)
      ? distanceMeters(c.matched.lat, c.matched.lng, airportLat, airportLng)
      : -1,
  }))
  if (block === 'pickup') {
    return withDist.sort((a, b) => {
      if (a.dist < 0 && b.dist < 0) return 0
      if (a.dist < 0) return 1
      if (b.dist < 0) return -1
      return b.dist - a.dist  // farthest first
    })
  }
  // dropoff: closest first → last dropped is farthest (RL then goes back to airport)
  return withDist.sort((a, b) => {
    if (a.dist < 0 && b.dist < 0) return 0
    if (a.dist < 0) return 1
    if (b.dist < 0) return -1
    return a.dist - b.dist  // closest first
  })
}

// Estimate total route travel time (minutes) for a crew group.
// pickup:  crew[0] → crew[1] → … → airport
// dropoff: airport → crew[0] → crew[1] → … → crew[n]
// Includes crewWaitBuf at every intermediate crew stop.
// matCtx: { dur(i,j)→min, dist(i,j)→km } where 0=airport, 1..n=crew (optional)
function groupRouteMin(crewGroup, airport, block, crewWaitBuf, matCtx = null) {
  if (matCtx && crewGroup.every((c) => c._matIdx != null)) {
    const pts = block === 'pickup'
      ? [...crewGroup.map((c) => c._matIdx), 0]
      : [0, ...crewGroup.map((c) => c._matIdx)]
    let mins = 0
    for (let i = 0; i < pts.length - 1; i++) mins += matCtx.dur(pts[i], pts[i + 1])
    if (crewGroup.length > 1) mins += (crewGroup.length - 1) * crewWaitBuf
    return mins
  }

  const pts = crewGroup.map((c) => c.matched ?? null)
  const aptPt = airport?.lat ? airport : null

  const ordered = block === 'pickup'
    ? [...pts, aptPt]
    : [aptPt, ...pts]

  let mins = 0
  for (let i = 0; i < ordered.length - 1; i++) {
    const p = ordered[i], q = ordered[i + 1]
    if (p?.lat && q?.lat) {
      mins += travelMin(p.lat, p.lng, q.lat, q.lng)
    } else {
      mins += 20
    }
  }
  if (crewGroup.length > 1) mins += (crewGroup.length - 1) * crewWaitBuf
  return mins
}

// Compare every stop order for this small vehicle group and keep the quickest.
function bestRouteOrder(crewGroup, airport, block, crewWaitBuf, matCtx) {
  let best = null
  const visit = (remaining, ordered) => {
    if (!remaining.length) {
      const minutes = groupRouteMin(ordered, airport, block, crewWaitBuf, matCtx)
      if (!best || minutes < best.minutes) best = { crew: ordered, minutes }
      return
    }
    remaining.forEach((crew, index) => {
      visit(
        [...remaining.slice(0, index), ...remaining.slice(index + 1)],
        [...ordered, crew],
      )
    })
  }
  visit(crewGroup, [])
  return best
}

// Designations that always travel alone — never grouped with others.
// CP (Captain) and FO (First Officer) are cockpit crew; each gets their own car.
const SOLO_DESIGS = new Set(['CP', 'FO'])

function isSolo(c) {
  return SOLO_DESIGS.has((c.designation ?? '').toUpperCase())
}

// Split a distance-sorted crew array into spatial proximity groups.
//
// A crew stop may join when the quickest order keeps the complete route within
// maxTravelMin. With the default three seats, at most six orders are compared.
//
// CP / FO always get their own individual group regardless of proximity.
// Falls back to simple chunking when airport coords are unavailable.
export function groupCrew(
  sortedCrew,
  maxPerCar        = 3,
  airportLat       = null,
  airportLng       = null,
  maxGroupRadiusKm = 15,
  block            = 'pickup',
  crewWaitBuf      = 5,
  maxTravelMin     = 70,
  matCtx           = null,
) {
  if (sortedCrew.length === 0) return []

  const airport = (airportLat && airportLng) ? { lat: airportLat, lng: airportLng } : null

  const unassigned = [...sortedCrew]
  const groups = []

  while (unassigned.length > 0) {
    const anchor = unassigned.shift()
    const group  = [anchor]

    // CP / FO → solo car, skip grouping loop entirely
    if (!isSolo(anchor)) {
      const aLat = anchor.matched?.lat
      const aLng = anchor.matched?.lng

      if (aLat && aLng) {
        const remaining = []
        for (const c of unassigned) {
          // CP / FO never ride with others — keep in queue to form their own solo group
          if (isSolo(c)) { remaining.push(c); continue }

          if (group.length >= maxPerCar) { remaining.push(c); continue }
          const cLat = c.matched?.lat, cLng = c.matched?.lng
          if (!cLat || !cLng) { remaining.push(c); continue }

          let insertion
          if (airport) {
            insertion = bestRouteOrder([...group, c], airport, block, crewWaitBuf, matCtx)
            if (insertion.minutes > maxTravelMin) {
              remaining.push(c)
              continue
            }
            group.splice(0, group.length, ...insertion.crew)
          } else {
            const distKmVal = distanceMeters(aLat, aLng, cLat, cLng) / 1000
            if (distKmVal > maxGroupRadiusKm) { remaining.push(c); continue }
            group.push(c)
          }
        }
        unassigned.splice(0, unassigned.length, ...remaining)
      }
    }

    groups.push(group)
  }

  return groups
}

// ── Route timing ──────────────────────────────────────────────────────────────

const DEFAULT_BUFFERS = {
  checkin: 90,
  checkout: 30,
  return_leg: 10,
  deadhead: 15,
  crew_wait: 5,
  club_ride_max_travel: 70,
}

export function getBuffers(city) {
  return {
    checkin:    city?.checkin_buffer_min    ?? DEFAULT_BUFFERS.checkin,
    checkout:   city?.checkout_buffer_min   ?? DEFAULT_BUFFERS.checkout,
    return_leg: city?.return_leg_buffer_min ?? DEFAULT_BUFFERS.return_leg,
    deadhead:   city?.deadhead_buffer_min   ?? DEFAULT_BUFFERS.deadhead,
    crew_wait:  city?.crew_wait_buffer_min  ?? DEFAULT_BUFFERS.crew_wait,
    club_ride_max_travel: city?.club_ride_max_travel_min ?? DEFAULT_BUFFERS.club_ride_max_travel,
  }
}

// Calculate travel time + crew-wait for a multi-stop route
// points: [{lat,lng}] in visiting order
// Returns { durationMin, distanceKm }
function routeStats(points, crewWaitBuf, crewCount) {
  let durationMin = 0
  let distanceKm = 0
  for (let i = 0; i < points.length - 1; i++) {
    const p = points[i], q = points[i + 1]
    if (p?.lat && q?.lat) {
      durationMin += travelMin(p.lat, p.lng, q.lat, q.lng)
      distanceKm  += distKm(p.lat, p.lng, q.lat, q.lng)
    } else {
      durationMin += 20  // unknown coords: assume 20 min
      distanceKm  += 10
    }
  }
  // Add crew wait at intermediate stops
  const stops = crewCount - 1
  if (stops > 0) durationMin += stops * crewWaitBuf
  return { durationMin: Math.round(durationMin), distanceKm: Math.round(distanceKm * 10) / 10 }
}

// ── PICKUP ride calculation ───────────────────────────────────────────────────
// crew: sorted (farthest first), each has .matched?.{lat,lng} and optional ._matIdx
// matCtx: optional { dur(i,j)→min, dist(i,j)→km } where 0=airport, k+1=sortedCrew[k]
export function calcPickup(crew, airport, etdLoc, buffers, matCtx = null) {
  const crewAtAirport = subMin(etdLoc, buffers.checkin)
  if (!crewAtAirport) return null

  let durationMin, distanceKm
  if (matCtx && crew.every((c) => c._matIdx != null)) {
    // ORS matrix: crew[0] → crew[1] → … → airport(0)
    const pts = [...crew.map((c) => c._matIdx), 0]
    durationMin = 0; distanceKm = 0
    for (let i = 0; i < pts.length - 1; i++) {
      durationMin += matCtx.dur(pts[i], pts[i + 1])
      distanceKm  += matCtx.dist(pts[i], pts[i + 1])
    }
    if (crew.length > 1) durationMin += (crew.length - 1) * buffers.crew_wait
    durationMin = Math.round(durationMin)
    distanceKm  = Math.round(distanceKm * 10) / 10
  } else {
    const stops = [...crew.map((c) => c.matched ?? { lat: null, lng: null }), airport]
    ;({ durationMin, distanceKm } = routeStats(stops, buffers.crew_wait, crew.length))
  }

  const startTime = subMin(crewAtAirport, durationMin)
  const endTime   = etdLoc
  return { startTime, endTime, durationMin, distanceKm, crewAtAirport }
}

// ── DEADHEAD calculation (Airport → first crew of PICKUP) ────────────────────
export function calcDeadhead(pickupStart, deadheadBuffer, airport, firstCrew, matCtx = null) {
  if (!pickupStart) return null
  const dhEnd = subMin(pickupStart, deadheadBuffer)
  let dur, dist
  if (matCtx && firstCrew?._matIdx != null) {
    dur  = matCtx.dur(0, firstCrew._matIdx)
    dist = matCtx.dist(0, firstCrew._matIdx)
  } else {
    dur  = travelMin(airport.lat, airport.lng, firstCrew?.lat, firstCrew?.lng)
    dist = distKm(airport.lat, airport.lng, firstCrew?.lat, firstCrew?.lng)
  }
  return { startTime: subMin(dhEnd, dur), endTime: dhEnd, durationMin: Math.round(dur), distanceKm: Math.round(dist * 10) / 10 }
}

// ── DROP OFF ride calculation ─────────────────────────────────────────────────
// crew: sorted (closest-to-airport first = will be dropped off last)
export function calcDropoff(crew, airport, etaLoc, buffers, matCtx = null) {
  const airportPickup = addMin(etaLoc, buffers.checkout)
  if (!airportPickup) return null

  let durationMin, distanceKm
  if (matCtx && crew.every((c) => c._matIdx != null)) {
    // ORS matrix: airport(0) → crew[0] → crew[1] → …
    const pts = [0, ...crew.map((c) => c._matIdx)]
    durationMin = 0; distanceKm = 0
    for (let i = 0; i < pts.length - 1; i++) {
      durationMin += matCtx.dur(pts[i], pts[i + 1])
      distanceKm  += matCtx.dist(pts[i], pts[i + 1])
    }
    if (crew.length > 1) durationMin += (crew.length - 1) * buffers.crew_wait
    durationMin = Math.round(durationMin)
    distanceKm  = Math.round(distanceKm * 10) / 10
  } else {
    const stops = [airport, ...crew.map((c) => c.matched ?? { lat: null, lng: null })]
    ;({ durationMin, distanceKm } = routeStats(stops, buffers.crew_wait, crew.length))
  }

  const startTime = airportPickup
  const endTime   = addMin(airportPickup, durationMin)
  return { startTime, endTime, durationMin, distanceKm, airportPickup }
}

// ── RETURN LEG calculation (last crew → Airport) ─────────────────────────────
export function calcReturnLeg(dropoffEnd, returnLegBuffer, lastCrew, airport, matCtx = null) {
  if (!dropoffEnd) return null
  const rlStart = addMin(dropoffEnd, returnLegBuffer)
  let dur, dist
  if (matCtx && lastCrew?._matIdx != null) {
    dur  = matCtx.dur(lastCrew._matIdx, 0)
    dist = matCtx.dist(lastCrew._matIdx, 0)
  } else {
    dur  = travelMin(lastCrew?.lat, lastCrew?.lng, airport.lat, airport.lng)
    dist = distKm(lastCrew?.lat, lastCrew?.lng, airport.lat, airport.lng)
  }
  return { startTime: rlStart, endTime: addMin(rlStart, dur), durationMin: Math.round(dur), distanceKm: Math.round(dist * 10) / 10 }
}

// ── Vehicle reuse (greedy) ────────────────────────────────────────────────────
// rides: array of ride groups (each has deadhead+pickup or dropoff+returnleg)
// After a PICKUP: vehicle is free at airport at ETD time.
// Before a PICKUP: vehicle needs to start Deadhead at dhStart.
// If (previousETD + MIN_TURNAROUND) <= nextDhStart → same vehicle.

const MIN_TURNAROUND = 15 // minutes between rides at airport

export function assignVehicles(rideGroups, vehiclePool) {
  // vehiclePool: [{ id, vehicle_no }] – city-scoped vehicles; we just name them
  // If no pool, generate labels V-01, V-02 etc.
  const pool = vehiclePool?.length
    ? vehiclePool.map((v) => ({ id: v.id, label: v.vehicle_no }))
    : Array.from({ length: 20 }, (_, i) => ({ id: null, label: `V-${String(i+1).padStart(2,'0')}` }))

  // Collect all PICKUP groups with their timeline
  // A "slot" is: { groupIdx, dhStart, etd, vehicleLabel }
  const pickupSlots = []
  for (let i = 0; i < rideGroups.length; i++) {
    const g = rideGroups[i]
    if (g.block === 'pickup') {
      pickupSlots.push({
        idx: i,
        dhStart: parseTimeMin(g.deadhead?.startTime),
        etd:     parseTimeMin(g.ride.endTime),
        label:   null,
      })
    }
  }
  // Sort by dhStart
  pickupSlots.sort((a, b) => (a.dhStart ?? 0) - (b.dhStart ?? 0))

  // Track when each vehicle becomes free (minutes)
  const vehicleFreeAt = {}
  const vehicleAtAirport = {} // true if at airport when free
  let vIdx = 0

  for (const slot of pickupSlots) {
    // Find a vehicle that's free and at the airport early enough
    let assigned = null
    for (const [label, freeAt] of Object.entries(vehicleFreeAt)) {
      if (vehicleAtAirport[label] && freeAt + MIN_TURNAROUND <= (slot.dhStart ?? Infinity)) {
        assigned = label
        break
      }
    }

    if (!assigned) {
      assigned = pool[vIdx % pool.length].label
      vIdx++
    }

    slot.label = assigned
    vehicleFreeAt[assigned] = slot.etd ?? 0
    vehicleAtAirport[assigned] = true  // at airport after PICKUP
  }

  // Map back to rideGroups
  const result = rideGroups.map((g) => ({ ...g, vehicle: null }))
  for (const slot of pickupSlots) {
    result[slot.idx].vehicle = slot.label
  }
  // DROP OFF vehicles: simple sequential assignment (each needs its own vehicle)
  let dvIdx = vIdx
  for (let i = 0; i < result.length; i++) {
    if (result[i].block === 'dropoff' && !result[i].vehicle) {
      result[i].vehicle = pool[dvIdx % pool.length].label
      dvIdx++
    }
  }

  return result
}

// ── CSV export ────────────────────────────────────────────────────────────────

function csvRow(fields) {
  return fields.map((f) => {
    const s = String(f ?? '')
    return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g,'""')}"` : s
  }).join(',')
}

const PLAN_HEADER = 'Date,Base,Car,Ad-hoc Car,Block Type,Trip ID,Flight No,Flight Code,Origin,Destination,Start Time,End Time,Distance (km),Crew Count,Crew'

// planDate: "YYYY-MM-DD"  → CSV date format "DD-MM-YY"
function planDateFmt(d) {
  if (!d) return ''
  const [y, mo, day] = d.split('-')
  return `${day}-${mo}-${y.slice(2)}`
}

// planDate: "YYYY-MM-DD" → "DDMMYY" prefix for Trip ID
function tripDatePfx(d) {
  if (!d) return '000000'
  const [y, mo, day] = d.split('-')
  return `${day}${mo}${y.slice(2)}`
}

function crewNames(crew) {
  return crew.map((c) => c.matched?.name || c.name).join(', ')
}

// rideGroups: output of assignVehicles (with .vehicle, .block, .ride, .deadhead/.returnLeg, .crew, .flightNo, .from, .to)
// planDate: "YYYY-MM-DD", base: "LHE"
export function exportPlanCsv(rideGroups, planDate, base = 'LHE') {
  const rows = [PLAN_HEADER]
  const date   = planDateFmt(planDate)
  const pfx    = tripDatePfx(planDate)
  let grpNo = 1

  for (const g of rideGroups) {
    const car      = g.vehicle ?? ''
    const adHocCar = g.isAdHocSuggested ? 'Yes' : ''
    const flightNo = g.flightNo
    const flightCode = `${g.from || ''}-${g.to || ''}`
    const tripId   = `${pfx}${String(grpNo).padStart(3, '0')}`
    const crewStr  = crewNames(g.crew)
    const crewCnt  = g.block === 'pickup' || g.block === 'dropoff' ? g.crew.length : 0

    if (g.block === 'pickup') {
      // 1. Deadhead (Airport → first crew)
      if (g.deadhead) {
        const dhCrew = g.crew[0] ? (g.crew[0].matched?.name || g.crew[0].name) : ''
        rows.push(csvRow([
          date, base, car, adHocCar,
          'deadhead', `${tripId}-D`, flightNo, flightCode,
          g.airportName, g.crew[0]?.matched?.stop_name || dhCrew,
          g.deadhead.startTime, g.deadhead.endTime,
          g.deadhead.distanceKm, 0, dhCrew,
        ]))
      }
      // 2. Pickup
      rows.push(csvRow([
        date, base, car, adHocCar,
        'pickup', tripId, flightNo, flightCode,
        g.crew[0]?.matched?.stop_name || crewNames([g.crew[0]]),
        g.airportName,
        g.ride.startTime, g.ride.endTime,
        g.ride.distanceKm, crewCnt, crewStr,
      ]))

    } else if (g.block === 'dropoff') {
      const lastCrew = g.crew[g.crew.length - 1]
      // 1. Drop off
      rows.push(csvRow([
        date, base, car, adHocCar,
        'dropoff', tripId, flightNo, flightCode,
        g.airportName,
        lastCrew?.matched?.stop_name || crewNames([lastCrew]),
        g.ride.startTime, g.ride.endTime,
        g.ride.distanceKm, crewCnt, crewStr,
      ]))
      // 2. Return Leg
      if (g.returnLeg) {
        const rlCrew = lastCrew ? (lastCrew.matched?.name || lastCrew.name) : ''
        rows.push(csvRow([
          date, base, car, adHocCar,
          'return_leg', `${tripId}-R`, flightNo, flightCode,
          lastCrew?.matched?.stop_name || rlCrew,
          g.airportName,
          g.returnLeg.startTime, g.returnLeg.endTime,
          g.returnLeg.distanceKm, 0, rlCrew,
        ]))
      }
    }

    grpNo++
  }

  return rows.join('\n')
}

// ── Main generator ────────────────────────────────────────────────────────────

// flights: [{flightNo, from, to, etdLoc, etaLoc, crew[{name,phone,matched}]}]
// cityData: { airport_lat, airport_lng, airport_name, ...buffer fields }
// roster: DB crew array (for coordinate lookup)
// vehiclePool: DB vehicles (for name suggestions)
// Returns rideGroups[]
export async function generatePlan(flights, cityData, roster, vehiclePool, maxPerCar = 3, groupAssignments = {}) {
  const buffers = getBuffers(cityData)
  const airport = {
    lat: cityData.airport_lat,
    lng: cityData.airport_lng,
    _matIdx: 0,
  }
  const airportName = cityData.airport_name || 'Airport'

  const rideGroups = []

  for (const flight of flights) {
    const block = detectBlock(flight.from, flight.to, cityData)

    // Match crew against roster
    const matchedCrew = matchCrewRoster(flight.crew, roster)

    // Sort crew for route
    const sorted = sortCrew(matchedCrew, airport.lat, airport.lng, block)

    // Build ORS travel-time matrix: [airport, crew[0], crew[1], ...]
    // matCtx: { dur(i,j)→min, dist(i,j)→km } or null (haversine fallback)
    const matLocs = [
      { lat: airport.lat, lng: airport.lng },
      ...sorted.map((c) => c.matched ?? { lat: null, lng: null }),
    ]
    // Matrix indexes must match _matIdx exactly. travelMatrix filters invalid
    // coordinates, so skip the matrix when any stop is missing coordinates.
    const hasCompleteMatrixCoords = matLocs.every(
      (point) => Number.isFinite(point.lat) && Number.isFinite(point.lng),
    )
    const matData = hasCompleteMatrixCoords ? await travelMatrix(matLocs) : null
    const matCtx = matData ? {
      dur:  (i, j) => (matData.durations[i]?.[j] ?? 1200) / 60,
      dist: (i, j) =>  matData.distances[i]?.[j] ?? 10,
    } : null

    // Attach matrix index to each crew member (airport = 0, crew[k] = k+1)
    const sortedWithIdx = sorted.map((c, k) => ({
      ...c,
      ...(hasCompleteMatrixCoords ? { _matIdx: k + 1 } : {}),
    }))

    // Group by proximity + travel-time cap (≤70 min route per vehicle)
    const assignedGroups = groupAssignments[flight.flightNo]
    let groups
    const manualCrew = new Set()
    if (Array.isArray(assignedGroups)) {
      const crewByKey = new Map(sortedWithIdx.map((crew) => [
        crew.matched?.id ? `id:${crew.matched.id}` : `name:${String(crew.name || '').trim().toLowerCase()}`,
        crew,
      ]))
      const used = new Set()
      const manualGroups = assignedGroups.map((keys) => keys
        .map((key) => crewByKey.get(key))
        .filter((crew) => crew && !used.has(crew)))
        .filter((group) => group.length)
      manualGroups.forEach((group, index) => {
        const ordered = bestRouteOrder(group, airport, block, buffers.crew_wait, matCtx)
        manualGroups[index] = ordered.crew
        ordered.crew.forEach((crew) => {
          used.add(crew)
          manualCrew.add(crew)
        })
      })
      const automatic = sortedWithIdx.filter((crew) => !used.has(crew))
      groups = [...manualGroups, ...groupCrew(automatic, maxPerCar, airport.lat, airport.lng, 15, block, buffers.crew_wait, buffers.club_ride_max_travel, matCtx)]
    } else {
      groups = groupCrew(sortedWithIdx, maxPerCar, airport.lat, airport.lng, 15, block, buffers.crew_wait, buffers.club_ride_max_travel, matCtx)
    }

    for (const crewGroup of groups) {
      if (block === 'pickup') {
        const ride = calcPickup(crewGroup, airport, flight.etdLoc, buffers, matCtx)
        const firstCrewPt = crewGroup[0]
          ? { ...crewGroup[0].matched, _matIdx: crewGroup[0]._matIdx }
          : null
        const dh = ride
          ? calcDeadhead(ride.startTime, buffers.deadhead, airport, firstCrewPt, matCtx)
          : null

        rideGroups.push({
          block: 'pickup',
          flightNo: flight.flightNo,
          from: flight.from,
          to: flight.to,
          etdLoc: flight.etdLoc,
          etaLoc: flight.etaLoc,
          crew: crewGroup,
          isManualAssignment: crewGroup.some((crew) => manualCrew.has(crew)),
          ride,
          deadhead: dh,
          airportName,
          vehicle: null,
        })
      } else {
        const ride = calcDropoff(crewGroup, airport, flight.etaLoc, buffers, matCtx)
        const lastCrew = crewGroup[crewGroup.length - 1]
        const lastCrewPt = lastCrew
          ? { ...lastCrew.matched, _matIdx: lastCrew._matIdx }
          : null
        const rl = ride
          ? calcReturnLeg(ride.endTime, buffers.return_leg, lastCrewPt, airport, matCtx)
          : null

        rideGroups.push({
          block: 'dropoff',
          flightNo: flight.flightNo,
          from: flight.from,
          to: flight.to,
          etdLoc: flight.etdLoc,
          etaLoc: flight.etaLoc,
          crew: crewGroup,
          isManualAssignment: crewGroup.some((crew) => manualCrew.has(crew)),
          ride,
          returnLeg: rl,
          airportName,
          vehicle: null,
        })
      }
    }
  }

  // Sort all groups by their ride start time
  rideGroups.sort((a, b) => {
    const ta = parseTimeMin(a.ride?.startTime) ?? 9999
    const tb = parseTimeMin(b.ride?.startTime) ?? 9999
    return ta - tb
  })

  // Assign vehicles (greedy reuse for PICKUP)
  return assignVehicles(rideGroups, vehiclePool)
}

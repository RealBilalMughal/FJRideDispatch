import { Fragment, useEffect, useMemo, useState } from 'react'
import { MapContainer, Marker, Polyline, TileLayer, Tooltip, Popup, useMap } from 'react-leaflet'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { Download, FileUp, MoveRight, Route, Users } from 'lucide-react'
import toast from 'react-hot-toast'
import { useCity } from '../context/useCity'
import { supabase } from '../lib/supabase'
import { generatePlan, exportPlanCsv, matchCrewRoster, parseTimeMin } from '../lib/plannerCalc'
import { routeInfo } from '../lib/ors'
import { downloadCsv } from '../lib/csv'
import { pkToday } from '../lib/time'
import PdfImportDrawer from './PdfImportDrawer'
import RoutePlannerCrewManager from '../components/RoutePlannerCrewManager'
import VehicleUtilization from '../components/VehicleUtilization'
import './RoutePlannerManual.css'

const PALETTE = ['#c83d4d', '#246fbd', '#14836b', '#8a56bb', '#d27a22', '#087e9b', '#bd4b91', '#668c2d']
const getCrewKey = (crew) => crew?.matched?.id
  ? `id:${crew.matched.id}`
  : `name:${String(crew?.name || '').trim().toLowerCase()}`
const getAirportCode = (city) => String(city?.airport_name || '').trim().slice(0, 3).toUpperCase()
const flightColor = (flightNo, flights) => PALETTE[Math.max(0, flights.findIndex((flight) => flight.flightNo === flightNo)) % PALETTE.length]
const hasLocation = (crew) => crew?.matched?.stop_lat != null && crew?.matched?.stop_lng != null
  && Number.isFinite(Number(crew.matched.stop_lat)) && Number.isFinite(Number(crew.matched.stop_lng))
const DRAFT_KEY = 'fjride-route-planner-manual-v1'
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}') }
  catch { return {} }
}

function MapBounds({ points }) {
  const map = useMap()
  useEffect(() => {
    if (points.length) map.fitBounds(L.latLngBounds(points).pad(0.18), { maxZoom: 12 })
  }, [map, points])
  return null
}

function crewIcon(color, label, selected) {
  const safeLabel = String(label || '').replace(/[&<>"']/g, '')
  return L.divIcon({
    className: 'rpm-pin-wrap',
    html: `<span class="rpm-pin${selected ? ' is-selected' : ''}" style="--pin-color:${color}">${safeLabel.slice(0, 1)}</span>`,
    iconSize: [34, 38],
    iconAnchor: [17, 34],
  })
}

export default function RoutePlannerManual() {
  const { allowedCities = [], cityId } = useCity()
  const [flights, setFlights] = useState(() => loadDraft().flights || [])
  const [activeCode, setActiveCode] = useState(() => loadDraft().activeCode || '')
  const [plans, setPlans] = useState(() => loadDraft().plans || {})
  const [assignments, setAssignments] = useState(() => loadDraft().assignments || {})
  const [selectedCrew, setSelectedCrew] = useState(null)
  const [roster, setRoster] = useState([])
  const [vehicles, setVehicles] = useState([])
  const [totalVehicleCount, setTotalVehicleCount] = useState(0)
  const [existingRides, setExistingRides] = useState([])
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [crewManagerOpen, setCrewManagerOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [roadLines, setRoadLines] = useState([])
  const [loadingRoadLines, setLoadingRoadLines] = useState(false)
  const [roadLineError, setRoadLineError] = useState('')
  const [showFleet, setShowFleet] = useState(false)
  const [planDate, setPlanDate] = useState(() => loadDraft().planDate || pkToday())

  const tabs = useMemo(() => {
    const codes = new Set(flights.flatMap((flight) => [flight.from, flight.to].map((value) => String(value || '').trim().toUpperCase())))
    return allowedCities.map((city) => ({ city, code: getAirportCode(city) }))
      .filter(({ code }) => code && codes.has(code))
  }, [allowedCities, flights])
  const activeTab = tabs.find((tab) => tab.code === activeCode)
    || tabs.find((tab) => tab.city.id === cityId)
    || tabs[0]
  const city = activeTab?.city
  const cityFlights = flights.filter((flight) => [flight.from, flight.to]
    .some((code) => String(code || '').trim().toUpperCase() === activeTab?.code))
    .slice()
    .sort((a, b) => {
      const time = (flight) => {
        const minute = parseTimeMin(flight.etdLoc || flight.etaLoc)
        return minute == null ? 9999 : minute < 360 ? minute + 1440 : minute
      }
      return time(a) - time(b)
    })
  const routes = plans[activeTab?.code] || []
  const matchedFlights = useMemo(() => cityFlights.map((flight) => ({
    ...flight,
    crew: matchCrewRoster(flight.crew || [], roster),
  })), [cityFlights, roster])
  const mapCrew = matchedFlights.flatMap((flight) => flight.crew.map((crew) => ({ ...crew, flightNo: flight.flightNo })))
  const mapPoints = [
    ...(city?.airport_lat != null && city?.airport_lng != null ? [[Number(city.airport_lat), Number(city.airport_lng)]] : []),
    ...mapCrew.filter(hasLocation)
      .map((crew) => [Number(crew.matched.stop_lat), Number(crew.matched.stop_lng)]),
  ]

  useEffect(() => {
    let cancelled = false
    if (!routes.length) {
      setRoadLines([])
      setRoadLineError('')
      setLoadingRoadLines(false)
      return () => { cancelled = true }
    }
    const airport = city?.airport_lat != null && city?.airport_lng != null
      ? [Number(city.airport_lng), Number(city.airport_lat)]
      : null
    if (!airport) {
      setRoadLines([])
      setRoadLineError('')
      setLoadingRoadLines(false)
      return () => { cancelled = true }
    }
    setLoadingRoadLines(true)
    Promise.all(routes.map(async (route) => {
      const crewStops = route.crew.filter(hasLocation).map((crew) => [Number(crew.matched.stop_lng), Number(crew.matched.stop_lat)])
      const pickup = route.block === 'pickup'
      const mainCoords = pickup ? [...crewStops, airport] : [airport, ...crewStops]
      const deadheadCoords = route.deadhead && crewStops[0] ? [airport, crewStops[0]] : null
      const returnCoords = route.returnLeg && crewStops.length ? [crewStops[crewStops.length - 1], airport] : null
      const [main, deadhead, returnLeg] = await Promise.all([
        mainCoords.length > 1 ? routeInfo(mainCoords, { strict: true }) : null,
        deadheadCoords ? routeInfo(deadheadCoords, { strict: true }) : null,
        returnCoords ? routeInfo(returnCoords, { strict: true }) : null,
      ])
      const missing = [
        mainCoords.length > 1 && !main,
        Boolean(deadheadCoords && !deadhead),
        Boolean(returnCoords && !returnLeg),
      ].some(Boolean)
      return { flightNo: route.flightNo, main: main?.line || null, deadhead: deadhead?.line || null, returnLeg: returnLeg?.line || null, missing }
    })).then((lines) => {
      if (!cancelled) {
        setRoadLines(lines)
        const failed = [...new Set(lines.filter((line) => line.missing).map((line) => line.flightNo))]
        const message = failed.length ? `ORS road geometry unavailable for ${failed.join(', ')}. Check the ORS API key/function.` : ''
        setRoadLineError(message)
        if (message) toast.error(message)
      }
    }).catch((error) => {
      if (!cancelled) {
        setRoadLines([])
        setRoadLineError(`Could not load road routes: ${error.message}`)
        toast.error(`Could not load road routes: ${error.message}`)
      }
    }).finally(() => {
      if (!cancelled) setLoadingRoadLines(false)
    })
    return () => { cancelled = true }
  }, [routes, city?.airport_lat, city?.airport_lng])

  useEffect(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ flights, activeCode, plans, assignments, planDate })) }
    catch { /* keep planning usable if browser storage is full */ }
  }, [flights, activeCode, plans, assignments, planDate])

  const loadCityData = async (cityIdValue) => {
    if (!cityIdValue) return
    const [crewResult, vehicleResult] = await Promise.all([
      supabase.from('crew').select('id,name,contact,designation,stop_name,stop_lat,stop_lng,city_id,is_active').eq('city_id', cityIdValue).eq('is_active', true),
      supabase.from('vehicles').select('id,vehicle_no,city_id,is_active').eq('city_id', cityIdValue),
    ])
    if (crewResult.error) throw crewResult.error
    if (vehicleResult.error) throw vehicleResult.error
    setRoster(crewResult.data || [])
    const cityVehicles = vehicleResult.data || []
    setTotalVehicleCount(cityVehicles.length)
    setVehicles(cityVehicles.filter((vehicle) => vehicle.is_active))
  }

  useEffect(() => {
    if (city?.id) loadCityData(city.id).catch((error) => toast.error(`Could not load ${activeTab.code} roster: ${error.message}`))
  }, [city?.id])

  useEffect(() => {
    if (!city?.id || !planDate) return
    supabase.from('rides')
      .select('id,flight_no,block_type,start_at,end_at,vehicle_id,is_adhoc_vehicle,adhoc_vehicle_no,status')
      .eq('city_id', city.id)
      .eq('ride_date', planDate)
      .neq('status', 'cancelled')
      .then(({ data, error }) => {
        if (error) {
          toast.error(`Could not check existing vehicle schedule: ${error.message}`)
          return
        }
        const toClock = (value) => value
          ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Karachi', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value))
          : null
        setExistingRides((data || []).map((ride) => ({
          ...ride,
          isExisting: true,
          vehicle: ride.vehicle_id || (ride.is_adhoc_vehicle ? ride.adhoc_vehicle_no : null),
          ride: { startTime: toClock(ride.start_at), endTime: toClock(ride.end_at) },
          block: ride.block_type,
        })))
      })
  }, [city?.id, planDate])

  const generateRoutes = async (nextAssignments = assignments) => {
    if (!activeTab || !cityFlights.length) return toast.error('Import a duty sheet with flights for this city first.')
    setLoading(true)
    try {
      const cityResult = await supabase.from('cities').select('*').eq('id', activeTab.city.id).single()
      if (cityResult.error) throw cityResult.error
      const [crewResult, vehicleResult] = await Promise.all([
        supabase.from('crew').select('id,name,contact,designation,stop_name,stop_lat,stop_lng,city_id,is_active').eq('city_id', activeTab.city.id).eq('is_active', true),
        supabase.from('vehicles').select('id,vehicle_no,city_id,is_active').eq('city_id', activeTab.city.id),
      ])
      if (crewResult.error) throw crewResult.error
      if (vehicleResult.error) throw vehicleResult.error
      setRoster(crewResult.data || [])
      const cityVehicles = vehicleResult.data || []
      setTotalVehicleCount(cityVehicles.length)
      const activeVehicles = cityVehicles.filter((vehicle) => vehicle.is_active)
      setVehicles(activeVehicles)
      const groups = await generatePlan(cityFlights, cityResult.data, crewResult.data || [], activeVehicles, 3, nextAssignments[activeTab.code] || {})
      const startMinute = (value) => {
        const parsed = parseTimeMin(value)
        return parsed == null ? 9999 : parsed < 360 ? parsed + 1440 : parsed
      }
      groups.sort((a, b) => startMinute(a.block === 'pickup' ? a.etdLoc : a.etaLoc) - startMinute(b.block === 'pickup' ? b.etdLoc : b.etaLoc))
      setPlans((previous) => ({ ...previous, [activeTab.code]: groups }))
      toast.success(`${activeTab.code}: ${groups.length} ride groups generated`)
    } catch (error) {
      toast.error(`Route generation failed: ${error.message}`)
    } finally {
      setLoading(false)
    }
  }

  const moveCrewToRoute = async (targetIndex) => {
    if (!selectedCrew || !activeTab) return
    const currentRoutes = routes.map((route) => ({ ...route, crew: [...route.crew] }))
    const sourceIndex = currentRoutes.findIndex((route) => route.flightNo === selectedCrew.flightNo && route.crew.some((crew) => getCrewKey(crew) === selectedCrew.key))
    const target = currentRoutes[targetIndex]
    if (sourceIndex < 0 || !target || target.flightNo !== selectedCrew.flightNo) return toast.error('Crew can only move between rides for the same flight.')
    if (sourceIndex === targetIndex) return
    if (target.crew.length >= 3) return toast.error('Ride already has the maximum of 3 crew.')
    const isSolo = (crew) => ['CP', 'FO'].includes(String(crew?.designation || crew?.matched?.designation || '').toUpperCase())
    if (isSolo(selectedCrew) || target.crew.some(isSolo)) return toast.error('CP and FO crew must stay in a separate ride.')
    const [crew] = currentRoutes[sourceIndex].crew.splice(currentRoutes[sourceIndex].crew.findIndex((item) => getCrewKey(item) === selectedCrew.key), 1)
    target.crew.push(crew)
    const byFlight = {}
    for (const route of currentRoutes) {
      const group = byFlight[route.flightNo] || (byFlight[route.flightNo] = [])
      group.push(route.crew.map(getCrewKey))
    }
    const nextAssignments = { ...assignments, [activeTab.code]: byFlight }
    setAssignments(nextAssignments)
    setSelectedCrew(null)
    await generateRoutes(nextAssignments)
  }

  const deleteCrewFromFlights = (keys) => {
    const keySet = new Set(keys)
    setFlights((previous) => previous.map((flight) => {
      const belongsToActiveCity = [flight.from, flight.to]
        .some((code) => String(code || '').trim().toUpperCase() === activeTab?.code)
      if (!belongsToActiveCity) return flight
      const matched = matchCrewRoster(flight.crew || [], roster)
      return { ...flight, crew: flight.crew.filter((_, index) => !keySet.has(getCrewKey(matched[index]))) }
    }))
    setPlans((previous) => ({ ...previous, [activeTab.code]: [] }))
    setAssignments((previous) => ({ ...previous, [activeTab.code]: {} }))
    setSelectedCrew(null)
    toast.success(`${keySet.size} crew selection${keySet.size === 1 ? '' : 's'} removed from the duty sheet.`)
  }

  const exportRoutes = () => {
    if (!routes.length) return
    downloadCsv(`route-planner-${activeTab.code}-${planDate}.csv`, exportPlanCsv(routes, planDate, activeTab.code))
    toast.success('Route plan CSV downloaded.')
  }

  const draftRideId = (index) => {
    const [year, month, day] = planDate.split('-')
    return `${day || '00'}${month || '00'}${year?.slice(-2) || '00'}${String(index + 1).padStart(3, '0')}`
  }

  return (
    <div className="rpm-page">
      <header className="rpm-header">
        <div><h1>Manual Planner</h1><p>Import a duty sheet, review crew locations, then generate city routes.</p></div>
        <div className="rpm-actions">
          <input aria-label="Plan date" type="date" value={planDate} onChange={(event) => {
            setPlanDate(event.target.value)
            setPlans({})
            setAssignments({})
            setSelectedCrew(null)
          }} />
          <button className="btn" onClick={() => setDrawerOpen(true)}><FileUp size={15} /> Import duty sheet</button>
          {flights.length > 0 && <button className="btn" onClick={() => setCrewManagerOpen(true)}><Users size={15} /> Crew Members</button>}
          <button className="btn btn-primary" onClick={() => generateRoutes()} disabled={loading || !cityFlights.length}>{loading ? 'Generating…' : 'Generate routes'}</button>
          <button className="btn" onClick={exportRoutes} disabled={!routes.length}><Download size={15} /> Export</button>
        </div>
      </header>

      {tabs.length > 0 && <nav className="rpm-city-tabs" aria-label="City routes">
        {tabs.map(({ city: tabCity, code }) => <button key={code} className={activeTab?.code === code ? 'is-active' : ''} onClick={() => { setActiveCode(code); setSelectedCrew(null) }}>{code}<small>{tabCity.name}</small></button>)}
      </nav>}

      {!flights.length ? <div className="rpm-empty"><Route size={28} /><h2>Start with a duty sheet</h2><p>Upload an Excel or PDF sheet to split flights into their city tabs.</p><button className="btn btn-primary" onClick={() => setDrawerOpen(true)}><FileUp size={15} /> Import duty sheet</button></div> : !activeTab ? <div className="rpm-empty"><h2>No matching city tab</h2><p>Flight airport codes did not match any city available to your account.</p></div> : (
        <main className="rpm-workspace">
          <aside className="rpm-flight-panel">
            <div className="rpm-panel-head"><h2>Flights</h2><span>{cityFlights.length}</span></div>
            {cityFlights.map((flight, index) => <button key={`${flight.flightNo}-${index}`} className="rpm-flight-card" onClick={() => setSelectedCrew(null)}>
              <i style={{ backgroundColor: flightColor(flight.flightNo, cityFlights) }} />
              <span><b>{flight.flightNo}</b><small>{flight.from} → {flight.to} · {flight.etdLoc || flight.etaLoc || '—'}</small><small>{flight.crew?.length || 0} crew</small>
                <small className="rpm-flight-crew">{matchCrewRoster(flight.crew || [], roster).map((crew, crewIndex) => <em key={`${getCrewKey(crew)}-${crewIndex}`} className={!crew.matched ? 'is-unmatched' : ''}>{crew.matched?.name || crew.name}</em>)}</small>
              </span>
            </button>)}
            <div className="rpm-fleet-toggle"><button onClick={() => setShowFleet((value) => !value)}><Users size={15} /> {showFleet ? 'Hide' : 'Show'} vehicle utilization</button></div>
            {showFleet && <VehicleUtilization
              vehicles={vehicles}
              totalVehicleCount={totalVehicleCount}
              routes={[...existingRides, ...routes]}
              planDate={planDate}
              onAdHoc={(route, { index }) => {
                if (route.isExisting) return
                const routeIndex = index - existingRides.length
                setPlans((previous) => ({
                  ...previous,
                  [activeTab.code]: (previous[activeTab.code] || []).map((item, itemIndex) => itemIndex === routeIndex
                    ? { ...item, vehicle: null, isAdHocSuggested: true }
                    : item),
                }))
                toast.success(`Ad-hoc vehicle suggested for ${route.flightNo || 'this route'}.`)
              }}
            />}
          </aside>

          <section className="rpm-map-panel" aria-label={`${activeTab.code} crew map`}>
            <div className="rpm-map-legend">{cityFlights.map((flight) => <span key={flight.flightNo}><i style={{ backgroundColor: flightColor(flight.flightNo, cityFlights) }} />{flight.flightNo}</span>)}</div>
            {mapPoints.length ? <MapContainer key={activeTab.code} center={mapPoints[0]} zoom={10} scrollWheelZoom className="rpm-map">
              <TileLayer url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" attribution='&copy; OpenStreetMap contributors' />
              <MapBounds points={mapPoints} />
              {city?.airport_lat != null && city?.airport_lng != null && <Marker position={[Number(city.airport_lat), Number(city.airport_lng)]} icon={crewIcon('#182b40', '✈', false)}><Tooltip permanent direction="top">{activeTab.code} airport</Tooltip></Marker>}
              {mapCrew.filter(hasLocation).map((crew, index) => {
                const key = getCrewKey(crew)
                const color = flightColor(crew.flightNo, cityFlights)
                const label = crew.matched?.name || crew.name
                return <Marker key={`${crew.flightNo}-${key}-${index}`} position={[Number(crew.matched.stop_lat), Number(crew.matched.stop_lng)]} icon={crewIcon(color, label, selectedCrew?.key === key && selectedCrew?.flightNo === crew.flightNo)}>
                  <Tooltip permanent direction="right" offset={[10, 0]}>{label}</Tooltip>
                  <Popup><b>{label}</b><br />{crew.flightNo}<br />{crew.matched?.stop_name || 'Crew stop'}<br /><button className="rpm-popup-action" onClick={() => setSelectedCrew({ key, flightNo: crew.flightNo, label, designation: crew.designation || crew.matched?.designation })}>Select to move</button></Popup>
                </Marker>
              })}
              {routes.map((route, index) => <Fragment key={`${route.flightNo}-${index}`}>
                {roadLines[index]?.main?.length > 1 && <Polyline positions={roadLines[index].main} pathOptions={{ color: flightColor(route.flightNo, cityFlights), weight: 5, opacity: 0.88 }} />}
                {roadLines[index]?.deadhead?.length > 1 && <Polyline positions={roadLines[index].deadhead} pathOptions={{ color: flightColor(route.flightNo, cityFlights), weight: 3, opacity: 0.6, dashArray: '7 6' }} />}
                {roadLines[index]?.returnLeg?.length > 1 && <Polyline positions={roadLines[index].returnLeg} pathOptions={{ color: flightColor(route.flightNo, cityFlights), weight: 3, opacity: 0.6, dashArray: '7 6' }} />}
              </Fragment>)}
            </MapContainer> : <div className="rpm-map-empty">No crew or airport coordinates available for this city.</div>}
            {(loadingRoadLines || roadLineError) && <div className={`rpm-road-loading${roadLineError ? ' is-error' : ''}`}>{loadingRoadLines ? 'Loading ORS road routes…' : roadLineError}</div>}
          </section>

          <aside className="rpm-route-panel">
            <div className="rpm-panel-head"><h2>Generated routes</h2><span>{routes.length}</span></div>
            {selectedCrew && <div className="rpm-move-banner"><span>Move <b>{selectedCrew.label}</b> from {selectedCrew.flightNo}</span><button onClick={() => setSelectedCrew(null)} aria-label="Cancel move">×</button><small>Select another ride for the same flight below.</small></div>}
            {!routes.length ? <div className="rpm-route-empty">Choose <b>Generate routes</b> to build the city plan.</div> : routes.map((route, index) => <article className="rpm-route-card" key={`${route.flightNo}-${index}`}>
              <div className="rpm-route-title"><i style={{ backgroundColor: flightColor(route.flightNo, cityFlights) }} /><b>{draftRideId(index)}</b><b>{route.flightNo}</b><span>{route.block === 'pickup' ? 'Pickup' : 'Drop off'}</span></div>
              <p>{route.crew.map((crew) => crew.matched?.name || crew.name).join(' → ') || 'No matched crew'}</p>
              {route.isManualAssignment && route.ride?.durationMin > (city?.club_ride_max_travel_min ?? 70) && <small className="rpm-leg rpm-warning">Manual grouping exceeds this city&rsquo;s club ride limit ({city.club_ride_max_travel_min ?? 70} min).</small>}
              <dl><div><dt>Ride</dt><dd>{route.ride?.startTime || '—'}–{route.ride?.endTime || '—'}</dd></div><div><dt>Drive</dt><dd>{route.ride?.durationMin ?? '—'} min · {route.ride?.distanceKm ?? '—'} km</dd></div><div><dt>Vehicle</dt><dd>{route.vehicle || (route.isAdHocSuggested ? 'Ad-hoc suggested' : 'Unassigned')}</dd></div></dl>
              {route.deadhead && <small className="rpm-leg">Deadhead · {route.deadhead.startTime}–{route.deadhead.endTime}</small>}
              {route.returnLeg && <small className="rpm-leg">Return leg · {route.returnLeg.startTime}–{route.returnLeg.endTime}</small>}
              {selectedCrew?.flightNo === route.flightNo && <button className="rpm-move-button" onClick={() => moveCrewToRoute(index)}><MoveRight size={14} /> Move to {draftRideId(index)}</button>}
            </article>)}
          </aside>
        </main>
      )}
      <PdfImportDrawer open={drawerOpen} onClose={() => setDrawerOpen(false)} onProceed={(parsed) => { setFlights(parsed); setPlans({}); setAssignments({}); const codes = new Set(parsed.flatMap((flight) => [flight.from, flight.to].map((code) => String(code || '').trim().toUpperCase()))); const preferred = allowedCities.find((item) => codes.has(getAirportCode(item))); setActiveCode(preferred ? getAirportCode(preferred) : '') }} />
      {crewManagerOpen && <RoutePlannerCrewManager flights={cityFlights} roster={roster} onDeleteCrew={deleteCrewFromFlights} onClose={() => setCrewManagerOpen(false)} />}
    </div>
  )
}

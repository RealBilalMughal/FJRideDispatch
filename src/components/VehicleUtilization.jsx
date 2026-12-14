import { useMemo } from 'react'
import { AlertTriangle, CarFront, Plus } from 'lucide-react'
import './VehicleUtilization.css'

const DAY_MINUTES = 24 * 60

function parseTime(value) {
  if (!value || typeof value !== 'string') return null
  const match = value.match(/^(\d{1,2}):(\d{2})/)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return null
  return hours * 60 + minutes
}

function timeLabel(minutes) {
  const value = ((minutes % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES
  return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
}

function intervalFor(route, index) {
  const mainStart = parseTime(route.ride?.startTime)
  const mainEnd = parseTime(route.ride?.endTime)
  if (mainStart == null || mainEnd == null) return null

  const start = route.block === 'pickup'
    ? (parseTime(route.deadhead?.startTime) ?? mainStart)
    : mainStart
  const end = route.block === 'dropoff'
    ? (parseTime(route.returnLeg?.endTime) ?? mainEnd)
    : mainEnd

  // Planner times can cross midnight. Lift the end into the following day.
  const adjustedEnd = end < start ? end + DAY_MINUTES : end
  return { route, index, start, end: adjustedEnd }
}

function rangesOverlap(a, b) {
  return a.start < b.end && b.start < a.end
}

function routeTitle(route) {
  return `${route.flightNo || 'Flight'} · ${route.block === 'pickup' ? 'Pickup' : 'Drop-off'}`
}

function routeVehicle(route, vehicles) {
  if (!route.vehicle) return null
  return vehicles.find((vehicle) => vehicle.id === route.vehicle || vehicle.vehicle_no === route.vehicle) ?? null
}

export default function VehicleUtilization({ vehicles = [], totalVehicleCount = vehicles.length, routes = [], planDate, onAdHoc }) {
  const model = useMemo(() => {
    const rows = vehicles.map((vehicle) => ({ vehicle, intervals: [], conflicts: new Set() }))
    const byVehicle = new Map(rows.map((row) => [row.vehicle.id, row]))
    const routeIntervals = routes.map(intervalFor)
    const conflictRouteIndexes = new Set()

    routeIntervals.forEach((interval) => {
      if (!interval) return
      const vehicle = routeVehicle(interval.route, vehicles)
      const row = vehicle ? byVehicle.get(vehicle.id) : null
      if (row) row.intervals.push(interval)
    })

    rows.forEach((row) => {
      row.intervals.sort((a, b) => a.start - b.start)
      for (let i = 0; i < row.intervals.length; i++) {
        for (let j = i + 1; j < row.intervals.length; j++) {
          if (rangesOverlap(row.intervals[i], row.intervals[j])) {
            row.conflicts.add(row.intervals[i].index)
            row.conflicts.add(row.intervals[j].index)
            conflictRouteIndexes.add(row.intervals[i].index)
            conflictRouteIndexes.add(row.intervals[j].index)
          }
        }
      }
    })

    const recommendations = []
    routes.forEach((route, index) => {
      if (route.isExisting || route.isAdHocSuggested) return
      const vehicle = routeVehicle(route, vehicles)
      if (!vehicle) {
        recommendations.push({ route, index, reason: route.vehicle ? 'Assigned vehicle is not in the active fleet' : 'No active vehicle assigned' })
      } else if (conflictRouteIndexes.has(index)) {
        recommendations.push({ route, index, reason: `${vehicle.vehicle_no} has an overlapping route` })
      }
    })

    return { rows, recommendations, conflictCount: conflictRouteIndexes.size }
  }, [vehicles, routes])

  return (
    <section className="vehicle-util" aria-label="Vehicle utilization">
      <div className="vehicle-util__header">
        <div>
          <h2>Vehicle utilization</h2>
          {planDate && <p>{planDate}</p>}
        </div>
        <div className="vehicle-util__stats">
          <span><CarFront size={15} /> {vehicles.length} active / {totalVehicleCount} total</span>
          <span className={model.conflictCount ? 'is-warning' : ''}>
            <AlertTriangle size={15} /> {model.conflictCount} conflicts
          </span>
        </div>
      </div>

      <div className="vehicle-util__timeline-head" aria-hidden="true">
        <span>Vehicle</span>
        <div className="vehicle-util__axis">
          {[0, 6, 12, 18, 24].map((hour) => (
            <span key={hour} style={{ left: `${hour / 24 * 100}%` }}>{String(hour).padStart(2, '0')}:00</span>
          ))}
        </div>
      </div>

      <div className="vehicle-util__rows">
        {model.rows.map(({ vehicle, intervals, conflicts }) => (
          <div className="vehicle-util__row" key={vehicle.id}>
            <strong title={vehicle.vehicle_no}>{vehicle.vehicle_no}</strong>
            <div className="vehicle-util__track">
              {[6, 12, 18].map((hour) => <i key={hour} style={{ left: `${hour / 24 * 100}%` }} />)}
              {intervals.map((interval) => {
                const start = Math.max(0, Math.min(DAY_MINUTES, interval.start))
                const end = Math.max(start, Math.min(DAY_MINUTES, interval.end))
                const left = start / DAY_MINUTES * 100
                const width = Math.max((end - start) / DAY_MINUTES * 100, 0.35)
                const conflict = conflicts.has(interval.index)
                return (
                  <button key={interval.index} type="button"
                    className={`vehicle-util__block${conflict ? ' is-conflict' : ''}`}
                    style={{ left: `${left}%`, width: `${width}%` }}
                    title={`${routeTitle(interval.route)} · ${timeLabel(interval.start)}–${timeLabel(interval.end)}${conflict ? ' · conflict' : ''}`}
                    aria-label={`${routeTitle(interval.route)}, ${timeLabel(interval.start)} to ${timeLabel(interval.end)}${conflict ? ', conflict' : ''}`}>
                    <span>{interval.route.flightNo || 'Route'}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ))}
        {!vehicles.length && <p className="vehicle-util__empty">No active vehicles in this city.</p>}
      </div>

      <div className="vehicle-util__suggestions">
        <h3>Ad-hoc suggestions</h3>
        {model.recommendations.length ? model.recommendations.map(({ route, index, reason }) => (
          <div className="vehicle-util__suggestion" key={`${index}-${route.flightNo}`}>
            <span><strong>{routeTitle(route)}</strong><small>{reason}</small></span>
            <button type="button" className="btn btn-sm" onClick={() => onAdHoc?.(route, { index, reason })}>
              <Plus size={14} /> Suggest ad-hoc
            </button>
          </div>
        )) : <p className="vehicle-util__empty">No unassigned or conflicting routes.</p>}
      </div>
    </section>
  )
}

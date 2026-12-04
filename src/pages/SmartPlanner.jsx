import { useState, useCallback, useRef } from 'react'
import { Bot, Upload, Trash2, Plus, ChevronDown, ChevronUp, Download, RefreshCw, UserPlus, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { supabase } from '../lib/supabase'
import { useCity } from '../context/useCity'
import { parseDutySheet, emptyFlight } from '../lib/dutyParse'
import {
  generatePlan,
  exportPlanCsv,
  getBuffers,
  matchCrewRoster,
} from '../lib/plannerCalc'
import { downloadCsv } from '../lib/csv'
import { pkToday } from '../lib/time'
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

function FlightRow({ flight, roster, onChange, onRemove, idx }) {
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
      <td>
        <input className="sp-cell-input sp-time" value={flight.etdLoc} onChange={(e) => update('etdLoc', e.target.value)} placeholder="HH:MM" type="time"/>
        <span className="sp-time-hint">{flight.from?.toUpperCase() === 'LHE' ? '← use this' : ''}</span>
      </td>
      <td>
        <input className="sp-cell-input sp-time" value={flight.etaLoc} onChange={(e) => update('etaLoc', e.target.value)} placeholder="HH:MM" type="time"/>
        <span className="sp-time-hint">{flight.from?.toUpperCase() !== 'LHE' && flight.to?.toUpperCase() === 'LHE' ? '← use this' : ''}</span>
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

// ── Generated ride table ──────────────────────────────────────────────────────

function RideRow({ group, nth }) {
  const [open, setOpen] = useState(false)

  const rows = []
  if (group.block === 'pickup') {
    if (group.deadhead) rows.push({ block: 'deadhead', t: group.deadhead })
    rows.push({ block: 'pickup', t: group.ride })
  } else {
    rows.push({ block: 'dropoff', t: group.ride })
    if (group.returnLeg) rows.push({ block: 'return_leg', t: group.returnLeg })
  }

  return (
    <>
      <tr className="sp-ride-row" onClick={() => setOpen((o) => !o)}>
        <td className="sp-num">{nth}</td>
        <td><BlockBadge type={group.block}/></td>
        <td className="sp-mono">{group.flightNo}</td>
        <td className="sp-mono">{group.from} → {group.to}</td>
        <td>{group.crew.map((c) => (c.matched?.name || c.name)).join(', ')}</td>
        <td className="sp-mono">{group.ride?.startTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.endTime ?? '—'}</td>
        <td className="sp-mono">{group.ride?.distanceKm ?? '—'}</td>
        <td className="sp-vehicle">{group.vehicle ?? '—'}</td>
        <td className="sp-expand-btn">{open ? <ChevronUp size={13}/> : <ChevronDown size={13}/>}</td>
      </tr>
      {open && rows.map(({ block, t }, i) => (
        <tr key={i} className="sp-ride-sub">
          <td/>
          <td><BlockBadge type={block}/></td>
          <td colSpan={2} className="sp-muted">{block === 'deadhead' ? `${group.airportName} → ${group.crew[0]?.matched?.stop_name || group.crew[0]?.name}` : block === 'return_leg' ? `${group.crew[group.crew.length-1]?.matched?.stop_name || group.crew[group.crew.length-1]?.name} → ${group.airportName}` : ''}</td>
          <td colSpan={2} className="sp-mono">{t?.startTime ?? '—'} – {t?.endTime ?? '—'}</td>
          <td className="sp-mono">{t?.distanceKm ?? '—'} km</td>
          <td>{t?.durationMin ?? '—'} min</td>
          <td/>
          <td/>
        </tr>
      ))}
    </>
  )
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function SmartPlanner() {
  const { cityId, allCities } = useCity()

  const [planDate, setPlanDate]     = useState(pkToday)
  const [flights, setFlights]       = useState([])
  const [generated, setGenerated]   = useState(null)   // rideGroups[]
  const [roster, setRoster]         = useState([])      // crew from DB
  const [vehicles, setVehicles]     = useState([])
  const [cityData, setCityData]     = useState(null)
  const [loading, setLoading]       = useState(false)
  const [parsing, setParsing]       = useState(false)
  const [step, setStep]             = useState('upload') // upload | flights | plan
  const fileRef = useRef()

  const activeCityId = cityId ?? allCities?.[0]?.id
  const activeCityData = cityData ?? allCities?.find((c) => c.id === activeCityId)

  // ── Load crew + vehicles from DB ──────────────────────────────────────────
  const loadRoster = useCallback(async (cid) => {
    if (!cid) return
    const [crewRes, vehicleRes] = await Promise.all([
      supabase.from('crew').select('id,name,contact,employee_no,stop_name,lat,lng,city_id').eq('city_id', cid).eq('is_active', true),
      supabase.from('vehicles').select('id,vehicle_no,city_id').eq('city_id', cid).eq('is_active', true),
    ])
    if (crewRes.data) setRoster(crewRes.data)
    if (vehicleRes.data) setVehicles(vehicleRes.data)
  }, [])

  // ── PDF upload ─────────────────────────────────────────────────────────────
  const handleFile = useCallback(async (file) => {
    if (!file || !file.name.toLowerCase().endsWith('.pdf')) {
      toast.error('Please upload a PDF file')
      return
    }
    setParsing(true)
    try {
      const { flights: parsed } = await parseDutySheet(file)
      if (!parsed.length) {
        toast.error('No flight rows detected — please add rows manually')
        setFlights([emptyFlight()])
      } else {
        setFlights(parsed)
        toast.success(`${parsed.length} flight${parsed.length > 1 ? 's' : ''} detected`)
      }
      setGenerated(null)
      setStep('flights')

      // Load roster after parsing
      await loadRoster(activeCityId)
    } catch (err) {
      toast.error('Could not read PDF: ' + err.message)
      setFlights([emptyFlight()])
      setStep('flights')
    } finally {
      setParsing(false)
    }
  }, [activeCityId, loadRoster])

  const onFileChange = (e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }
  const onDrop = useCallback((e) => {
    e.preventDefault()
    const f = e.dataTransfer.files?.[0]
    if (f) handleFile(f)
  }, [handleFile])
  const onDragOver = (e) => e.preventDefault()

  // ── Generate plan ─────────────────────────────────────────────────────────
  const handleGenerate = async () => {
    const validFlights = flights.filter((f) => f.flightNo && f.from && f.to && (f.etdLoc || f.etaLoc) && f.crew.length)
    if (!validFlights.length) {
      toast.error('No valid flights – add Flight No, From/To, time, and at least one crew member')
      return
    }
    if (!activeCityData) {
      toast.error('City data not loaded — please wait a moment and retry')
      return
    }

    setLoading(true)
    try {
      // Fetch city with buffers if not cached
      let city = activeCityData
      if (!city.checkin_buffer_min) {
        const { data } = await supabase.from('cities').select('*').eq('id', activeCityId).maybeSingle()
        if (data) city = data
      }
      setCityData(city)

      const groups = generatePlan(validFlights, city, roster, vehicles)
      setGenerated(groups)
      setStep('plan')
      toast.success(`Plan generated: ${groups.length} ride group${groups.length !== 1 ? 's' : ''}`)
    } catch (err) {
      toast.error('Error generating plan: ' + err.message)
      console.error(err)
    } finally {
      setLoading(false)
    }
  }

  // ── Export CSV ─────────────────────────────────────────────────────────────
  const handleExport = () => {
    if (!generated?.length) return
    const csv = exportPlanCsv(generated, planDate, activeCityData?.airport_name?.slice(0, 3) || 'LHE')
    const filename = `ride-plan-${planDate}.csv`
    downloadCsv(filename, csv)
    toast.success('CSV downloaded — upload it to Ride Plan page')
  }

  const buffers = getBuffers(activeCityData)

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="page sp-page">
      <div className="sp-topbar">
        <h1 className="page-title"><Bot size={18} style={{ verticalAlign: 'middle', marginRight: 6 }}/>Smart Dispatch Planner</h1>
        <div className="sp-top-actions">
          {step !== 'upload' && (
            <button className="btn btn-sm" onClick={() => { setStep('upload'); setFlights([]); setGenerated(null) }}>
              <RefreshCw size={13}/> New Plan
            </button>
          )}
          {generated?.length > 0 && (
            <button className="btn btn-primary btn-sm" onClick={handleExport}>
              <Download size={13}/> Export Ride Plan CSV
            </button>
          )}
        </div>
      </div>

      {/* ── Step 1: Upload ─────────────────────────────────────────────────── */}
      {step === 'upload' && (
        <section className="sp-section">
          <h2 className="sp-section-title">Upload Duty Sheet</h2>

          <div className="sp-upload-row">
            <label className="field-label">Plan Date</label>
            <input type="date" className="field-input sp-date-input" value={planDate} onChange={(e) => setPlanDate(e.target.value)}/>
          </div>

          <div
            className={`sp-dropzone ${parsing ? 'sp-dropzone--loading' : ''}`}
            onDrop={onDrop}
            onDragOver={onDragOver}
            onClick={() => !parsing && fileRef.current?.click()}
          >
            {parsing ? (
              <span className="sp-dz-label">Parsing PDF…</span>
            ) : (
              <>
                <Upload size={32} className="sp-dz-icon"/>
                <span className="sp-dz-label">Drop duty sheet PDF here, or click to browse</span>
                <span className="sp-dz-hint">Aeroline / Fly Jinnah duty sheet (PDF)</span>
              </>
            )}
          </div>
          <input ref={fileRef} type="file" accept=".pdf" style={{ display: 'none' }} onChange={onFileChange}/>

          <div className="sp-or-row"><span>or</span></div>
          <button className="btn btn-sm" onClick={() => { setFlights([emptyFlight()]); loadRoster(activeCityId); setStep('flights') }}>
            <Plus size={13}/> Enter flights manually
          </button>
        </section>
      )}

      {/* ── Step 2: Flights table ──────────────────────────────────────────── */}
      {step !== 'upload' && (
        <section className="sp-section">
          <div className="sp-section-head">
            <h2 className="sp-section-title">Flights <span className="sp-count">({flights.length})</span></h2>
            <div className="sp-section-actions">
              <button className="btn btn-sm" onClick={() => fileRef.current?.click()}>
                <Upload size={13}/> Re-upload PDF
              </button>
              <input ref={fileRef} type="file" accept=".pdf" style={{ display: 'none' }} onChange={onFileChange}/>
              <button className="btn btn-sm" onClick={() => setFlights((f) => [...f, emptyFlight()])}>
                <Plus size={13}/> Add Row
              </button>
            </div>
          </div>

          <div className="sp-flights-wrap">
            <table className="sp-table sp-flights-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Flight No</th>
                  <th>From</th>
                  <th>To</th>
                  <th>ETD (LOC) <span className="sp-th-hint">for FROM=LHE</span></th>
                  <th>ETA (LOC) <span className="sp-th-hint">for TO=LHE</span></th>
                  <th>Crew</th>
                  <th/>
                </tr>
              </thead>
              <tbody>
                {flights.map((f, i) => (
                  <FlightRow
                    key={f.id}
                    flight={f}
                    idx={i}
                    roster={roster}
                    onChange={(updated) => setFlights((prev) => prev.map((r) => r.id === f.id ? updated : r))}
                    onRemove={() => setFlights((prev) => prev.filter((r) => r.id !== f.id))}
                  />
                ))}
              </tbody>
            </table>
          </div>

          {/* Buffers summary */}
          <div className="sp-buffers">
            <span className="sp-buf-label">Buffers (from Settings):</span>
            <span className="sp-buf-item">Check-in: <strong>{buffers.checkin} min</strong></span>
            <span className="sp-buf-item">Check-out: <strong>{buffers.checkout} min</strong></span>
            <span className="sp-buf-item">Deadhead: <strong>{buffers.deadhead} min</strong></span>
            <span className="sp-buf-item">Return Leg: <strong>{buffers.return_leg} min</strong></span>
            <span className="sp-buf-item">Crew Wait: <strong>{buffers.crew_wait} min</strong></span>
          </div>

          <button className="btn btn-primary" onClick={handleGenerate} disabled={loading || !flights.length}>
            {loading ? 'Generating…' : 'Generate Ride Plan'}
          </button>
        </section>
      )}

      {/* ── Step 3: Generated plan ─────────────────────────────────────────── */}
      {step === 'plan' && generated?.length > 0 && (
        <section className="sp-section">
          <div className="sp-section-head">
            <h2 className="sp-section-title">Generated Plan <span className="sp-count">({generated.length} groups)</span></h2>
            <button className="btn btn-primary btn-sm" onClick={handleExport}>
              <Download size={13}/> Export Ride Plan CSV
            </button>
          </div>

          <div className="sp-flights-wrap">
            <table className="sp-table sp-plan-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Block</th>
                  <th>Flight</th>
                  <th>Route</th>
                  <th>Crew</th>
                  <th>Start</th>
                  <th>End</th>
                  <th>KM est.</th>
                  <th>Vehicle</th>
                  <th/>
                </tr>
              </thead>
              <tbody>
                {generated.map((g, i) => <RideRow key={i} group={g} nth={i + 1}/>)}
              </tbody>
            </table>
          </div>

          <p className="sp-note">
            Click a row to see Deadhead / Return Leg details. Export CSV → upload to <strong>Ride Plan</strong> page → Follow each row to dispatch.
          </p>
        </section>
      )}
    </div>
  )
}

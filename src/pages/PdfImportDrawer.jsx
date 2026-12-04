import { useState, useRef, useCallback } from 'react'
import { X, Upload, FileText, ChevronRight, Trash2, Plus, AlertCircle, ChevronDown, ChevronUp, UserMinus } from 'lucide-react'
import { parseDutySheet } from '../lib/dutyParse'
import { parseExcelDutySheet } from '../lib/excelParse'
import './PdfImportDrawer.css'

// ── Editable cell ──────────────────────────────────────────────────────────────

function Cell({ value, onChange, type = 'text', placeholder, className = '' }) {
  return (
    <input
      className={`pid-cell-input ${className}`}
      type={type}
      value={value ?? ''}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

// ── Main drawer ───────────────────────────────────────────────────────────────

export default function PdfImportDrawer({ open, onClose, onProceed }) {
  const [step, setStep]                   = useState('upload')   // 'upload' | 'sheet'
  const [parsing, setParsing]             = useState(false)
  const [rows, setRows]                   = useState([])
  const [rawLines, setRawLines]           = useState([])
  const [error, setError]                 = useState(null)
  const [showRaw, setShowRaw]             = useState(false)
  const fileRef                           = useRef()

  const reset = () => {
    setStep('upload')
    setRows([])
    setRawLines([])
    setError(null)
    setParsing(false)
    setShowRaw(false)
  }

  const handleClose = () => { reset(); onClose() }

  // ── Parse file (PDF or Excel) ──────────────────────────────────────────────
  const handleFile = useCallback(async (file) => {
    const name = file?.name?.toLowerCase() ?? ''
    const isExcel = name.endsWith('.xlsx') || name.endsWith('.xls')
    const isPdf   = name.endsWith('.pdf')
    if (!isExcel && !isPdf) {
      setError('Please upload a PDF or Excel (.xlsx) file')
      return
    }
    setError(null)
    setParsing(true)
    try {
      const result = isExcel
        ? await parseExcelDutySheet(file)
        : await parseDutySheet(file)
      const { flights, rawLines: rl } = result
      setRawLines(rl)
      if (!flights.length) {
        setError('No flight rows detected. You can add rows manually below.')
        setRows([mkRow()])
      } else {
        setRows(flights.map(rowFromFlight))
      }
      setStep('sheet')
    } catch (err) {
      setError(`Could not read ${isExcel ? 'Excel' : 'PDF'}: ` + err.message)
      setRows([mkRow()])
      setStep('sheet')
    } finally {
      setParsing(false)
    }
  }, [])

  const onFileChange = (e) => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }
  const onDrop = useCallback((e) => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) handleFile(f) }, [handleFile])
  // also accept .xlsx drops
  const onDragOver = (e) => e.preventDefault()

  // ── Row helpers ────────────────────────────────────────────────────────────
  const updateRow = (idx, field, val) =>
    setRows((prev) => prev.map((r, i) => i === idx ? { ...r, [field]: val } : r))

  const updateCrewCell = (idx, val) =>
    setRows((prev) => prev.map((r, i) => i === idx ? { ...r, crewRaw: val } : r))

  const removeCrewTag = (rowIdx, crewIdx) =>
    setRows((prev) => prev.map((r, i) => {
      if (i !== rowIdx) return r
      const tags = parseCrewTags(r.crewRaw)
      tags.splice(crewIdx, 1)
      return { ...r, crewRaw: tags.join(', ') }
    }))

  const addRow = () => setRows((prev) => [...prev, mkRow()])

  const removeRow = (idx) => setRows((prev) => prev.filter((_, i) => i !== idx))

  // ── Proceed ────────────────────────────────────────────────────────────────
  const handleProceed = () => {
    const flights = rows
      .filter((r) => r.flightNo.trim() && r.from.trim() && r.to.trim())
      .map(rowToFlight)
    if (!flights.length) {
      setError('Add at least one flight row with Flight No, From, To, and time.')
      return
    }
    onProceed(flights)
    reset()
    onClose()
  }

  if (!open) return null

  return (
    <>
      <div className="pid-backdrop" onClick={handleClose}/>
      <aside className="pid-drawer">
        {/* Header */}
        <div className="pid-header">
          <div className="pid-header-left">
            <FileText size={16}/>
            <span className="pid-title">Import Duty Sheet</span>
          </div>
          <button className="pid-close" onClick={handleClose}><X size={16}/></button>
        </div>

        {/* Step indicator */}
        <div className="pid-steps">
          <span className={`pid-step ${step === 'upload' ? 'pid-step--active' : 'pid-step--done'}`}>1 · Upload</span>
          <ChevronRight size={12} className="pid-step-sep"/>
          <span className={`pid-step ${step === 'sheet' ? 'pid-step--active' : ''}`}>2 · Review &amp; Edit</span>
        </div>

        {/* Body */}
        <div className="pid-body">

          {/* ── Step 1: Upload ────────────────────────────────────────── */}
          {step === 'upload' && (
            <div className="pid-upload-wrap">
              {error && (
                <div className="pid-error"><AlertCircle size={14}/> {error}</div>
              )}
              <div
                className={`pid-dropzone ${parsing ? 'pid-dropzone--loading' : ''}`}
                onDrop={onDrop}
                onDragOver={onDragOver}
                onClick={() => !parsing && fileRef.current?.click()}
              >
                {parsing ? (
                  <span className="pid-dz-label">Parsing PDF…</span>
                ) : (
                  <>
                    <Upload size={40} className="pid-dz-icon"/>
                    <span className="pid-dz-label">Drop file here, or click to browse</span>
                    <span className="pid-dz-hint">Excel (.xlsx) or PDF — Aeroline / Fly Jinnah duty sheet</span>
                  </>
                )}
              </div>
              <input ref={fileRef} type="file" accept=".pdf,.xlsx,.xls" style={{ display: 'none' }} onChange={onFileChange}/>
            </div>
          )}

          {/* ── Step 2: Sheet review ──────────────────────────────────── */}
          {step === 'sheet' && (
            <div className="pid-sheet-wrap">
              {error && (
                <div className="pid-error"><AlertCircle size={14}/> {error}</div>
              )}

              <div className="pid-sheet-info">
                <span>
                  {rows.length} row{rows.length !== 1 ? 's' : ''} extracted — verify and edit before proceeding.
                </span>
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <button className="pid-link" onClick={() => setShowRaw((s) => !s)} style={{ display: 'flex', alignItems: 'center', gap: 3 }}>
                    {showRaw ? <ChevronUp size={12}/> : <ChevronDown size={12}/>} Raw text
                  </button>
                  <button className="pid-link" onClick={() => { reset() }}>Re-upload</button>
                </div>
              </div>

              {/* Spreadsheet table */}
              <div className="pid-sheet-scroll">
                <table className="pid-sheet-table">
                  <thead>
                    <tr>
                      <th className="pid-th-num">#</th>
                      <th>Flight No</th>
                      <th>From</th>
                      <th>To</th>
                      <th>ETD (LOC)</th>
                      <th>ETA (LOC)</th>
                      <th>Duty</th>
                      <th className="pid-th-crew">Crew <span className="pid-th-hint">(click × to remove)</span></th>
                      <th/>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, i) => (
                      <tr key={r.id} className={r.flightNo ? '' : 'pid-row-empty'}>
                        <td className="pid-td-num">{i + 1}</td>
                        <td><Cell value={r.flightNo} onChange={(v) => updateRow(i, 'flightNo', v.toUpperCase())} placeholder="9P841" className="pid-fw-flight"/></td>
                        <td><Cell value={r.from}     onChange={(v) => updateRow(i, 'from', v.toUpperCase())}     placeholder="LHE"   className="pid-fw-apt" maxLength={3}/></td>
                        <td><Cell value={r.to}       onChange={(v) => updateRow(i, 'to', v.toUpperCase())}       placeholder="KHI"   className="pid-fw-apt" maxLength={3}/></td>
                        <td><Cell value={r.etdLoc}   onChange={(v) => updateRow(i, 'etdLoc', v)}                 placeholder="HH:MM" type="time" className="pid-fw-time"/></td>
                        <td><Cell value={r.etaLoc}   onChange={(v) => updateRow(i, 'etaLoc', v)}                 placeholder="HH:MM" type="time" className="pid-fw-time"/></td>
                        <td><Cell value={r.dutyTime} onChange={(v) => updateRow(i, 'dutyTime', v)}               placeholder="HH:MM" type="time" className="pid-fw-time"/></td>
                        <td className="pid-td-crew">
                          <CrewTagsCell
                            crewRaw={r.crewRaw}
                            onRemove={(ci) => removeCrewTag(i, ci)}
                            onChange={(val) => updateCrewCell(i, val)}
                          />
                        </td>
                        <td>
                          <button className="pid-rm" onClick={() => removeRow(i)} title="Remove row"><Trash2 size={12}/></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <button className="pid-add-row" onClick={addRow}><Plus size={12}/> Add row</button>

              {/* Raw text debug */}
              {showRaw && rawLines.length > 0 && (
                <div className="pid-raw">
                  <p className="pid-raw-label">Raw extracted text (each line = one y-bucket):</p>
                  <pre className="pid-raw-pre">
                    {rawLines.slice(0, 80).map((line, i) => `${String(i).padStart(3,' ')}: ${line.join(' | ')}`).join('\n')}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        {step === 'sheet' && (
          <div className="pid-footer">
            <button className="btn" onClick={handleClose}>Cancel</button>
            <button className="btn btn-primary" onClick={handleProceed}>
              Use This Data <ChevronRight size={14}/>
            </button>
          </div>
        )}
      </aside>
    </>
  )
}

// ── Crew tags cell ────────────────────────────────────────────────────────────

const DESG_SET = new Set(['CP','FO','SO','CS','CC','CE','CA','FA','SE','FE','DH'])

function parseCrewTags(crewRaw) {
  if (!crewRaw) return []
  return crewRaw.split(/,|;/).map((s) => s.trim()).filter(Boolean)
}

function crewTagDesig(entry) {
  const first = entry.split(/\s+/)[0].toUpperCase()
  return DESG_SET.has(first) ? first : null
}

function CrewTagsCell({ crewRaw, onRemove, onChange }) {
  const [addVal, setAddVal] = useState('')
  const tags = parseCrewTags(crewRaw)

  const commitAdd = () => {
    const v = addVal.trim()
    if (!v) return
    const next = [...tags, v].join(', ')
    onChange(next)
    setAddVal('')
  }

  return (
    <div className="pid-crew-cell">
      {tags.length > 0 && (
        <div className="pid-crew-tags">
          {tags.map((t, ci) => {
            const desig = crewTagDesig(t)
            return (
              <span key={ci} className="pid-crew-tag">
                {desig && <span className="pid-crew-tag-desig">{desig}</span>}
                <span className="pid-crew-tag-name">{desig ? t.slice(desig.length).trim() : t}</span>
                <button className="pid-crew-tag-rm" onClick={() => onRemove(ci)} title="Remove crew member">
                  <X size={10}/>
                </button>
              </span>
            )
          })}
        </div>
      )}
      <div className="pid-crew-add">
        <input
          className="pid-cell-input pid-crew-add-input"
          value={addVal}
          placeholder={tags.length ? 'Add crew…' : 'FO Ali Raza…'}
          onChange={(e) => setAddVal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitAdd() } }}
        />
        {addVal.trim() && (
          <button className="pid-crew-add-btn" onClick={commitAdd} title="Add">
            <Plus size={11}/>
          </button>
        )}
      </div>
    </div>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────

let _uid = 0
function mkRow() {
  return { id: `pid_${++_uid}`, flightNo: '', from: 'LHE', to: '', etdLoc: '', etaLoc: '', dutyTime: '', crewRaw: '' }
}

function rowFromFlight(f) {
  const crewRaw = f.crew?.map((c) => {
    const desig = c.designation ? `${c.designation} ` : ''
    return `${desig}${c.name}`
  }).join(', ') ?? ''
  return {
    id: f.id ?? `pid_${++_uid}`,
    flightNo: f.flightNo ?? '',
    from:     f.from ?? '',
    to:       f.to ?? '',
    etdLoc:   f.etdLoc ?? '',
    etaLoc:   f.etaLoc ?? '',
    dutyTime: f.dutyTime ?? '',
    crewRaw,
  }
}

const DESG_CODES = new Set(['CP','FO','SO','CS','CC','CE','CA','FA','SE','FE','DH'])
function rowToFlight(r) {
  const crew = r.crewRaw
    .split(/,|;/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      // "CP Sebastien Michael" or "FO Mustafa" → extract designation prefix
      const parts = entry.split(/\s+/)
      if (parts.length >= 2 && DESG_CODES.has(parts[0].toUpperCase())) {
        return { name: parts.slice(1).join(' '), designation: parts[0].toUpperCase(), phone: null }
      }
      return { name: entry, phone: null }
    })
  return {
    id:       r.id,
    flightNo: r.flightNo.trim(),
    from:     r.from.trim(),
    to:       r.to.trim(),
    etdLoc:   r.etdLoc || null,
    etaLoc:   r.etaLoc || null,
    dutyTime: r.dutyTime || null,
    crew,
  }
}

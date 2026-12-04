// Excel duty sheet parser for Fly Jinnah / Aeroline format.
// Uses SheetJS (xlsx) for client-side .xlsx reading.
// Returns same shape as dutyParse: { flights, rawLines }
//   flights: [{ id, flightNo, aircraft, acReg, from, to, etdLoc, etaLoc, crew[] }]
//   crew: [{ name, designation, empNo, phone }]

import * as XLSX from 'xlsx'

// ── Cleaners ──────────────────────────────────────────────────────────────────

// Remove extra whitespace from any string value (OCR artifact: "1 1 :30" → "11:30")
function cleanStr(val) {
  if (val == null) return ''
  return String(val).replace(/\n/g, ' ').replace(/\s+/g, ' ').trim()
}

// Clean a time string: "01 :00" → "01:00", "1 1 :30" → "11:30"
function cleanTime(val) {
  if (!val && val !== 0) return null
  // Remove all whitespace then find HH:MM pattern
  const raw = String(val).replace(/\s/g, '')
  const m = raw.match(/(\d{1,2}):(\d{2})/)
  if (!m) return null
  return `${m[1].padStart(2, '0')}:${m[2]}`
}

// Clean a number-string that has OCR spaces: "31 1 502" → "311502"
function cleanNum(s) {
  return String(s).replace(/\s/g, '').trim()
}

// Normalize phone to E.164 or clean international format
function cleanPhone(val) {
  if (!val || val === '.' || val === '-') return null
  const raw = String(val).replace(/[\s\-().]/g, '').trim()
  if (raw.length < 7) return null
  if (raw.startsWith('03') && raw.length === 11) return '+92' + raw.slice(1)
  if (raw.startsWith('923') && raw.length === 12) return '+' + raw
  if (raw.startsWith('92') && raw.length === 12) return '+' + raw
  if (raw.startsWith('+')) return raw
  // International without + (e.g. "971585336837" = UAE)
  if (/^9[0-9]{10,13}$/.test(raw)) return '+' + raw
  if (/^7[0-9]{10,11}$/.test(raw)) return '+' + raw  // Russian/ex-Soviet +7
  if (/^3[0-9]{9,11}$/.test(raw)) return '+' + raw   // some int'l
  return raw
}

// ── Cell parsers ──────────────────────────────────────────────────────────────

// "9P740\n( A320-1 74Y)" → { flightNo: "9P740", aircraft: "A320-174Y" }
function parseFlightCell(cell) {
  if (!cell) return null
  const s = cleanStr(cell)
  // Split on newline or paren
  const lineBreak = s.match(/^([^\n(]+)[\n(]/)
  const flightRaw = lineBreak ? lineBreak[1] : s.split(/\s+/)[0]
  const flightNo = cleanNum(flightRaw).toUpperCase()

  // Aircraft type in parens
  const aircraftM = s.match(/\(([^)]+)\)/)
  const aircraft = aircraftM ? cleanNum(aircraftM[1]).replace(/-\s*/g, '-') : ''

  if (!flightNo || flightNo.length < 3) return null
  return { flightNo, aircraft }
}

// "ISB SHJ" → { from: "ISB", to: "SHJ" }
function parseFromTo(cell) {
  if (!cell) return { from: '', to: '' }
  const parts = cleanStr(cell).split(/\s+/)
  return { from: (parts[0] || '').toUpperCase(), to: (parts[1] || '').toUpperCase() }
}

const DESG = new Set(['CP','FO','SO','CS','CC','CE','CA','FA','SE','FE','DH'])
const QUAL_WORDS = new Set(['LVP','TRN','RHS','ETOP','TRAINEE','OBS','SEP','SIM','TRI','TRE','LINE'])

// "CP -(31 1 481) Sebastien Michael Cliquot LVP TRN ETOP"
// "FO (OBS) -(31 1 393) Oleksii GAPON LVP ETOP"
// Returns { name, designation, empNo } or null
function parseCrewCell(cell) {
  if (!cell) return null
  const s = cleanStr(cell)
  if (s.length < 2) return null

  // 1. Extract designation (first word must be a code)
  const firstWord = s.split(/\s+/)[0].toUpperCase()
  const designation = DESG.has(firstWord) ? firstWord : null

  // 2. Extract employee number from "-(31 1 481)" or "-(105945)"
  const empMatch = s.match(/-\s*\(\s*([\d\s]{4,10})\s*\)/)
  const empNo = empMatch ? cleanNum(empMatch[1]) : null

  // 3. Name = everything after -(empNo), trimmed, qualifiers removed from end
  let name = ''
  if (empMatch) {
    const afterEmpIdx = s.indexOf(empMatch[0]) + empMatch[0].length
    const rest = s.slice(afterEmpIdx).trim()
    // Remove trailing all-caps qual tokens like "LVP TRN RHS ETOP"
    const parts = rest.split(/\s+/)
    let endIdx = parts.length
    for (let i = parts.length - 1; i >= 0; i--) {
      if (QUAL_WORDS.has(parts[i].toUpperCase())) endIdx = i
      else break
    }
    name = parts.slice(0, endIdx).join(' ').trim()
  } else if (designation) {
    // No employee number — name is everything after designation
    name = s.slice(firstWord.length).replace(/^\s*\(OBS\)\s*/i, '').trim()
  } else {
    name = s
  }

  if (!name || name.length < 2) return null
  return { name, designation, empNo }
}

// ── International crew detection ──────────────────────────────────────────────

// Fly Jinnah employee number scheme:
//   Local / Pakistani crew  → emp# starts with '1'  (e.g. 105945, 110200)
//   International / expat crew → emp# starts with '3'  (e.g. 311502, 311393)
// International crew are expats based at hotels / the airport; they don't
// need ground transport, so we exclude them from the plan by default.
function isInternational(empNo) {
  if (!empNo) return false
  return String(empNo).trimStart().startsWith('3')
}

// ── Main entry point ──────────────────────────────────────────────────────────

// Parse an .xlsx duty sheet file (Fly Jinnah / Aeroline format).
//
// Actual column layout (0-indexed, confirmed from real file header row):
//   0 = FLIGHT NO   ("9P740\r\n( A320-174Y)")
//   1 = FROM TO     ("ISB SHJ")
//   2 = ETD (UTC)
//   3 = ETA (UTC)
//   4 = ETD (LOC)
//   5 = ETA (LOC)
//   6 = CREW MEMBERS
//
// A row is a flight header if col 0 is non-null.
// A row is a crew sub-row if col 0 is null but col 6 is non-null.
//
// Returns { flights, rawLines, skippedInternational }
export async function parseExcelDutySheet(file) {
  const buf = await file.arrayBuffer()
  const wb = XLSX.read(buf, { type: 'array' })
  const ws = wb.Sheets[wb.SheetNames[0]]
  const allRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null })

  const flights = []
  let current = null
  let skippedInternational = 0

  // Row 0 is the header row — skip it, start from row 1
  for (let ri = 1; ri < allRows.length; ri++) {
    const r = allRows[ri]
    if (!r || r.every((c) => c == null)) continue

    const flightCell = r[0]  // col A = FLIGHT NO

    if (flightCell != null) {
      // New flight block row
      const parsed = parseFlightCell(flightCell)
      if (!parsed) continue

      const { from, to } = parseFromTo(r[1])  // col B = FROM TO
      const etdLoc = cleanTime(r[4])            // col E = ETD (LOC)
      const etaLoc = cleanTime(r[5])            // col F = ETA (LOC)

      current = {
        id:       `f_${flights.length}`,
        flightNo: parsed.flightNo,
        aircraft: parsed.aircraft,
        from, to, etdLoc, etaLoc,
        crew: [],
      }
      flights.push(current)
    }

    // Crew member on this row (col G = CREW MEMBERS)
    const crewCell = r[6]
    if (crewCell != null && current) {
      const entry = parseCrewCell(crewCell)
      if (entry) {
        if (isInternational(entry.empNo)) {
          skippedInternational++
        } else {
          current.crew.push({ ...entry, phone: null })
        }
      }
    }
  }

  // Remove flight rows where all crew were international (no local crew left)
  const filteredFlights = flights.filter((f) => f.crew.length > 0)

  // rawLines: flat representation for the debug panel
  const rawLines = allRows.slice(1).map((r) =>
    (r || []).map((c) => (c != null ? String(c) : '')).filter(Boolean)
  )

  return { flights: filteredFlights, rawLines, skippedInternational }
}

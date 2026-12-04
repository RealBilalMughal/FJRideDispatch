// Duty sheet PDF parser – uses pdfjs-dist to extract text, then finds flight rows.
// Returns { flights, rawLines } where each flight has: flightNo, from, to,
// etdLoc, etaLoc, dutyTime, crew[{name,phone,designation,empNo}].
//
// Actual Fly Jinnah PDF format:
//   Flight No | (Aircraft) | From To | STD | ETD | STA | ETA | Designation -(EmpNo) Name | Phone
//   (each crew member is on its own sub-row; next flight starts a new flight-no token)

import * as pdfjsLib from 'pdfjs-dist'
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker

// Time: HH:MM (12h or 24h, with optional AM/PM)
const isTime = (s) => /^\d{1,2}:\d{2}(\s*(AM|PM))?$/i.test(s.trim())

// Airport: 3 uppercase letters, not a header word
const AIRPORT_SKIP = new Set(['ETD','ETA','LOC','MIN','MAX','FLT','TXT','EMP','STA','ACT','DEP','ARR'])
const isAirport = (s) => /^[A-Z]{3}$/.test(s.trim()) && !AIRPORT_SKIP.has(s.trim())

// Combined "LHE-KHI" or "LHE/KHI" route token
const isRoute = (s) => /^[A-Z]{3}[-/][A-Z]{3}$/.test(s.trim())

// Flight number: 2-10 chars, letters + digits, typical airline codes
// 9P841, PK301, EK301, QR504, etc.
const isFlightNo = (s) => {
  const t = s.trim()
  if (t.length < 3 || t.length > 10) return false
  if (!/[A-Za-z]/.test(t)) return false
  if (!/\d/.test(t)) return false
  // Must start with letter(s) or digits followed by letters (e.g. 9P)
  if (/^[^A-Z0-9]/i.test(t)) return false
  // Skip pure times
  if (isTime(t)) return false
  // Skip airport codes
  if (isAirport(t)) return false
  return true
}

// Phone: Pakistan (+92/03) or international (+971, +44, etc.)
const isPhone = (s) => {
  const d = s.replace(/[\s\-().]/g, '')
  return /^(\+92|03|92)\d{9,10}$/.test(d) || /^\+\d{10,14}$/.test(d) || /^9\d{11,12}$/.test(d)
}

function normalizePhone(s) {
  const d = s.replace(/[\s\-()]/g, '')
  if (d.startsWith('03')) return '+92' + d.slice(1)
  if (d.startsWith('923')) return '+' + d
  if (d.startsWith('9') && !d.startsWith('+') && d.length >= 11) return '+' + d
  return d
}

// Crew designation codes (aviation)
const CREW_DESIGNATIONS = new Set(['CP','FO','SO','CS','CC','CE','CA','FA','SE','FE','DH'])
const isDesignation = (s) => CREW_DESIGNATIONS.has(s.trim().toUpperCase())

function normalizeTime(s) {
  const t = s.trim()
  // Convert 12h to 24h
  const m = t.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i)
  if (m) {
    let h = parseInt(m[1], 10)
    const min = m[2]
    const ap = m[3].toUpperCase()
    if (ap === 'AM' && h === 12) h = 0
    if (ap === 'PM' && h !== 12) h += 12
    return `${String(h).padStart(2,'0')}:${min}`
  }
  // Already HH:MM
  if (/^\d{1,2}:\d{2}$/.test(t)) {
    const [h, mi] = t.split(':')
    return `${String(parseInt(h,10)).padStart(2,'0')}:${mi}`
  }
  return t
}

// Extract all text items from a PDF with their (x, y, text) coordinates
async function extractPdfItems(file) {
  const buf = await file.arrayBuffer()
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise
  const allItems = []   // { text, x, y, page }

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p)
    const content = await page.getTextContent()
    for (const item of content.items) {
      const text = item.str?.trim()
      if (!text) continue
      allItems.push({ text, x: item.transform[4], y: item.transform[5], page: p })
    }
  }
  return allItems
}

// Group items into visual lines using 8px y-buckets (larger bucket = handles
// multi-line cells where tokens in the same row sit at slightly different y).
function groupIntoLines(items) {
  const byY = new Map()
  for (const item of items) {
    const bucket = Math.round(item.y / 8) * 8
    if (!byY.has(bucket)) byY.set(bucket, [])
    byY.get(bucket).push(item)
  }
  return [...byY.entries()]
    .sort((a, b) => b[0] - a[0])                             // top → bottom
    .map(([, its]) => its.sort((a, b) => a.x - b.x).map((i) => i.text))
}

// Extract lines of text from a PDF file (kept for rawLines display)
export async function extractPdfLines(file) {
  const items = await extractPdfItems(file)
  return groupIntoLines(items)
}

// Parse a SINGLE crew member's tokens in the format:
//   "CP -(311481) Sebastien Michael Cliquot LVP TRN ETOP +971585336837"
// or the older format: "107386 Muhammad Ali (CC) +923001234567"
// Returns { name, phone, designation, empNo } or null
function parseCrewEntry(tokens) {
  let designation = null
  let empNo = null
  let phone = null
  const nameParts = []

  let prevTok = null
  for (const tok of tokens) {
    const t = tok.trim()
    if (!t) continue

    // Phone number
    if (isPhone(t)) {
      phone = normalizePhone(t)
      prevTok = t
      continue
    }

    // Standalone "-" before employee number (PDF tokenizes "-(311481)" as "-" + "(311481)")
    if (t === '-') { prevTok = t; continue }

    // Employee number: "-(311481)" whole, "(311481)" after a "-", or bare "311481"
    if (/^-?\(?\d{4,8}\)?$/.test(t) || (prevTok === '-' && /^\(?\d{4,8}\)?$/.test(t))) {
      empNo = t.replace(/[^0-9]/g, '')
      prevTok = t
      continue
    }

    // Designation as first meaningful token (CP, FO, CS, CC, etc.)
    if (!designation && isDesignation(t)) {
      designation = t.toUpperCase()
      continue
    }

    // Skip aircraft type like (A320-174Y) or qualifiers in parens like (OBS)
    if (/^\(.*\)$/.test(t)) continue

    // Skip pure training/qual codes that follow the name (all-caps short words like LVP, TRN, ETOP)
    // only skip if we already have at least one name part that looks like a real name
    if (nameParts.length >= 2 && /^[A-Z]{2,5}$/.test(t) && !isAirport(t)) continue

    // Skip common qualifiers that appear as separate tokens
    if (['TRAINEE','OBS','TRN','ETOP','LVP','SEP'].includes(t.toUpperCase())) { prevTok = t; continue }

    nameParts.push(tok.trim())
    prevTok = t
  }

  const name = nameParts.join(' ').trim()
  if (!name || name.length < 2) return null
  return { name, phone, designation, empNo }
}

// Parse a pool of tokens containing ONE OR MORE crew members (old comma-separated format)
// Also handles single-crew-per-token-group from the new format
function parseCrew(tokens) {
  // If tokens contain designation codes, parse as single entry
  const hasDesig = tokens.some((t) => isDesignation(t.trim()))
  if (hasDesig) {
    const entry = parseCrewEntry(tokens)
    return entry ? [entry] : []
  }

  // Legacy: comma/semicolon-separated multiple crew
  const entries = []
  let cur = []
  for (const tok of tokens) {
    if (tok === ',' || tok === ';') {
      if (cur.length) {
        const e = parseCrewEntry(cur)
        if (e) entries.push(e)
      }
      cur = []
    } else {
      cur.push(tok)
    }
  }
  if (cur.length) {
    const e = parseCrewEntry(cur)
    if (e) entries.push(e)
  }
  return entries
}

// Try to identify where the column headers are in this PDF
function detectHeaders(lines) {
  for (let i = 0; i < Math.min(lines.length, 30); i++) {
    const joined = lines[i].join(' ').toLowerCase()
    if ((joined.includes('flight') || joined.includes('flt')) &&
        (joined.includes('etd') || joined.includes('from') || joined.includes('dep'))) {
      return { headerIdx: i, tokens: lines[i] }
    }
  }
  return null
}

// Map column header positions to field names
function mapColumns(headerTokens) {
  const cols = {}
  headerTokens.forEach((tok, i) => {
    const t = tok.toLowerCase().replace(/[\s()]/g, '')
    if (t.includes('flight') || t.includes('flt') || t === 'flightno') cols.flightNo = i
    else if (t === 'from' || t === 'dep' || t === 'orig') cols.from = i
    else if (t === 'to' || t === 'arr' || t === 'dest') cols.to = i
    else if (t.includes('etd')) cols.etdLoc = i
    else if (t.includes('eta')) cols.etaLoc = i
    else if (t.includes('duty')) cols.dutyTime = i
    else if (t.includes('crew') || t.includes('name') || t.includes('emp')) cols.crew = i
    else if (t.includes('contact') || t.includes('phone') || t.includes('mob')) cols.phone = i
  })
  return cols
}

// Extract the flight header info (airports + times) from the first line's tokens
function extractFlightHeader(flightNo, tokens) {
  const upper = tokens.map((t) => t.trim())

  // Combined route e.g. "LHE-KHI"
  let from = null, to = null
  const routeIdx = upper.findIndex((t) => isRoute(t.toUpperCase()))
  if (routeIdx !== -1) {
    const parts = upper[routeIdx].toUpperCase().split(/[-/]/)
    from = parts[0]; to = parts[1]
  } else {
    const airports = upper.map((t) => t.toUpperCase()).filter((t) => isAirport(t))
    if (airports.length >= 2) { from = airports[0]; to = airports[1] }
    else if (airports.length === 1) { from = airports[0] }
  }

  const times = upper.filter((t) => isTime(t)).map(normalizeTime)
  if (!times.length) return null
  if (!from) return null

  // 4-column format: STD | ETD | STA | ETA  → we want ETD (index 1) and ETA (index 3)
  // 2-column format: ETD | ETA → index 0 and 1
  let etdLoc, etaLoc, dutyTime
  if (times.length >= 4) {
    etdLoc   = times[1]   // ETD (LOC)
    etaLoc   = times[3]   // ETA (LOC)
    dutyTime = null
  } else if (times.length >= 2) {
    etdLoc   = times[0]
    etaLoc   = times[1]
    dutyTime = times[2] ?? null
  } else {
    etdLoc   = times[0]
    etaLoc   = null
    dutyTime = null
  }

  return { from, to: to ?? '', etdLoc, etaLoc, dutyTime }
}

// Parse a single crew line: returns { name, phone, designation, empNo } or null
// A crew line has a designation code (CP/FO/CS/CC) as first real token
function parseCrewLine(lineTokens) {
  const t = lineTokens.map((s) => s.trim()).filter(Boolean)
  if (!t.length) return null
  // First real token should be a designation OR line contains one
  const hasDesig = t.some((s) => isDesignation(s))
  if (!hasDesig) return null
  return parseCrewEntry(t)
}

// Main entry point: parse a PDF duty sheet file
//
// Strategy for the actual Fly Jinnah format:
//   - Each flight block starts with a line containing a flight number token
//   - That line also has: aircraft type (in parens), two airport codes, 4 time values
//   - Below that line: one sub-line per crew member (designation -(empNo) name ... phone)
//   - The block ends when the next flight number appears
//
// Fallback: if no crew designation codes are found in sub-lines, we try
// the old pooling approach (collect tokens from surrounding lines).
//
// Returns { flights: [{id, flightNo, from, to, etdLoc, etaLoc, dutyTime, crew[]}],
//           rawLines: string[][] }
export async function parseDutySheet(file) {
  const rawLines = await extractPdfLines(file)
  const headerInfo = detectHeaders(rawLines)
  const startIdx = headerInfo ? headerInfo.headerIdx + 1 : 0

  const flights = []

  // Build an index of which lines contain a flight number
  const flightLineIdx = []
  for (let i = startIdx; i < rawLines.length; i++) {
    if (rawLines[i].some((t) => isFlightNo(t.toUpperCase()))) {
      flightLineIdx.push(i)
    }
  }

  // For each flight-number line, collect from that line to just before the next flight-number line
  for (let fi = 0; fi < flightLineIdx.length; fi++) {
    const lineIdx = flightLineIdx[fi]
    const nextFlightIdx = flightLineIdx[fi + 1] ?? rawLines.length

    const headerLine = rawLines[lineIdx]
    const flightToken = headerLine.find((t) => isFlightNo(t.toUpperCase()))
    if (!flightToken) continue
    const flightNo = flightToken.toUpperCase()

    // Pool the header line tokens (may span 1-2 lines if aircraft type is on next y-bucket)
    // Look ahead up to 2 lines for the aircraft-type parens + airports + times
    let headerEnd = lineIdx
    const headerPool = [...headerLine]
    for (let j = lineIdx + 1; j < Math.min(lineIdx + 3, nextFlightIdx); j++) {
      const jLine = rawLines[j]
      // If this line contains a crew designation or a phone, it's the first crew line — stop
      if (jLine.some((t) => isDesignation(t.trim()))) break
      if (jLine.some((t) => isPhone(t))) break
      headerPool.push(...jLine)
      headerEnd = j
    }

    const header = extractFlightHeader(flightNo, headerPool)
    if (!header) continue
    if (header.from && header.to && header.from === header.to) continue

    // Collect crew from sub-lines (headerEnd+1 to nextFlightIdx-1)
    const crew = []
    for (let j = headerEnd + 1; j < nextFlightIdx; j++) {
      const crewLine = rawLines[j]
      const entry = parseCrewLine(crewLine)
      if (entry) crew.push(entry)
    }

    // Fallback: if no crew from sub-lines, try pooling all tokens (old strategy)
    if (!crew.length) {
      const allTokens = rawLines.slice(lineIdx, nextFlightIdx).flat()
      const crewTokens = allTokens.filter((t) => {
        const tu = t.trim().toUpperCase()
        if (isFlightNo(tu)) return false
        if (isAirport(tu)) return false
        if (isRoute(tu)) return false
        if (isTime(t)) return false
        if (/^\(.*\)$/.test(t.trim())) return false
        if (/^\d{1,4}$/.test(t.trim())) return false
        if (t.trim().length <= 1) return false
        return true
      })
      const fallback = parseCrew(crewTokens)
      crew.push(...fallback)
    }

    flights.push({ id: `f_${flights.length}`, flightNo, ...header, crew })
  }

  return { flights, rawLines }
}

// Build an empty flight row (for manual entry)
export function emptyFlight() {
  return {
    id: `f_new_${Date.now()}`,
    flightNo: '',
    from: 'LHE',
    to: '',
    etdLoc: '',
    etaLoc: '',
    dutyTime: '',
    crew: [],
  }
}

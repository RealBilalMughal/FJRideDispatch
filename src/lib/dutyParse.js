// Duty sheet PDF parser – uses pdfjs-dist to extract text, then finds flight rows.
// Returns { flights, rawLines } where each flight has: flightNo, from, to,
// etdLoc, etaLoc, dutyTime, crew[{name,phone}].
//
// PDF structure expected (Aeroline / Fly Jinnah duty sheet):
//   Flight No | From | To | ETD (LOC) | ETA (LOC) | Duty | Crew Name | Contact

import * as pdfjsLib from 'pdfjs-dist'
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker

const isTime = (s) => /^\d{1,2}:\d{2}$/.test(s)
const isAirport = (s) => /^[A-Z]{3}$/.test(s) && !['ETD','ETA','LOC','MIN','MAX'].includes(s)
const isFlightNo = (s) => /^[A-Z0-9]{4,8}$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)
const isPhone = (s) => /^(\+92|03)\d{9,10}$/.test(s.replace(/[\s-]/g,''))

function normalizePhone(s) {
  const d = s.replace(/[\s\-()]/g, '')
  if (d.startsWith('03')) return '+92' + d.slice(1)
  return d
}

// Extract lines of text from a PDF file
// Each line = array of token strings, sorted left→right
export async function extractPdfLines(file) {
  const buf = await file.arrayBuffer()
  const pdf = await pdfjsLib.getDocument({ data: buf }).promise
  const allLines = []

  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p)
    const content = await page.getTextContent()

    // Bucket items by y-coordinate (rounded to 4px buckets = same visual line)
    const byY = new Map()
    for (const item of content.items) {
      const text = item.str?.trim()
      if (!text) continue
      const y = Math.round(item.transform[5] / 4) * 4
      if (!byY.has(y)) byY.set(y, [])
      byY.get(y).push({ text, x: item.transform[4] })
    }

    // Sort lines top→bottom, tokens left→right
    ;[...byY.entries()]
      .sort((a, b) => b[0] - a[0])
      .forEach(([, items]) =>
        allLines.push(items.sort((a, b) => a.x - b.x).map((i) => i.text))
      )
  }
  return allLines
}

// Split a raw crew cell "107386 Muhammad Ali (CC), 107807 Sara (FA)" into entries
// Also handles plain "Name +923001234567" format used in contact sheets
function parseCrew(tokens) {
  const entries = []
  let cur = { name: '', phone: null }

  for (const tok of tokens) {
    if (isPhone(tok)) {
      cur.phone = normalizePhone(tok)
      if (cur.name) {
        entries.push({ name: cur.name.trim(), phone: cur.phone })
        cur = { name: '', phone: null }
      }
    } else if (tok === ',' || tok === ';') {
      if (cur.name) entries.push({ name: cur.name.trim(), phone: cur.phone })
      cur = { name: '', phone: null }
    } else {
      cur.name += (cur.name ? ' ' : '') + tok
    }
  }
  if (cur.name) entries.push({ name: cur.name.trim(), phone: cur.phone })
  return entries.filter((e) => e.name.length > 2)
}

// Try to identify where the column headers are in this PDF
function detectHeaders(lines) {
  for (let i = 0; i < Math.min(lines.length, 20); i++) {
    const joined = lines[i].join(' ').toLowerCase()
    if ((joined.includes('flight') || joined.includes('flt')) && joined.includes('etd')) {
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
    if (t.includes('flight') || t.includes('flt')) cols.flightNo = i
    else if (t === 'from') cols.from = i
    else if (t === 'to') cols.to = i
    else if (t.includes('etd')) cols.etdLoc = i
    else if (t.includes('eta')) cols.etaLoc = i
    else if (t.includes('duty')) cols.dutyTime = i
    else if (t.includes('crew') || t.includes('name') || t.includes('emp')) cols.crew = i
    else if (t.includes('contact') || t.includes('phone') || t.includes('mob')) cols.phone = i
  })
  return cols
}

// Parse a single line of tokens as a flight row
function parseFlightLine(tokens) {
  const flightIdx = tokens.findIndex((t) => isFlightNo(t))
  if (flightIdx === -1) return null

  const airports = tokens.filter((t) => isAirport(t))
  if (airports.length < 2) return null

  const times = tokens.filter((t) => isTime(t))
  if (!times.length) return null

  const flightNo = tokens[flightIdx]
  const [from, to] = airports
  const etdLoc = times[0] ?? null
  const etaLoc = times[1] ?? null
  const dutyTime = times[2] ?? null

  // Crew tokens = everything that's not flight/airport/time/number
  const usedSet = new Set([flightNo, from, to, ...times])
  const crewTokens = tokens.filter(
    (t) => !usedSet.has(t) && !/^\d{1,4}$/.test(t) && t.length > 1
  )

  const crew = parseCrew(crewTokens)

  return { flightNo, from, to, etdLoc, etaLoc, dutyTime, crew }
}

// Main entry point: parse a PDF duty sheet file
// Returns { flights: [{id, flightNo, from, to, etdLoc, etaLoc, dutyTime, crew[]}],
//           rawLines: string[][] }
export async function parseDutySheet(file) {
  const rawLines = await extractPdfLines(file)
  const headerInfo = detectHeaders(rawLines)
  const startIdx = headerInfo ? headerInfo.headerIdx + 1 : 0

  const flights = []
  for (let i = startIdx; i < rawLines.length; i++) {
    const parsed = parseFlightLine(rawLines[i])
    if (!parsed) continue
    flights.push({ id: `f_${flights.length}`, ...parsed })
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

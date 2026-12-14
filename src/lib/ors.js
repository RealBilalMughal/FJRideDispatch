// OpenRouteService - road distance / duration / geometry for a ride's route.
// Falls back to null (the UI then shows "—" / a straight-line preview) when no
// key is available or the call fails.
//
// Key resolution order (both checked on first call, then cached):
//   1. Active row in public.ors_api_keys (managed via Settings → ORS API Keys)
//   2. VITE_ORS_API_KEY env var (legacy / local fallback)
//
// All ORS calls go through the `ors-route` Supabase Edge Function (server-side
// proxy + key management + usage tracking + 429 auto-switch).

import { supabase } from './supabase'

// ── Key availability check (cached per session) ───────────────────────────
// true  = edge function has a key (DB or env)
// false = definitely no key
// null  = not yet checked
let _orsReady = import.meta.env.VITE_ORS_API_KEY ? true : null
let _checking = null   // in-flight Promise

async function isOrsReady() {
  if (_orsReady !== null) return _orsReady
  if (_checking) return _checking
  _checking = (async () => {
    try {
      const { count } = await supabase
        .from('ors_api_keys')
        .select('id', { count: 'exact', head: true })
        .eq('is_active', true)
      _orsReady = (count ?? 0) > 0
    } catch {
      _orsReady = false
    }
    _checking = null
    return _orsReady
  })()
  return _checking
}

// Call this after adding/switching keys in the Settings panel so the next ORS
// call re-checks availability without a full page reload.
export function invalidateOrsKeyCache() {
  _orsReady = import.meta.env.VITE_ORS_API_KEY ? true : null
  _checking = null
  routeCache.clear()
}

// ── Route cache ───────────────────────────────────────────────────────────
// Same ordered coordinate list only ever hits ORS once per page load.
// In-flight requests are shared; failures are NOT cached (allow retry).
const routeCache = new Map()
const coordKey = (coords) => coords.map((c) => `${c[0].toFixed(5)},${c[1].toFixed(5)}`).join(';')

async function fetchRoute(clean, { strict = false } = {}) {
  try {
    const { data, error } = await supabase.functions.invoke('ors-route', {
      body: {
        coordinates: clean,
        preference: 'fastest',
      },
    })
    if (error) {
      console.error('[ORS] edge function error:', error)
      let detail = error.message || 'Edge Function request failed'
      const context = error.context
      if (context && typeof context.clone === 'function') {
        const payload = await context.clone().json().catch(() => null)
        detail = payload?.error?.message || payload?.message || payload?.error || detail
        if (typeof detail !== 'string') detail = JSON.stringify(detail)
      }
      const failure = new Error(`ORS directions request failed: ${detail}`)
      if (strict) throw failure
      return null
    }
    const feat = data?.features?.[0]
    const sum = feat?.properties?.summary
    if (!sum) {
      console.error('[ORS] Unexpected response shape:', data)
      if (strict) throw new Error(`ORS returned no route geometry: ${data?.error?.message || data?.message || 'unexpected response'}`)
      return null
    }
    const line = (feat.geometry?.coordinates || []).map(([lng, lat]) => [lat, lng])
    return {
      distanceKm: Math.round((sum.distance / 1000) * 100) / 100,
      durationMin: Math.round(sum.duration / 60),
      line,
    }
  } catch (e) {
    console.error('[ORS] fetch error:', e)
    if (strict) throw e
    return null
  }
}

// coords: [[lng, lat], ...] in visiting order (>= 2 points, all finite).
// -> { distanceKm, durationMin, line: [[lat, lng], ...] } | null
export async function routeInfo(coords, { strict = false } = {}) {
  const clean = (coords || []).filter(
    (c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]),
  )
  if (clean.length < 2) return null
  if (!(await isOrsReady())) {
    if (strict) throw new Error('No active ORS API key is available for road geometry.')
    return null
  }
  const key = coordKey(clean)
  if (routeCache.has(key)) return routeCache.get(key)
  const p = fetchRoute(clean, { strict })
  routeCache.set(key, p)
  try {
    const result = await p
    if (result == null) routeCache.delete(key)
    else routeCache.set(key, result)
    return result
  } catch (error) {
    routeCache.delete(key)
    throw error
  }
}

// Travel-time + distance matrix for a list of locations (one ORS call).
// locations: [{lat, lng}, ...] — first entry is treated as the airport (index 0).
// Returns { durations: seconds[][], distances: km[][] } or null on failure.
export async function travelMatrix(locations) {
  const valid = (locations || []).filter(
    (l) => Number.isFinite(l?.lat) && Number.isFinite(l?.lng),
  )
  if (valid.length < 2) return null
  if (!(await isOrsReady())) return null
  try {
    const { data, error } = await supabase.functions.invoke('ors-route', {
      body: {
        type: 'matrix',
        locations: valid.map((l) => [l.lng, l.lat]),
        metrics: ['duration', 'distance'],
        units: 'km',
      },
    })
    if (error || !data?.durations) {
      console.warn('[ORS matrix] failed:', error || 'no durations in response')
      return null
    }
    return { durations: data.durations, distances: data.distances }
  } catch (e) {
    console.warn('[ORS matrix] exception:', e)
    return null
  }
}

// Reorder the crew stops for the shortest total drive (ORS optimization / Vroom).
// `crewCoords`: [{ id, lat, lng }] ; `airport`: { lat, lng }.
// pickup  -> vehicle ends at the airport ; dropoff -> vehicle starts at it.
// Returns the reordered array of crew ids, or null (unchanged / can't optimise).
export async function optimizeCrewOrder(block, crewCoords, airport) {
  const cc = (crewCoords || []).filter((c) => Number.isFinite(c.lat) && Number.isFinite(c.lng))
  if (!(await isOrsReady()) || cc.length < 3 || !Number.isFinite(airport?.lat)) return null
  if (block !== 'pickup' && block !== 'dropoff') return null
  const vehicle = { id: 1, profile: 'driving-car' }
  if (block === 'pickup') vehicle.end = [airport.lng, airport.lat]
  else vehicle.start = [airport.lng, airport.lat]
  try {
    const { data, error } = await supabase.functions.invoke('ors-optimize', {
      body: {
        jobs: cc.map((c, i) => ({ id: i + 1, location: [c.lng, c.lat] })),
        vehicles: [vehicle],
      },
    })
    if (error || !data) return null
    const steps = (data?.routes?.[0]?.steps || []).filter((s) => s.type === 'job')
    if (steps.length !== cc.length) return null
    return steps.map((s) => cc[s.id - 1].id)
  } catch {
    return null
  }
}

// Google Maps directions URL for an ordered list of {seq, lat, lng}. No key.
export function gmapsRoute(points) {
  const pts = [...(points || [])]
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  if (pts.length < 2) return null
  const o = pts[0]
  const d = pts[pts.length - 1]
  const mid = pts
    .slice(1, -1)
    .map((p) => `${p.lat},${p.lng}`)
    .join('|')
  let url = `https://www.google.com/maps/dir/?api=1&origin=${o.lat},${o.lng}&destination=${d.lat},${d.lng}&travelmode=driving`
  if (mid) url += `&waypoints=${encodeURIComponent(mid)}`
  return url
}

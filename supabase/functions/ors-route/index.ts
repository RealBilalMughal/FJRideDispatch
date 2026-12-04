// supabase/functions/ors-route/index.ts
//
// Server-side proxy for OpenRouteService directions.
// Key priority: active row in ors_api_keys table → ORS_API_KEY secret fallback.
// Tracks daily usage per key; auto-switches to next key on 429.
//
// Deploy: supabase functions deploy ors-route --no-verify-jwt --use-api

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })

// ── Supabase REST helpers (service_role, bypasses RLS) ─────────────────────
const SB_URL = Deno.env.get('SUPABASE_URL') ?? ''
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''

async function dbGet(path: string): Promise<unknown> {
  const r = await fetch(`${SB_URL}/rest/v1${path}`, {
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` },
  })
  return r.json()
}

async function dbRpc(fn: string, body: Record<string, unknown>): Promise<unknown> {
  const r = await fetch(`${SB_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return r.json()
}

// ── Key management ─────────────────────────────────────────────────────────
interface OrsKey { id: string; api_key: string }

async function getActiveKey(): Promise<OrsKey | null> {
  if (!SB_URL || !SB_KEY) return null
  try {
    const rows = await dbGet('/ors_api_keys?is_active=eq.true&select=id,api_key&limit=1') as OrsKey[]
    return Array.isArray(rows) && rows.length ? rows[0] : null
  } catch { return null }
}

async function switchKey(exhaustedId: string): Promise<OrsKey | null> {
  try {
    const nextId = await dbRpc('ors_key_switch', { exhausted_id: exhaustedId }) as string | null
    if (!nextId) return null
    const rows = await dbGet(`/ors_api_keys?id=eq.${nextId}&select=id,api_key&limit=1`) as OrsKey[]
    return Array.isArray(rows) && rows.length ? rows[0] : null
  } catch { return null }
}

function incrementUsage(keyId: string) {
  // Fire-and-forget: don't block the response
  dbRpc('ors_key_inc', { key_id: keyId }).catch(() => {})
}

// ── ORS call ──────────────────────────────────────────────────────────────
async function callOrs(apiKey: string, body: unknown) {
  const r = await fetch(
    'https://api.openrouteservice.org/v2/directions/driving-car/geojson',
    {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const text = await r.text()
  let data: unknown
  try { data = JSON.parse(text) } catch { data = { raw: text } }
  return { ok: r.ok, status: r.status, data }
}

// ── Main handler ──────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  let body: unknown
  try { body = await req.json() } catch { return json({ error: 'invalid JSON body' }, 400) }

  // Resolve key: DB active key → env secret fallback
  let dbKey = await getActiveKey()
  const envKey = Deno.env.get('ORS_API_KEY')
  const keyStr = dbKey?.api_key ?? envKey

  if (!keyStr) return json({ error: 'No ORS API key configured' }, 500)

  let result = await callOrs(keyStr, body)

  // On 429 with a DB key: switch to next key and retry once
  if (result.status === 429 && dbKey) {
    console.warn(`[ors-route] 429 on key ${dbKey.id} — switching`)
    const nextKey = await switchKey(dbKey.id)
    if (nextKey) {
      dbKey = nextKey
      result = await callOrs(nextKey.api_key, body)
    }
  }

  // Track usage on success (non-blocking)
  if (result.ok && dbKey) incrementUsage(dbKey.id)

  if (!result.ok) {
    console.error('[ors-route] ORS error', result.status, JSON.stringify(result.data))
    return json(result.data, result.status)
  }

  return json(result.data)
})

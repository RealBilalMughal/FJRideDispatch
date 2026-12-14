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
  } catch (_e) { return null }
}

async function switchKey(exhaustedId: string): Promise<OrsKey | null> {
  try {
    const nextId = await dbRpc('ors_key_switch', { exhausted_id: exhaustedId }) as string | null
    if (!nextId) return null
    const rows = await dbGet(`/ors_api_keys?id=eq.${nextId}&select=id,api_key&limit=1`) as OrsKey[]
    return Array.isArray(rows) && rows.length ? rows[0] : null
  } catch (_e) { return null }
}

function incrementUsage(keyId: string) {
  dbRpc('ors_key_inc', { key_id: keyId }).catch((_e) => {})
}

// ── ORS calls ─────────────────────────────────────────────────────────────
const ORS_BASE_URL = 'https://api.heigit.org/openrouteservice/v2'

async function callOrs(apiKey: string, body: unknown) {
  const r = await fetch(
    `${ORS_BASE_URL}/directions/driving-car/geojson`,
    {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const text = await r.text()
  let data: unknown
  try { data = JSON.parse(text) } catch (_e) { data = { raw: text } }
  return { ok: r.ok, status: r.status, data }
}

async function callOrsMatrix(apiKey: string, body: unknown) {
  const r = await fetch(
    `${ORS_BASE_URL}/matrix/driving-car`,
    {
      method: 'POST',
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  )
  const text = await r.text()
  let data: unknown
  try { data = JSON.parse(text) } catch (_e) { data = { raw: text } }
  return { ok: r.ok, status: r.status, data }
}

// ── Main handler ──────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  const bodyJson = await req.json().catch(() => null)
  if (!bodyJson || typeof bodyJson !== 'object' || Array.isArray(bodyJson)) {
    return json({ error: 'invalid JSON body' }, 400)
  }
  const body = bodyJson as Record<string, unknown>

  const isMatrix = body['type'] === 'matrix'

  // Resolve key: DB active key → env secret fallback
  let dbKey = await getActiveKey()
  const envKey = Deno.env.get('ORS_API_KEY')
  const keyStr = dbKey?.api_key ?? envKey

  if (!keyStr) return json({ error: 'No ORS API key configured' }, 500)

  // Strip internal fields and the legacy `radiuses` option. The configured
  // ORS endpoint rejects `radiuses` with error 6011, so let ORS use its normal
  // coordinate snapping instead of failing every Directions request.
  const orsBody: Record<string, unknown> = {}
  for (const k of Object.keys(body)) {
    if (k !== 'type' && k !== 'radiuses') orsBody[k] = body[k]
  }

  const call = isMatrix ? callOrsMatrix : callOrs
  let result = await call(keyStr, orsBody)

  // On 429 with a DB key: switch to next key and retry once
  if (result.status === 429 && dbKey) {
    console.warn(`[ors-route] 429 on key ${dbKey.id} — switching`)
    const nextKey = await switchKey(dbKey.id)
    if (nextKey) {
      dbKey = nextKey
      result = await call(nextKey.api_key, orsBody)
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

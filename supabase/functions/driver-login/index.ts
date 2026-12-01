// supabase/functions/driver-login/index.ts
// PIN-based login for drivers on the odometer page.
// verify_jwt = OFF — called from the public /driver-login page.
//
// POST { vehicle_no: string, pin: "XXXX" }
// → verifies PIN against vehicles.driver_pin (service_role, cannot be faked)
//   then signs in as {vehicle_id}@drv.fjride / pin and returns the session.

import { createClient } from 'jsr:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const ANON_KEY      = Deno.env.get('SUPABASE_ANON_KEY')!

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json' },
  })
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS })

  let body: { vehicle_no?: string; pin?: string }
  try { body = await req.json() } catch { return json({ error: 'invalid JSON' }, 400) }

  const vehicleNo = (body.vehicle_no ?? '').trim()
  const pin = (body.pin ?? '').trim()

  if (!vehicleNo || !pin) return json({ error: 'vehicle_no and pin required' }, 400)

  // 1. Verify vehicle + PIN using service role (cannot be bypassed from client)
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const { data: vehicle, error: vErr } = await admin
    .from('vehicles')
    .select('id, vehicle_no, driver_pin, is_active')
    .ilike('vehicle_no', vehicleNo)
    .eq('is_active', true)
    .maybeSingle()

  if (vErr || !vehicle || !vehicle.driver_pin || vehicle.driver_pin !== pin) {
    return json({ error: 'Invalid vehicle number or PIN' }, 401)
  }

  // 2. Sign in as {vehicle_id}@drv.fjride with PIN as password (anon client)
  // PIN is padded the same way vehicle-pin EF stores it
  const anon = createClient(SUPABASE_URL, ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  const email = `${vehicle.id}@drv.fjride`
  const { data: authData, error: authErr } = await anon.auth.signInWithPassword({
    email,
    password: pin + 'FJrd',
  })

  if (authErr || !authData?.session) {
    return json({ error: 'Authentication failed — PIN may not be activated yet' }, 401)
  }

  return json({
    session: authData.session,
    vehicle_no: vehicle.vehicle_no,
  })
})

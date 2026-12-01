// supabase/functions/vehicle-pin/index.ts
// Admin sets a 4-digit PIN for a vehicle, which the driver uses to log in
// on the odometer page.  verify_jwt = ON (only logged-in admins can call this).
//
// POST { vehicle_id: uuid, pin: "XXXX" }
// → creates / updates the Supabase Auth user {vehicle_id}@drv.fjride
//   with the PIN as password, assigns driver role + city.

import { createClient } from 'jsr:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SERVICE_ROLE  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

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

  let body: { vehicle_id?: string; pin?: string }
  try { body = await req.json() } catch { return json({ error: 'invalid JSON' }, 400) }

  const { vehicle_id, pin } = body
  if (!vehicle_id || !pin || !/^\d{4}$/.test(pin))
    return json({ error: 'vehicle_id and 4-digit numeric PIN required' }, 400)

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE, {
    auth: { autoRefreshToken: false, persistSession: false },
  })

  // 1. Fetch vehicle
  const { data: vehicle, error: vErr } = await admin
    .from('vehicles')
    .select('id, vehicle_no, city_id')
    .eq('id', vehicle_id)
    .maybeSingle()

  if (vErr || !vehicle) return json({ error: 'Vehicle not found' }, 404)

  // 2. Save PIN to vehicles table
  const { error: pinErr } = await admin
    .from('vehicles')
    .update({ driver_pin: pin })
    .eq('id', vehicle_id)

  if (pinErr) return json({ error: pinErr.message }, 500)

  // 3. Create or update the auth user {vehicle_id}@drv.fjride
  const email = `${vehicle_id}@drv.fjride`
  // PIN is 4 digits; Supabase requires ≥6 chars — pad with a fixed suffix
  const authPassword = pin + 'FJrd'

  // Check if a profile with this email already exists
  const { data: existingProfile } = await admin
    .from('profiles')
    .select('id')
    .eq('email', email)
    .maybeSingle()

  if (existingProfile?.id) {
    // User exists — just update password
    const { error: upErr } = await admin.auth.admin.updateUserById(existingProfile.id, {
      password: authPassword,
    })
    if (upErr) return json({ error: upErr.message }, 500)
  } else {
    // Create new auth user
    const { data: newUser, error: createErr } = await admin.auth.admin.createUser({
      email,
      password: authPassword,
      email_confirm: true,
      user_metadata: { vehicle_id, vehicle_no: vehicle.vehicle_no },
    })
    if (createErr) return json({ error: createErr.message }, 500)

    if (newUser?.user) {
      const uid = newUser.user.id
      // Assign driver role
      await admin
        .from('user_roles')
        .upsert({ user_id: uid, role: 'driver' }, { onConflict: 'user_id,role' })
      // Assign city access
      if (vehicle.city_id) {
        await admin
          .from('user_cities')
          .upsert({ user_id: uid, city_id: vehicle.city_id }, { onConflict: 'user_id,city_id' })
      }
    }
  }

  return json({ ok: true })
})

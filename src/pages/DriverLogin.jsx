import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import './Login.css'

export default function DriverLogin() {
  const navigate = useNavigate()
  const [vehicleNo, setVehicleNo] = useState('')
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const onSubmit = async (e) => {
    e.preventDefault()
    if (pin.length !== 4) { setError('PIN must be 4 digits'); return }
    setBusy(true)
    setError('')

    const { data, error: fnErr } = await supabase.functions.invoke('driver-login', {
      body: { vehicle_no: vehicleNo.trim(), pin },
    })

    if (fnErr || data?.error) {
      setError(data?.error ?? 'Login failed')
      setBusy(false)
      return
    }

    const { error: sessErr } = await supabase.auth.setSession(data.session)
    if (sessErr) {
      setError(sessErr.message)
      setBusy(false)
      return
    }

    navigate('/driver', { replace: true })
  }

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="login-brand">
          <img src="/logo.png" alt="BusCaro" className="login-logo" />
        </div>

        <h1>Driver Sign In</h1>

        <form className="login-form" onSubmit={onSubmit}>
          <div className="field">
            <label htmlFor="dl-vno">Vehicle Number</label>
            <input
              id="dl-vno"
              className="input"
              type="text"
              autoComplete="username"
              required
              autoCapitalize="characters"
              value={vehicleNo}
              onChange={(e) => setVehicleNo(e.target.value)}
              placeholder="e.g. LEA-1234"
            />
          </div>

          <div className="field">
            <label htmlFor="dl-pin">PIN</label>
            <input
              id="dl-pin"
              className="input"
              type="password"
              inputMode="numeric"
              maxLength={4}
              autoComplete="current-password"
              required
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              placeholder="4-digit PIN"
            />
          </div>

          {error && <div className="login-error">{error}</div>}

          <button className="btn" type="submit" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
      </div>
    </div>
  )
}

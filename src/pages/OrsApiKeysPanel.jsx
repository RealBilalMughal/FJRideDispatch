// Settings → ORS API Keys panel
// Manages multiple OpenRouteService API keys; the active one is used by the
// ors-route Edge Function and auto-switches on 429 (daily rate limit hit).

import { useEffect, useState } from 'react'
import toast from 'react-hot-toast'
import { Check, Copy, Eye, EyeOff, KeyRound, Pencil, Plus, Trash2, X } from 'lucide-react'
import { supabase } from '../lib/supabase'
import { invalidateOrsKeyCache } from '../lib/ors'
import Modal from '../components/Modal'

const DAILY_LIMIT = 2000  // ORS free tier req/day, resets midnight UTC

// ── Helpers ────────────────────────────────────────────────────────────────

function timeToResetUtc() {
  const now = new Date()
  const nextReset = new Date(Date.UTC(
    now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1,
  ))
  const ms = nextReset - now
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  return `${h}h ${m}m`
}

function usageSummary(row) {
  const today = new Date().toISOString().slice(0, 10)
  const count = row.usage_date === today ? (row.usage_today ?? 0) : 0
  const reset  = timeToResetUtc()
  if (count >= DAILY_LIMIT) return { label: `Rate limited · resets in ${reset}`, isLimited: true }
  return { label: `${count} / ${DAILY_LIMIT} today · resets in ${reset}`, isLimited: false }
}

function maskKey(key) {
  if (!key || key.length <= 8) return '••••••••'
  return key.slice(0, 6) + '••••••••••••' + key.slice(-4)
}

const EMPTY_FORM = { account_name: '', account_email: '', api_key: '' }

// ── Main component ─────────────────────────────────────────────────────────

export default function OrsApiKeysPanel() {
  const [rows,       setRows]       = useState([])
  const [loading,    setLoading]    = useState(true)
  const [showAdd,    setShowAdd]    = useState(false)
  const [form,       setForm]       = useState(EMPTY_FORM)
  const [saving,     setSaving]     = useState(false)
  const [editId,     setEditId]     = useState(null)
  const [editForm,   setEditForm]   = useState(EMPTY_FORM)
  const [revealed,   setRevealed]   = useState(new Set())
  const [delPending, setDelPending] = useState(null)   // { id, name }

  const load = async () => {
    setLoading(true)
    const { data, error } = await supabase
      .from('ors_api_keys')
      .select('*')
      .order('ref_no')
    if (error) toast.error('Failed to load keys')
    else setRows(data ?? [])
    setLoading(false)
  }

  useEffect(() => { load() }, [])

  // ── Add ────────────────────────────────────────────────────────────────
  const addKey = async () => {
    if (!form.account_name.trim() || !form.api_key.trim()) return
    setSaving(true)
    const isFirst = rows.length === 0
    const { error } = await supabase.from('ors_api_keys').insert({
      account_name:  form.account_name.trim(),
      account_email: form.account_email.trim() || null,
      api_key:       form.api_key.trim(),
      is_active:     isFirst,
    })
    setSaving(false)
    if (error) { toast.error('Failed to add key'); return }
    toast.success(isFirst ? 'Key added and activated' : 'Key added')
    setForm(EMPTY_FORM)
    setShowAdd(false)
    invalidateOrsKeyCache()
    load()
  }

  // ── Activate ──────────────────────────────────────────────────────────
  const setActive = async (id) => {
    const { error: e1 } = await supabase
      .from('ors_api_keys').update({ is_active: false }).neq('id', id)
    const { error: e2 } = await supabase
      .from('ors_api_keys').update({ is_active: true }).eq('id', id)
    if (e1 || e2) { toast.error('Failed to update status'); return }
    toast.success('Key activated')
    invalidateOrsKeyCache()
    load()
  }

  // ── Inline edit ───────────────────────────────────────────────────────
  const startEdit = (row) => {
    setEditId(row.id)
    setEditForm({ account_name: row.account_name, account_email: row.account_email ?? '', api_key: row.api_key })
  }

  const cancelEdit = () => setEditId(null)

  const saveEdit = async () => {
    if (!editForm.account_name.trim() || !editForm.api_key.trim()) return
    setSaving(true)
    const { error } = await supabase
      .from('ors_api_keys')
      .update({
        account_name:  editForm.account_name.trim(),
        account_email: editForm.account_email.trim() || null,
        api_key:       editForm.api_key.trim(),
      })
      .eq('id', editId)
    setSaving(false)
    if (error) { toast.error('Failed to save'); return }
    toast.success('Key updated')
    setEditId(null)
    invalidateOrsKeyCache()
    load()
  }

  // ── Delete ─────────────────────────────────────────────────────────────
  const doDelete = async () => {
    const { error } = await supabase.from('ors_api_keys').delete().eq('id', delPending.id)
    if (error) { toast.error('Failed to delete'); return }
    toast.success('Key deleted')
    setDelPending(null)
    invalidateOrsKeyCache()
    load()
  }

  // ── Reveal / copy ──────────────────────────────────────────────────────
  const toggleReveal = (id) =>
    setRevealed(prev => { const s = new Set(prev); s.has(id) ? s.delete(id) : s.add(id); return s })

  const copyKey = (key) =>
    navigator.clipboard?.writeText(key).then(() => toast.success('Copied to clipboard'))

  // ── Render ─────────────────────────────────────────────────────────────
  return (
    <div>
      <div className="set-panel-head">
        <div>
          <h2 className="set-panel-title">ORS API Keys</h2>
          <p className="set-panel-sub">
            OpenRouteService keys for route calculations · free tier 2 000 req/day · auto-switches on rate limit
          </p>
        </div>
        <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
          <Plus size={14} /> Add Key
        </button>
      </div>
      <div className="set-divider" />

      {loading ? (
        <p className="set-empty">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="set-empty-state">
          <KeyRound size={32} color="var(--muted)" />
          <p>No API keys yet.</p>
          <p className="set-empty-hint">Add an ORS key to enable route distance and duration calculations.</p>
        </div>
      ) : (
        <div className="ors-table-wrap">
          <table className="ors-table">
            <thead>
              <tr>
                <th className="ors-th-id">ID</th>
                <th>Account Name</th>
                <th>Email</th>
                <th className="ors-th-key">API Key</th>
                <th className="ors-th-status">Status</th>
                <th className="ors-th-usage">Usage Today</th>
                <th className="ors-th-actions">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const isEditing = editId === row.id
                const isRevealed = revealed.has(row.id)
                const { label: usageLbl, isLimited } = usageSummary(row)
                return (
                  <tr key={row.id} className={row.is_active ? 'ors-row-active' : ''}>
                    {/* ID */}
                    <td className="ors-td-id">{row.ref_no}</td>

                    {/* Account Name */}
                    <td>
                      {isEditing
                        ? <input className="field-input ors-inline-input" value={editForm.account_name}
                            onChange={(e) => setEditForm(f => ({ ...f, account_name: e.target.value }))}
                            placeholder="Account name" autoFocus />
                        : <span className="ors-name">{row.account_name}</span>}
                    </td>

                    {/* Email */}
                    <td>
                      {isEditing
                        ? <input className="field-input ors-inline-input" value={editForm.account_email}
                            onChange={(e) => setEditForm(f => ({ ...f, account_email: e.target.value }))}
                            placeholder="email (optional)" type="email" />
                        : <span className="ors-muted">{row.account_email || '—'}</span>}
                    </td>

                    {/* API Key */}
                    <td>
                      {isEditing
                        ? <input className="field-input ors-inline-input ors-key-input" value={editForm.api_key}
                            onChange={(e) => setEditForm(f => ({ ...f, api_key: e.target.value }))}
                            placeholder="API key" />
                        : (
                          <span className="ors-key-cell">
                            <code className="ors-key-code">
                              {isRevealed ? row.api_key : maskKey(row.api_key)}
                            </code>
                            <button className="ors-icon-btn" onClick={() => toggleReveal(row.id)}
                              title={isRevealed ? 'Hide key' : 'Show key'}>
                              {isRevealed ? <EyeOff size={12} /> : <Eye size={12} />}
                            </button>
                            <button className="ors-icon-btn" onClick={() => copyKey(row.api_key)} title="Copy key">
                              <Copy size={12} />
                            </button>
                          </span>
                        )}
                    </td>

                    {/* Status */}
                    <td>
                      <button
                        className={`ors-status-pill ${row.is_active ? 'ors-status-active' : 'ors-status-inactive'}`}
                        onClick={() => !row.is_active && setActive(row.id)}
                        title={row.is_active ? 'Currently active — click another key to switch' : 'Click to make this the active key'}
                        style={{ cursor: row.is_active ? 'default' : 'pointer' }}
                      >
                        {row.is_active ? 'Active' : 'Activate'}
                      </button>
                    </td>

                    {/* Usage */}
                    <td>
                      <span className={`ors-usage${isLimited ? ' ors-usage-limited' : ''}`}>
                        {usageLbl}
                      </span>
                    </td>

                    {/* Actions */}
                    <td>
                      {isEditing ? (
                        <span className="ors-actions">
                          <button className="ors-icon-btn ors-icon-btn-ok"
                            onClick={saveEdit} disabled={saving}
                            title="Save">
                            <Check size={14} />
                          </button>
                          <button className="ors-icon-btn" onClick={cancelEdit} title="Cancel">
                            <X size={14} />
                          </button>
                        </span>
                      ) : (
                        <span className="ors-actions">
                          <button className="ors-icon-btn" onClick={() => startEdit(row)} title="Edit">
                            <Pencil size={13} />
                          </button>
                          <button className="ors-icon-btn ors-icon-btn-del"
                            onClick={() => setDelPending({ id: row.id, name: row.account_name })}
                            title="Delete">
                            <Trash2 size={13} />
                          </button>
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── Add Key Modal ── */}
      <Modal open={showAdd} onClose={() => { setShowAdd(false); setForm(EMPTY_FORM) }} title="Add ORS API Key">
        <div className="modal-form" style={{ padding: '8px 24px 0' }}>
          <div className="field">
            <label className="field-label">Account Name <span style={{ color: 'var(--accent)' }}>*</span></label>
            <input className="field-input" value={form.account_name} autoFocus
              onChange={(e) => setForm(f => ({ ...f, account_name: e.target.value }))}
              placeholder="e.g. ORS Free Tier #1" />
          </div>
          <div className="field">
            <label className="field-label">Account Email</label>
            <input className="field-input" type="email" value={form.account_email}
              onChange={(e) => setForm(f => ({ ...f, account_email: e.target.value }))}
              placeholder="email@example.com" />
            <p className="field-hint">The email used to register this ORS account</p>
          </div>
          <div className="field">
            <label className="field-label">API Key <span style={{ color: 'var(--accent)' }}>*</span></label>
            <input className="field-input" value={form.api_key}
              onChange={(e) => setForm(f => ({ ...f, api_key: e.target.value }))}
              placeholder="5b3ce3597851110001cf6248…" />
            <p className="field-hint">From openrouteservice.org → Dashboard → API Keys</p>
          </div>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={() => { setShowAdd(false); setForm(EMPTY_FORM) }}>Cancel</button>
          <button className="btn btn-primary" onClick={addKey}
            disabled={saving || !form.account_name.trim() || !form.api_key.trim()}>
            Add Key
          </button>
        </div>
      </Modal>

      {/* ── Delete Confirm Modal ── */}
      {delPending && (
        <Modal open onClose={() => setDelPending(null)} title="Delete API Key">
          <div style={{ padding: '0 24px 20px' }}>
            <p style={{ color: 'var(--text)', margin: 0 }}>
              Delete <strong>{delPending.name}</strong>? This cannot be undone.
            </p>
          </div>
          <div className="modal-footer">
            <button className="btn" onClick={() => setDelPending(null)}>Cancel</button>
            <button className="btn" style={{ background: '#ef4444', color: '#fff', borderColor: '#ef4444' }}
              onClick={doDelete}>
              Delete
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

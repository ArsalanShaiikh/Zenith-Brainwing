import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

/**
 * Who may open the website: the emails on otp_gate.allowed_emails, managed
 * here instead of in the Supabase Table Editor. Add an email and that person
 * can enter straight away; remove it and they're locked out on their next
 * page load. Calls the otp_gate_admin_* functions, which only a signed-in
 * admin may use (supabase/migrations/20261212130000_access_list_admin.sql).
 */

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

const when = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : '—'

const inputClass =
  'h-10 w-full border border-white/[0.1] bg-white/[0.035] px-3 text-[12px] text-white outline-none transition-colors duration-300 placeholder:text-white/20 focus:border-white/30 disabled:opacity-50'

const AccessList = () => {
  const [rows, setRows] = useState([])
  const [state, setState] = useState('loading') // loading | ready | missing | error
  const [email, setEmail] = useState('')
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState({ tone: '', text: '' })
  const [removing, setRemoving] = useState('')

  const fetchRows = useCallback(async () => {
    const { data, error } = await supabase.rpc('otp_gate_admin_list')
    if (error) {
      // PGRST202: the function doesn't exist yet (migration not run).
      return { rows: [], state: error.code === 'PGRST202' ? 'missing' : 'error' }
    }
    return { rows: data ?? [], state: 'ready' }
  }, [])

  const load = useCallback(async () => {
    const r = await fetchRows()
    setRows(r.rows)
    setState(r.state)
  }, [fetchRows])

  useEffect(() => {
    let live = true
    fetchRows().then((r) => {
      if (!live) return
      setRows(r.rows)
      setState(r.state)
    })
    return () => {
      live = false
    }
  }, [fetchRows])

  const onAdd = async (e) => {
    e.preventDefault()
    if (busy) return
    const value = email.trim().toLowerCase()
    if (!EMAIL_SHAPE.test(value)) {
      setMessage({ tone: 'error', text: "That doesn't look like an email address." })
      return
    }
    setBusy(true)
    setMessage({ tone: '', text: '' })
    const { error } = await supabase.rpc('otp_gate_admin_add', { p_email: value, p_label: label.trim() || null })
    setBusy(false)
    if (error) {
      setMessage({
        tone: 'error',
        text:
          error.code === '22023'
            ? "That doesn't look like an email address."
            : "Couldn't add that email. Please try again.",
      })
      return
    }
    setEmail('')
    setLabel('')
    setMessage({ tone: 'ok', text: `${value} can now open the website.` })
    load()
  }

  const onRemove = async (target) => {
    if (removing) return
    if (!window.confirm(`Remove ${target}?\n\nThey will lose access to the website on their next page load.`)) return
    setRemoving(target)
    setMessage({ tone: '', text: '' })
    const { error } = await supabase.rpc('otp_gate_admin_remove', { p_email: target })
    setRemoving('')
    if (error) {
      setMessage({ tone: 'error', text: `Couldn't remove ${target}. Please try again.` })
      return
    }
    setMessage({ tone: 'ok', text: `${target} no longer has access.` })
    load()
  }

  if (state === 'loading') return <p className="text-[12px] text-white/35">Loading access list…</p>
  if (state === 'missing')
    return (
      <p className="text-[12px] leading-relaxed text-white/45">
        The access list isn&apos;t set up yet. Run
        supabase/migrations/20261212130000_access_list_admin.sql in the Supabase SQL editor.
      </p>
    )
  if (state === 'error')
    return (
      <p className="text-[12px] text-white/45">
        Couldn&apos;t load the access list.{' '}
        <button type="button" onClick={load} className="underline underline-offset-2 hover:text-white">
          Retry
        </button>
      </p>
    )

  return (
    <div className="space-y-6">
      {/* Add */}
      <form onSubmit={onAdd} noValidate className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]">
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder="client@example.com"
          aria-label="Email to give access"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={254}
          disabled={busy}
          className={inputClass}
        />
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Name (optional)"
          aria-label="Name for this email (optional)"
          autoComplete="off"
          maxLength={120}
          disabled={busy}
          className={inputClass}
        />
        <button
          type="submit"
          disabled={busy}
          className="h-10 bg-white px-6 text-[10px] font-medium uppercase tracking-[0.22em] text-black transition-colors duration-300 hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? 'Adding…' : 'Add email'}
        </button>
      </form>

      {message.text && (
        <p
          role={message.tone === 'error' ? 'alert' : 'status'}
          className={`text-[12px] ${message.tone === 'error' ? 'text-red-300/80' : 'text-emerald-300/80'}`}
        >
          {message.text}
        </p>
      )}

      {/* List */}
      {!rows.length ? (
        <p className="border border-[#b79b68]/25 bg-[#b79b68]/[0.05] px-4 py-3 text-[12px] leading-relaxed text-[#d8c9a8]">
          No emails on the list, so nobody can open the website. Add one above.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] border-collapse text-left text-[12px]">
            <thead>
              <tr className="text-[9px] uppercase tracking-[0.15em] text-white/30">
                {['Email', 'Name', 'Added', 'Last entered', 'Last visit', 'Devices', ''].map((h, i) => (
                  <th key={h || i} className="border-b border-white/[0.07] py-2 pr-4 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.email} className="border-b border-white/[0.04] text-white/75">
                  <td className="py-2.5 pr-4">{r.email}</td>
                  <td className="py-2.5 pr-4 text-white/50">{r.label || '—'}</td>
                  <td className="whitespace-nowrap py-2.5 pr-4 text-white/40">{when(r.added_at)}</td>
                  <td className="whitespace-nowrap py-2.5 pr-4 text-white/40">{when(r.last_entered_at)}</td>
                  <td className="whitespace-nowrap py-2.5 pr-4 text-white/40">{when(r.last_seen_at)}</td>
                  <td className="py-2.5 pr-4 text-white/50">{r.active_devices || '—'}</td>
                  <td className="py-2.5 text-right">
                    <button
                      type="button"
                      onClick={() => onRemove(r.email)}
                      disabled={Boolean(removing)}
                      className="text-[9px] uppercase tracking-[0.18em] text-white/40 transition-colors hover:text-red-300/80 disabled:opacity-40"
                    >
                      {removing === r.email ? 'Removing…' : 'Remove'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <p className="text-[10px] leading-relaxed text-white/25">
        Changes apply immediately. A device stays signed in for 7 days after entering; &ldquo;Last
        entered&rdquo; and &ldquo;Devices&rdquo; cover roughly the past week.
      </p>
    </div>
  )
}

export default AccessList

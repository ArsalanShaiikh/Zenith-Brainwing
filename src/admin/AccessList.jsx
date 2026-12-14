import { useCallback, useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'

/**
 * Who may open the website, managed here instead of in the Supabase Table
 * Editor:
 *   • Requests — emails not on the list that asked to come in. Accept shows
 *     a 6-digit code to give the visitor (2 hours of access); Decline
 *     refuses. Backed by the decide-request Edge Function.
 *   • The list — emails on otp_gate.allowed_emails go straight in for 7
 *     days. Remove one and that person is locked out on their next load.
 * Calls the otp_gate_admin_* functions, which only a signed-in admin may use
 * (supabase/migrations/20261212130000_access_list_admin.sql and
 * 20261214120000_access_requests.sql). Refreshes every 30 seconds.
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

const REFRESH_MS = 30_000

const messageFrom = async (error, fallback) => {
  try {
    const body = await error?.context?.json?.()
    if (body && typeof body.message === 'string') return body.message
  } catch {
    /* not a JSON body */
  }
  return fallback
}

const requestStatus = (r) => {
  if (r.status === 'pending') return r.decidable ? 'Waiting for you' : 'Expired (not decided in 24 h)'
  if (r.status === 'declined') return 'Declined'
  if (r.code_used) return 'Accepted · code used'
  if (r.code_expires_at && Date.parse(r.code_expires_at) < Date.now()) return 'Accepted · code expired'
  return 'Accepted · code not used yet'
}

/** Emails that asked to come in. Accept → code to share; Decline → refused. */
const Requests = ({ rows, onDecided }) => {
  const [busyId, setBusyId] = useState('')
  const [shown, setShown] = useState(null) // { id, email, code, expiresAt }
  const [error, setError] = useState('')

  const decide = async (r, action) => {
    if (busyId) return
    setBusyId(r.id)
    setError('')
    const { data, error: err } = await supabase.functions.invoke('decide-request', { body: { id: r.id, action } })
    setBusyId('')
    if (err || !data?.email) {
      setError(await messageFrom(err, `Couldn't ${action} ${r.email}. Please try again.`))
      return
    }
    setShown(action === 'accept' && data.code ? { id: r.id, email: data.email, code: data.code, expiresAt: data.codeExpiresAt } : null)
    onDecided()
  }

  const pending = rows.filter((r) => r.status === 'pending' && r.decidable).length

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between gap-4">
        <p className="text-[10px] uppercase tracking-[0.2em] text-white/40">
          Requests{pending ? ` · ${pending} waiting` : ''}
        </p>
        <p className="text-[10px] text-white/25">People not on the list who asked to come in</p>
      </div>

      {shown && (
        <div className="border border-[#b79b68]/35 bg-[#b79b68]/[0.07] px-5 py-4">
          <p className="text-[10px] uppercase tracking-[0.2em] text-[#d8c9a8]/80">Give this code to {shown.email}</p>
          <p className="mt-2 font-serif text-4xl tracking-[0.2em] text-white">{shown.code}</p>
          <p className="mt-2 text-[11px] text-white/45">
            Works once, until {when(shown.expiresAt)} (30 minutes). Opens the website for 2 hours. Not shown again.
          </p>
          <button
            type="button"
            onClick={() => setShown(null)}
            className="mt-3 text-[9px] uppercase tracking-[0.18em] text-white/40 hover:text-white"
          >
            Done
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="text-[12px] text-red-300/80">
          {error}
        </p>
      )}

      {!rows.length ? (
        <p className="text-[12px] text-white/35">No requests in the last 7 days.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] border-collapse text-left text-[12px]">
            <thead>
              <tr className="text-[9px] uppercase tracking-[0.15em] text-white/30">
                {['Email', 'Asked', 'Status', ''].map((h, i) => (
                  <th key={h || i} className="border-b border-white/[0.07] py-2 pr-4 font-normal">
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b border-white/[0.04] text-white/75">
                  <td className="py-2.5 pr-4">{r.email}</td>
                  <td className="whitespace-nowrap py-2.5 pr-4 text-white/40">{when(r.created_at)}</td>
                  <td
                    className={`whitespace-nowrap py-2.5 pr-4 ${
                      r.status === 'pending' && r.decidable ? 'text-[#d8c9a8]' : 'text-white/45'
                    }`}
                  >
                    {requestStatus(r)}
                  </td>
                  <td className="whitespace-nowrap py-2.5 text-right">
                    {r.decidable && (
                      <span className="inline-flex gap-4">
                        <button
                          type="button"
                          onClick={() => decide(r, 'accept')}
                          disabled={Boolean(busyId)}
                          className="text-[9px] uppercase tracking-[0.18em] text-emerald-300/80 transition-colors hover:text-emerald-200 disabled:opacity-40"
                        >
                          {busyId === r.id ? 'Working…' : r.status === 'accepted' ? 'New code' : 'Accept'}
                        </button>
                        {r.status !== 'declined' && (
                          <button
                            type="button"
                            onClick={() => decide(r, 'decline')}
                            disabled={Boolean(busyId)}
                            className="text-[9px] uppercase tracking-[0.18em] text-white/40 transition-colors hover:text-red-300/80 disabled:opacity-40"
                          >
                            Decline
                          </button>
                        )}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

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
  // null = requests not set up yet (20261214120000_access_requests.sql not run).
  const [requests, setRequests] = useState(null)

  const fetchRows = useCallback(async () => {
    const [list, reqs] = await Promise.all([
      supabase.rpc('otp_gate_admin_list'),
      supabase.rpc('otp_gate_admin_requests'),
    ])
    const requestsResult = reqs.error ? null : (reqs.data ?? [])
    if (list.error) {
      // PGRST202: the function doesn't exist yet (migration not run).
      return { rows: [], requests: requestsResult, state: list.error.code === 'PGRST202' ? 'missing' : 'error' }
    }
    return { rows: list.data ?? [], requests: requestsResult, state: 'ready' }
  }, [])

  const apply = useCallback((r) => {
    setRows(r.rows)
    setRequests(r.requests)
    setState(r.state)
  }, [])

  const load = useCallback(async () => {
    apply(await fetchRows())
  }, [fetchRows, apply])

  useEffect(() => {
    let live = true
    const refresh = () =>
      fetchRows().then((r) => {
        if (live) apply(r)
      })
    refresh()
    const timer = setInterval(refresh, REFRESH_MS)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [fetchRows, apply])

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
      {requests ? (
        <Requests rows={requests} onDecided={load} />
      ) : (
        <p className="text-[11px] leading-relaxed text-white/35">
          Access requests aren&apos;t set up yet. Run supabase/migrations/20261214120000_access_requests.sql in
          the Supabase SQL editor.
        </p>
      )}

      <div className="border-t border-white/[0.07] pt-6">
        <p className="text-[10px] uppercase tracking-[0.2em] text-white/40">The list</p>
        <p className="mt-1 text-[10px] text-white/25">These emails go straight in for 7 days, no request needed</p>
      </div>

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
          No emails on the list yet. Visitors can still ask for access as requests above.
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
        Changes apply immediately. A listed email stays signed in for 7 days on each device; an accepted
        request for 2 hours. &ldquo;Last entered&rdquo; and &ldquo;Devices&rdquo; cover roughly the past week.
      </p>
    </div>
  )
}

export default AccessList

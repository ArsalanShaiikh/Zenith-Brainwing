import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { supabase, supabaseConfigured } from '../lib/supabase'

/**
 * /admin/decide?t=… — where the owner's "Accept or decline" email lands.
 *
 * The link's token is the permission (no /admin login needed, so it works
 * from a phone). Opening the page changes nothing: email security scanners
 * open links on their own, so accepting or declining always takes a tap
 * here. Accepting shows the 6-digit code to give the visitor; it is shown
 * once, and "Make a new code" replaces it. Backed by the decide-request
 * Edge Function.
 */

const when = (iso) =>
  iso
    ? new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : ''

const messageFrom = async (error, fallback) => {
  try {
    const body = await error?.context?.json?.()
    if (body && typeof body.message === 'string') return body.message
  } catch {
    /* not a JSON body */
  }
  return fallback
}

const primary =
  'h-12 w-full bg-white text-[10px] font-medium uppercase tracking-[0.28em] text-black transition-colors duration-300 hover:bg-white/90 disabled:cursor-not-allowed disabled:opacity-50'
const secondary =
  'h-12 w-full border border-white/[0.15] text-[10px] uppercase tracking-[0.28em] text-white/70 transition-colors duration-300 hover:border-white/40 hover:text-white disabled:cursor-not-allowed disabled:opacity-50'

const AccessDecision = () => {
  const [params] = useSearchParams()
  const token = params.get('t') || ''

  const [state, setState] = useState(supabaseConfigured && token ? 'loading' : 'invalid') // loading | ready | invalid | error
  const [request, setRequest] = useState(null)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const call = useCallback(
    (action) => supabase.functions.invoke('decide-request', { body: { token, action } }),
    [token],
  )

  useEffect(() => {
    if (!supabaseConfigured || !token) return undefined
    let live = true
    call('view').then(({ data, error: err }) => {
      if (!live) return
      if (err || !data?.email) {
        setState(err?.context?.status === 404 ? 'invalid' : 'error')
        return
      }
      setRequest(data)
      setState('ready')
    })
    return () => {
      live = false
    }
  }, [call, token])

  const decide = async (action) => {
    if (busy) return
    setBusy(true)
    setError('')
    const { data, error: err } = await call(action)
    setBusy(false)
    if (err || !data?.email) {
      setError(await messageFrom(err, 'That didn’t work. Please try again.'))
      return
    }
    setRequest(data)
    setCode(action === 'accept' && data.code ? data.code : '')
  }

  let body
  if (state === 'loading') {
    body = <p className="text-[13px] text-white/40">Loading request…</p>
  } else if (state === 'invalid') {
    body = (
      <p className="text-[14px] leading-relaxed text-white/60">
        This link has expired or isn&apos;t valid. Requests can be decided for 24 hours; newer ones are in
        the Access List on /admin.
      </p>
    )
  } else if (state === 'error') {
    body = <p className="text-[14px] text-white/60">Couldn&apos;t load this request. Please refresh to try again.</p>
  } else {
    const { email, status, createdAt, decidedAt, codeExpiresAt } = request
    body = (
      <div className="space-y-7">
        <div>
          <p className="text-[10px] uppercase tracking-[0.25em] text-white/40">Asking to see the website</p>
          <p className="mt-3 break-all font-serif text-2xl font-light text-[#eee8dc]">{email}</p>
          <p className="mt-2 text-[11px] text-white/35">Requested {when(createdAt)}</p>
        </div>

        {code ? (
          <div className="border border-[#b79b68]/35 bg-[#b79b68]/[0.07] px-5 py-6 text-center">
            <p className="text-[10px] uppercase tracking-[0.25em] text-[#d8c9a8]/80">Give them this code</p>
            <p className="mt-3 font-serif text-5xl tracking-[0.2em] text-white">{code}</p>
            <p className="mt-4 text-[11px] leading-relaxed text-white/50">
              Works once, until {when(codeExpiresAt)} (30 minutes), and only with {email}. It opens the
              website for 2 hours. It won&apos;t be shown again; make a new one if you lose it.
            </p>
          </div>
        ) : status === 'accepted' ? (
          <p className="text-[13px] leading-relaxed text-emerald-300/80">
            Accepted {when(decidedAt)}. The code was shown when you accepted it.
          </p>
        ) : status === 'declined' ? (
          <p className="text-[13px] leading-relaxed text-red-300/80">Declined {when(decidedAt)}.</p>
        ) : null}

        {error && (
          <div className="border border-red-500/20 bg-red-500/[0.06] px-4 py-3">
            <p className="text-xs text-red-300/80">{error}</p>
          </div>
        )}

        <div className="space-y-3">
          {status === 'pending' && (
            <>
              <button type="button" disabled={busy} onClick={() => decide('accept')} className={primary}>
                {busy ? 'Working…' : 'Accept & show code'}
              </button>
              <button type="button" disabled={busy} onClick={() => decide('decline')} className={secondary}>
                Decline
              </button>
            </>
          )}
          {status === 'accepted' && (
            <>
              <button type="button" disabled={busy} onClick={() => decide('accept')} className={primary}>
                {busy ? 'Working…' : code ? 'Make a new code' : 'Show a new code'}
              </button>
              <button type="button" disabled={busy} onClick={() => decide('decline')} className={secondary}>
                Decline instead
              </button>
            </>
          )}
          {status === 'declined' && (
            <button type="button" disabled={busy} onClick={() => decide('accept')} className={secondary}>
              {busy ? 'Working…' : 'Accept instead'}
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-[#0b0a08] px-6 py-12 text-[#f3f0ea]">
      <div className="w-full max-w-md">
        <p className="mb-6 text-center text-[10px] uppercase tracking-[0.3em] text-white/30">
          Zenith &middot; Access request
        </p>
        <div className="border border-white/[0.09] bg-white/[0.025] p-7 md:p-9">{body}</div>
      </div>
    </main>
  )
}

export default AccessDecision

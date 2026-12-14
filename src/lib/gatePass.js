import { supabase, supabaseConfigured } from './supabase'

/**
 * The entry gate, browser side. The start screen (EntryGate) uses this.
 *
 *   enterEmail(email)        → enter-email: a listed email gets a 7-day pass;
 *                              any other email becomes a request the owner
 *                              accepts or declines
 *   verifyCode(email, code)  → verify-code: the code the owner shares after
 *                              accepting → a 2-hour pass
 *   checkAccess()            → check-pass: is the stored pass still live?
 *   passExpiry()             → when the stored pass runs out (ms), or null
 *   revokePass()             → check-pass: log this device out server-side
 *
 * The pass lives in localStorage, not sessionStorage like the visit itself,
 * so it survives reloads until it expires. The server keeps only a hash of
 * it and can cut it off (email removed from the list, or the pass row
 * deleted) — checkAccess asks on every load.
 *
 * Visitors stay anonymous to the database; nothing here touches Supabase
 * Auth, so the /admin login and the analytics/enquiry rules are unaffected.
 */

const KEY = 'zenith.gate.pass.v1'

/**
 * Off only for local development without Supabase configured, so the site
 * still runs from a bare checkout. A production build without the Supabase
 * vars keeps the gate shut (and says so) rather than silently open.
 */
export const gateEnabled = supabaseConfigured || !import.meta.env.DEV

const readPass = () => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY))
    if (v && typeof v.pass === 'string' && typeof v.expiresAt === 'string') return v
  } catch {
    /* unreadable — treat as no pass */
  }
  return null
}

const writePass = (pass, expiresAt) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ pass, expiresAt }))
  } catch {
    /* storage unavailable — the device just asks again next time */
  }
}

export const clearPass = () => {
  try {
    localStorage.removeItem(KEY)
  } catch {
    /* nothing to clear */
  }
}

/** The function's own `message` when it sent one, else a fallback. */
const messageFrom = async (error, fallback) => {
  try {
    const body = await error?.context?.json?.()
    if (body && typeof body.message === 'string') return body.message
  } catch {
    /* not a JSON error body (network failure, etc.) */
  }
  return fallback
}

const UNAVAILABLE = 'Access is unavailable right now. Please ask your host.'

/**
 * 'granted' or 'locked'. A pass the server has expired or revoked locks the
 * device. If the server can't be reached at all, an unexpired local pass is
 * trusted, so a flaky lounge connection doesn't lock out a device that was
 * already let in.
 */
export const checkAccess = async () => {
  if (!gateEnabled) return 'granted'
  const stored = readPass()
  if (!stored) return 'locked'
  if (!(Date.parse(stored.expiresAt) > Date.now())) {
    clearPass()
    return 'locked'
  }
  if (!supabaseConfigured) return 'locked'

  try {
    const { data, error } = await supabase.functions.invoke('check-pass', { body: { pass: stored.pass } })
    if (error) return 'granted'
    if (data?.valid) {
      if (typeof data.expiresAt === 'string') writePass(stored.pass, data.expiresAt)
      return 'granted'
    }
    clearPass()
    return 'locked'
  } catch {
    return 'granted'
  }
}

/** When the stored pass expires, in ms since the epoch, or null. */
export const passExpiry = () => {
  if (!gateEnabled) return null
  const t = Date.parse(readPass()?.expiresAt ?? '')
  return Number.isFinite(t) ? t : null
}

const TRY_AGAIN = "We couldn't check that just now. Please try again."

/**
 * Enter with an email. Resolves:
 *   { ok: true }          on the list: pass stored, straight in
 *   { requested: true }   not on the list: the owner has been asked
 *   { ok: false, message } declined, rate-limited or a connection problem
 */
export const enterEmail = async (email) => {
  if (!supabaseConfigured) return { ok: false, message: UNAVAILABLE }
  try {
    const { data, error } = await supabase.functions.invoke('enter-email', { body: { email } })
    if (!error && data?.ok && typeof data.pass === 'string') {
      writePass(data.pass, data.expiresAt)
      return { ok: true }
    }
    if (!error && data?.requested) return { requested: true }
    return { ok: false, message: await messageFrom(error, TRY_AGAIN) }
  } catch {
    return { ok: false, message: TRY_AGAIN }
  }
}

/** Enter the owner's code. Right → pass stored, { ok: true }; else { ok: false, message }. */
export const verifyCode = async (email, code) => {
  if (!supabaseConfigured) return { ok: false, message: UNAVAILABLE }
  try {
    const { data, error } = await supabase.functions.invoke('verify-code', { body: { email, code } })
    if (error || !data?.ok || typeof data.pass !== 'string') {
      return { ok: false, message: await messageFrom(error, "That code didn't work. Please try again.") }
    }
    writePass(data.pass, data.expiresAt)
    return { ok: true }
  } catch {
    return { ok: false, message: "That code didn't work. Please try again." }
  }
}

/**
 * Log this device out: the server forgets the pass, then so does the
 * browser. Not wired to any button yet; call it from wherever a logout
 * belongs (e.g. a staff menu) when one is wanted.
 */
export const revokePass = async () => {
  const stored = readPass()
  clearPass()
  if (!stored || !supabaseConfigured) return
  try {
    await supabase.functions.invoke('check-pass', { body: { pass: stored.pass, action: 'revoke' } })
  } catch {
    /* already cleared locally; the server copy expires on its own */
  }
}

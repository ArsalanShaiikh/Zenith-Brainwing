// POST { email }
//   on otp_gate.allowed_emails → 200 { ok, pass, expiresAt }   (7-day pass)
//   anyone else                → 200 { requested: true }       (owner asked)
//   declined in the last day   → 403 { error: 'declined' }
//
// For a new request the owner (OWNER_EMAIL) gets an email with a link to
// /admin/decide on this same site, where they accept (and get the code to
// share) or decline. The request also shows in the /admin Access List.
// Deploy with --no-verify-jwt (see supabase/config.toml).

import {
  LIMITS,
  PASS_TTL_SECONDS,
  REQUEST_CODE_TTL_SECONDS,
  REQUEST_PASS_TTL_SECONDS,
  clientIp,
  decisionHash,
  escapeHtml,
  generatePassToken,
  normalizeEmail,
  passHash,
} from '../_shared/otp.ts'
import { adminClient, emailOwner, env, json, rateLimited, serve } from '../_shared/http.ts'

serve(async ({ req, body, cors }) => {
  const email = normalizeEmail(body.email)
  if (!email) {
    return json(400, { error: 'invalid_email', message: 'Please enter a valid email address.' }, cors)
  }

  const secret = env('OTP_HASH_SECRET')
  const db = adminClient()
  const ip = clientIp(req.headers)

  const tooMany = json(
    429,
    { error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' },
    cors,
  )

  if (await rateLimited(db, 'enter', LIMITS.enter, { email, ip }, secret)) return tooMany

  // 1. On the list: straight in.
  const pass = generatePassToken()
  const { data: expiresAt, error } = await db.rpc('otp_gate_enter', {
    p_email: email,
    p_pass_hash: await passHash(secret, pass),
    p_pass_ttl_seconds: PASS_TTL_SECONDS,
  })
  if (error) throw error
  if (expiresAt) return json(200, { ok: true, pass, expiresAt }, cors)

  // 2. Not on the list: ask the owner. Requests have their own, tighter
  //    limits, since each one can email the owner.
  if (await rateLimited(db, 'request', LIMITS.request, { email, ip }, secret)) return tooMany

  const token = generatePassToken()
  const { data: outcome, error: reqErr } = await db.rpc('otp_gate_request_create', {
    p_email: email,
    p_decision_hash: await decisionHash(secret, token),
  })
  if (reqErr) throw reqErr

  if (outcome === 'declined') {
    return json(403, { error: 'declined', message: 'Your request was declined.' }, cors)
  }

  if (outcome === 'created') {
    // The link goes back to the site the visitor is on (an allowed origin).
    const link = `${cors['Access-Control-Allow-Origin']}/admin/decide?t=${encodeURIComponent(token)}`
    const codeMinutes = REQUEST_CODE_TTL_SECONDS / 60
    const passHours = REQUEST_PASS_TTL_SECONDS / 3600
    const safeEmail = escapeHtml(email)
    const safeLink = escapeHtml(link)
    const text = [
      'Someone is asking to see the Zenith website:',
      '',
      `  ${email}`,
      '',
      `Accept or decline: ${link}`,
      '',
      `If you accept, you get a 6-digit code to give them (it works for ${codeMinutes} minutes).`,
      `With it they can see the website for ${passHours} hours. This link works for 24 hours.`,
    ].join('\n')
    const html = `
      <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:480px">
        <p>Someone is asking to see the Zenith website:</p>
        <p style="font-size:16px"><strong>${safeEmail}</strong></p>
        <p style="margin:24px 0">
          <a href="${safeLink}" style="background:#1a1a1a;color:#fff;padding:12px 22px;text-decoration:none;display:inline-block">
            Accept or decline
          </a>
        </p>
        <p style="color:#555">If you accept, you get a 6-digit code to give them (it works for ${codeMinutes} minutes).
        With it they can see the website for ${passHours} hours.<br>This link works for 24 hours.
        You can also decide in the Access List on /admin.</p>
      </div>`
    try {
      await emailOwner(email, html, text)
    } catch (err) {
      // The request is stored either way and shows in /admin.
      console.error(err)
    }
  }

  // 'created' or 'pending': either way the visitor now waits for a code.
  return json(200, { requested: true }, cors)
})

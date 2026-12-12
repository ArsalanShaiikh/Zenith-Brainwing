// POST { email } → { ok, pass, expiresAt } when the email is on
// otp_gate.allowed_emails; 403 { error: 'not_allowed' } when it isn't.
// No code and no email sent: the list itself is the access control.
// check-pass confirms the pass on later visits (7 days at most, and only
// while the email is still on the list).
// Deploy with --no-verify-jwt (see supabase/config.toml).

import { LIMITS, PASS_TTL_SECONDS, clientIp, generatePassToken, normalizeEmail, passHash } from '../_shared/otp.ts'
import { adminClient, env, json, rateLimited, serve } from '../_shared/http.ts'

serve(async ({ req, body, cors }) => {
  const email = normalizeEmail(body.email)
  if (!email) {
    return json(400, { error: 'invalid_email', message: 'Please enter a valid email address.' }, cors)
  }

  const secret = env('OTP_HASH_SECRET')
  const db = adminClient()

  const blocked = await rateLimited(db, 'enter', LIMITS.enter, { email, ip: clientIp(req.headers) }, secret)
  if (blocked) {
    return json(
      429,
      { error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' },
      cors,
    )
  }

  const pass = generatePassToken()
  const { data: expiresAt, error } = await db.rpc('otp_gate_enter', {
    p_email: email,
    p_pass_hash: await passHash(secret, pass),
    p_pass_ttl_seconds: PASS_TTL_SECONDS,
  })
  if (error) throw error
  if (!expiresAt) {
    return json(403, { error: 'not_allowed', message: "This email doesn't have access." }, cors)
  }

  return json(200, { ok: true, pass, expiresAt }, cors)
})

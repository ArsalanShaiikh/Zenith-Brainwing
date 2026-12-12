// POST { email, code } → { ok, pass, expiresAt } when the code is right.
// The pass is a random token; only its hash is stored. The browser keeps the
// token and check-pass confirms it on later visits (7 days at most).
// Any failure (wrong, expired, used, locked, no code) gets the same answer.
// Deploy with --no-verify-jwt (see supabase/config.toml).

import {
  LIMITS,
  MAX_ATTEMPTS,
  PASS_TTL_SECONDS,
  clientIp,
  codeHash,
  generatePassToken,
  isCode,
  normalizeEmail,
  passHash,
} from '../_shared/otp.ts'
import { adminClient, env, json, rateLimited, serve } from '../_shared/http.ts'

const INVALID = {
  error: 'invalid_code',
  message: "That code didn't work. Check it with your host, or request a new one.",
}

serve(async ({ req, body, cors }) => {
  const email = normalizeEmail(body.email)
  if (!email) {
    return json(400, { error: 'invalid_email', message: 'Please enter a valid email address.' }, cors)
  }

  const secret = env('OTP_HASH_SECRET')
  const db = adminClient()

  // Counted before the code is even looked at, so malformed guesses cost the
  // same as real ones.
  const blocked = await rateLimited(db, 'verify', LIMITS.verify, { email, ip: clientIp(req.headers) }, secret)
  if (blocked) {
    return json(
      429,
      { error: 'rate_limited', message: 'Too many attempts. Please wait a few minutes and try again.' },
      cors,
    )
  }

  const code = typeof body.code === 'string' ? body.code.trim() : ''
  if (!isCode(code)) return json(400, INVALID, cors)

  const pass = generatePassToken()
  const { data: expiresAt, error } = await db.rpc('otp_gate_verify', {
    p_email: email,
    p_code_hash: await codeHash(secret, email, code),
    p_pass_hash: await passHash(secret, pass),
    p_max_attempts: MAX_ATTEMPTS,
    p_pass_ttl_seconds: PASS_TTL_SECONDS,
  })
  if (error) throw error
  if (!expiresAt) return json(400, INVALID, cors)

  return json(200, { ok: true, pass, expiresAt }, cors)
})

// POST { email, code } → { ok, pass, expiresAt } when the code is right.
// The code is the one the owner got by accepting this email's access
// request (decide-request); it works once, for 30 minutes, and locks after
// 5 wrong tries. The pass lasts 2 hours. Only the pass's hash is stored.
// Any failure (wrong, expired, used, locked, declined) gets the same answer.
// Deploy with --no-verify-jwt (see supabase/config.toml).

import {
  LIMITS,
  MAX_ATTEMPTS,
  REQUEST_PASS_TTL_SECONDS,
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
  message: "That code didn't work. Check it with the owner, or ask for a new one.",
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
  const { data: expiresAt, error } = await db.rpc('otp_gate_request_verify', {
    p_email: email,
    p_code_hash: await codeHash(secret, email, code),
    p_pass_hash: await passHash(secret, pass),
    p_max_attempts: MAX_ATTEMPTS,
    p_pass_ttl_seconds: REQUEST_PASS_TTL_SECONDS,
  })
  if (error) throw error
  if (!expiresAt) return json(400, INVALID, cors)

  return json(200, { ok: true, pass, expiresAt }, cors)
})

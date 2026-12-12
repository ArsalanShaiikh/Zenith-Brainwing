// POST { pass }                   → { valid: true, expiresAt } | { valid: false }
// POST { pass, action: 'revoke' } → { ok: true }   (server-side logout)
// The start screen calls this on each visit to confirm the stored pass is
// still live: unexpired, and not deleted from otp_gate.passes by the owner.
// Deploy with --no-verify-jwt (see supabase/config.toml).

import { PASS_RE, passHash } from '../_shared/otp.ts'
import { adminClient, env, json, serve } from '../_shared/http.ts'

serve(async ({ body, cors }) => {
  const pass = body.pass
  if (typeof pass !== 'string' || !PASS_RE.test(pass)) {
    return json(200, body.action === 'revoke' ? { ok: true } : { valid: false }, cors)
  }

  const hash = await passHash(env('OTP_HASH_SECRET'), pass)
  const db = adminClient()

  if (body.action === 'revoke') {
    const { error } = await db.rpc('otp_gate_revoke_pass', { p_pass_hash: hash })
    if (error) throw error
    return json(200, { ok: true }, cors)
  }

  const { data: expiresAt, error } = await db.rpc('otp_gate_check_pass', { p_pass_hash: hash })
  if (error) throw error
  return json(200, expiresAt ? { valid: true, expiresAt } : { valid: false }, cors)
})

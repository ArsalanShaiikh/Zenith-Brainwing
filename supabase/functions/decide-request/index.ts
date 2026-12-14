// The owner's Accept / Decline for an access request.
//
// POST { token, action }  from the emailed link (/admin/decide?t=...). The
//                          token itself is the permission: 256-bit, only its
//                          hash stored, valid 24 hours.
// POST { id, action }     from the /admin Access List; needs the signed-in
//                          admin's session (sent automatically by supabase-js).
//
// action: 'view'    → { email, status, createdAt, decidedAt }
//         'accept'  → the same + { code, codeExpiresAt }: the 6-digit code
//                     to give the visitor. Shown once; accepting again makes
//                     a new one (the old one stops working).
//         'decline' → the same, status 'declined'.
// Unknown, too old (24 h) or not allowed → 404 { error: 'not_found' }.
// Deploy with --no-verify-jwt (see supabase/config.toml).

import { PASS_RE, REQUEST_CODE_TTL_SECONDS, codeHash, decisionHash, generateCode } from '../_shared/otp.ts'
import { adminClient, adminUser, env, json, serve } from '../_shared/http.ts'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const NOT_FOUND = { error: 'not_found', message: 'This request link has expired or is not valid.' }

serve(async ({ req, body, cors }) => {
  const action = body.action
  if (action !== 'view' && action !== 'accept' && action !== 'decline') {
    return json(400, { error: 'bad_request', message: 'Something went wrong. Please try again.' }, cors)
  }

  const secret = env('OTP_HASH_SECRET')
  const db = adminClient()

  let tokenHash: string | null = null
  let id: string | null = null

  if (typeof body.token === 'string') {
    if (!PASS_RE.test(body.token)) return json(404, NOT_FOUND, cors)
    tokenHash = await decisionHash(secret, body.token)
  } else if (typeof body.id === 'string' && UUID_RE.test(body.id)) {
    if (!(await adminUser(req, db))) {
      return json(401, { error: 'not_signed_in', message: 'Please sign in to /admin again.' }, cors)
    }
    id = body.id
  } else {
    return json(404, NOT_FOUND, cors)
  }

  // Looked up first so the code can be bound to the request's email.
  const { data: found, error: findErr } = await db.rpc('otp_gate_request_decide', {
    p_token_hash: tokenHash,
    p_id: id,
    p_action: 'view',
    p_code_hash: null,
    p_code_ttl_seconds: null,
  })
  if (findErr) throw findErr
  const request = Array.isArray(found) ? found[0] : null
  if (!request) return json(404, NOT_FOUND, cors)

  const shape = (r: Record<string, unknown>) => ({
    email: r.email,
    status: r.status,
    createdAt: r.created_at,
    decidedAt: r.decided_at,
    codeExpiresAt: r.code_expires_at,
  })

  if (action === 'view') return json(200, shape(request), cors)

  const code = action === 'accept' ? generateCode() : null
  const { data: decided, error } = await db.rpc('otp_gate_request_decide', {
    p_token_hash: tokenHash,
    p_id: id,
    p_action: action,
    p_code_hash: code ? await codeHash(secret, String(request.email), code) : null,
    p_code_ttl_seconds: code ? REQUEST_CODE_TTL_SECONDS : null,
  })
  if (error) throw error
  const row = Array.isArray(decided) ? decided[0] : null
  if (!row) return json(404, NOT_FOUND, cors)

  return json(200, code ? { ...shape(row), code } : shape(row), cors)
})

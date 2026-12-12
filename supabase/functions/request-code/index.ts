// POST { email } → emails a fresh 6-digit code to OWNER_EMAIL (never to the
// visitor). The visitor gets the code from the owner and sends it to
// verify-code. Deploy with --no-verify-jwt (see supabase/config.toml).

import {
  CODE_TTL_SECONDS,
  LIMITS,
  clientIp,
  codeHash,
  escapeHtml,
  generateCode,
  normalizeEmail,
} from '../_shared/otp.ts'
import { adminClient, env, json, rateLimited, sendCodeToOwner, serve } from '../_shared/http.ts'

serve(async ({ req, body, cors }) => {
  const email = normalizeEmail(body.email)
  if (!email) {
    return json(400, { error: 'invalid_email', message: 'Please enter a valid email address.' }, cors)
  }

  const secret = env('OTP_HASH_SECRET')
  const db = adminClient()

  const blocked = await rateLimited(db, 'request', LIMITS.request, { email, ip: clientIp(req.headers) }, secret)
  if (blocked) {
    return json(
      429,
      { error: 'rate_limited', message: 'Too many requests. Please wait a few minutes and try again.' },
      cors,
    )
  }

  const code = generateCode()
  const { error } = await db.rpc('otp_gate_store_code', {
    p_email: email,
    p_code_hash: await codeHash(secret, email, code),
    p_ttl_seconds: CODE_TTL_SECONDS,
  })
  if (error) throw error

  const minutes = CODE_TTL_SECONDS / 60
  const safeEmail = escapeHtml(email)
  const text = [
    'Someone asked to enter the Zenith site with this email:',
    '',
    `  ${email}`,
    '',
    `Access code: ${code}`,
    '',
    `It works once, for ${minutes} minutes, and only with that email.`,
    'Share it only if you know who asked. If you did not expect this, ignore it.',
  ].join('\n')
  const html = `
    <div style="font-family:Helvetica,Arial,sans-serif;color:#1a1a1a;max-width:480px">
      <p>Someone asked to enter the Zenith site with this email:</p>
      <p style="font-size:16px"><strong>${safeEmail}</strong></p>
      <p>Access code:</p>
      <p style="font-size:32px;letter-spacing:6px;font-weight:bold;margin:8px 0 16px">${code}</p>
      <p style="color:#555">It works once, for ${minutes} minutes, and only with that email.<br>
      Share it only if you know who asked. If you did not expect this, ignore it.</p>
    </div>`

  try {
    await sendCodeToOwner(email, html, text)
  } catch (err) {
    console.error(err)
    return json(
      502,
      { error: 'send_failed', message: "We couldn't send the code just now. Please try again." },
      cors,
    )
  }

  return json(200, { ok: true }, cors)
})

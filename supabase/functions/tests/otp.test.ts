// Unit tests for the OTP gate's pure helpers (../_shared/otp.ts).
// Uses node:test, so it runs under either runtime:
//   node --experimental-strip-types --test supabase/functions/tests/otp.test.ts
//   deno test supabase/functions/tests/otp.test.ts

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CODE_SAMPLE_LIMIT,
  CODE_TTL_SECONDS,
  LIMITS,
  MAX_ATTEMPTS,
  PASS_RE,
  PASS_TTL_SECONDS,
  REQUEST_CODE_TTL_SECONDS,
  REQUEST_PASS_TTL_SECONDS,
  clientIp,
  codeHash,
  corsHeaders,
  decisionHash,
  escapeHtml,
  generateCode,
  generatePassToken,
  hmacHex,
  isCode,
  normalizeEmail,
  parseAllowedOrigins,
  passHash,
  rateKey,
} from '../_shared/otp.ts'

test('policy constants match the spec', () => {
  assert.equal(CODE_TTL_SECONDS, 600)
  assert.equal(MAX_ATTEMPTS, 5)
  assert.equal(PASS_TTL_SECONDS, 7 * 24 * 3600)
  assert.equal(REQUEST_CODE_TTL_SECONDS, 30 * 60)
  assert.equal(REQUEST_PASS_TTL_SECONDS, 2 * 3600)
  for (const kind of ['request', 'verify', 'enter'] as const) {
    assert.deepEqual(LIMITS[kind].map((r) => r.scope).sort(), ['email', 'global', 'ip'])
  }
})

test('codes are six digits and vary', () => {
  const seen = new Set<string>()
  for (let i = 0; i < 2000; i++) {
    const c = generateCode()
    assert.match(c, /^\d{6}$/)
    seen.add(c)
  }
  assert.ok(seen.size > 1900, `too many repeats: ${seen.size} unique of 2000`)
})

test('code sampling limit is unbiased', () => {
  assert.equal(CODE_SAMPLE_LIMIT % 1_000_000, 0)
  assert.ok(CODE_SAMPLE_LIMIT <= 2 ** 32)
  assert.ok(2 ** 32 - CODE_SAMPLE_LIMIT < 1_000_000)
})

test('HMAC-SHA256 matches RFC 4231 test case 2', async () => {
  assert.equal(
    await hmacHex('Jefe', 'what do ya want for nothing?'),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
  )
})

test('code hash is bound to secret, email and code', async () => {
  const base = await codeHash('s1', 'a@b.co', '123456')
  assert.match(base, /^[0-9a-f]{64}$/)
  assert.equal(base, await codeHash('s1', 'a@b.co', '123456'))
  assert.notEqual(base, await codeHash('s2', 'a@b.co', '123456'))
  assert.notEqual(base, await codeHash('s1', 'x@b.co', '123456'))
  assert.notEqual(base, await codeHash('s1', 'a@b.co', '123457'))
})

test('pass and rate hashes never collide with code hashes', async () => {
  assert.notEqual(await passHash('s', 'x'), await hmacHex('s', 'x'))
  assert.notEqual(await decisionHash('s', 'x'), await passHash('s', 'x'))
  assert.notEqual(await rateKey('s', 'email', 'a@b.co'), await rateKey('s', 'ip', 'a@b.co'))
  assert.equal(await rateKey('s', 'global', 'anything'), 'all')
})

test('pass tokens are 43-char base64url and unique', () => {
  const a = generatePassToken()
  const b = generatePassToken()
  assert.match(a, PASS_RE)
  assert.match(b, PASS_RE)
  assert.notEqual(a, b)
})

test('emails are normalised and validated', () => {
  assert.equal(normalizeEmail('  Visitor@Example.COM '), 'visitor@example.com')
  assert.equal(normalizeEmail('a@b.co'), 'a@b.co')
  for (const bad of ['', 'nope', 'a@b', '@b.co', 'a b@c.co', '<x>@y.co', 'a@b.c', 42, null, undefined]) {
    assert.equal(normalizeEmail(bad), null, `accepted ${String(bad)}`)
  }
  assert.equal(normalizeEmail(`${'a'.repeat(250)}@b.co`), null)
})

test('codes must be exactly six digits', () => {
  assert.ok(isCode('000000'))
  assert.ok(isCode('123456'))
  for (const bad of ['12345', '1234567', '12a456', ' 123456', '', 123456, null]) {
    assert.equal(isCode(bad), false, `accepted ${String(bad)}`)
  }
})

test('allowed origins: trimmed, trailing slash ignored', () => {
  const set = parseAllowedOrigins(' https://site.com/ , http://localhost:5173,, ')
  assert.deepEqual([...set], ['https://site.com', 'http://localhost:5173'])
  assert.equal(parseAllowedOrigins(undefined).size, 0)
})

test('CORS only for allowed origins', () => {
  const allowed = parseAllowedOrigins('https://site.com')
  const ok = corsHeaders('https://site.com', allowed)
  assert.equal(ok?.['Access-Control-Allow-Origin'], 'https://site.com')
  assert.equal(ok?.Vary, 'Origin')
  assert.equal(corsHeaders('https://evil.com', allowed), null)
  assert.equal(corsHeaders('https://site.com.evil.com', allowed), null)
  assert.equal(corsHeaders(null, allowed), null)
  assert.equal(corsHeaders('https://site.com', new Set()), null)
})

test('client IP is the first forwarded hop', () => {
  assert.equal(clientIp(new Headers({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' })), '1.2.3.4')
  assert.equal(clientIp(new Headers({ 'x-real-ip': '5.6.7.8' })), '5.6.7.8')
  assert.equal(clientIp(new Headers()), 'unknown')
})

test('HTML escaping', () => {
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;')
})

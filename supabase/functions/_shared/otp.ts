// Pure helpers for the OTP entry gate: no Deno APIs, no network, no secrets
// read from the environment. That keeps them testable on their own (see
// ../tests/otp.test.ts), both under Deno and under Node.

/** How long a code works for. */
export const CODE_TTL_SECONDS = 10 * 60

/** Wrong guesses before a code stops working, even with the right digits. */
export const MAX_ATTEMPTS = 5

/** How long a device stays unlocked after entering a listed email. */
export const PASS_TTL_SECONDS = 7 * 24 * 60 * 60

/** Access requests: how long the code the owner shares stays usable... */
export const REQUEST_CODE_TTL_SECONDS = 30 * 60

/** ...and how long a device stays unlocked after entering it. */
export const REQUEST_PASS_TTL_SECONDS = 2 * 60 * 60

export type RateScope = 'email' | 'ip' | 'global'
export type RateRule = { scope: RateScope; limit: number; window: number }

/**
 * Rate limits (window in seconds). Each one is checked separately, so a busy
 * office IP doesn't block one person's email, and one email can't be hammered
 * from many IPs. "global" caps the whole site, protecting the owner's inbox
 * and the Resend quota.
 */
export const LIMITS: Record<'request' | 'verify' | 'enter', RateRule[]> = {
  // enter-email (allowlist entry). The IP limit is what stops someone
  // trying address after address to find one that is on the list.
  enter: [
    { scope: 'email', limit: 10, window: 15 * 60 },
    { scope: 'ip', limit: 20, window: 60 * 60 },
    { scope: 'global', limit: 500, window: 60 * 60 },
  ],
  request: [
    { scope: 'email', limit: 3, window: 15 * 60 },
    { scope: 'ip', limit: 10, window: 60 * 60 },
    { scope: 'global', limit: 200, window: 60 * 60 },
  ],
  verify: [
    { scope: 'email', limit: 10, window: 15 * 60 },
    { scope: 'ip', limit: 30, window: 60 * 60 },
    { scope: 'global', limit: 1000, window: 60 * 60 },
  ],
}

const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/

/** Lowercased, trimmed email, or null if it doesn't look like one. */
export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const email = raw.trim().toLowerCase()
  if (email.length < 6 || email.length > 254 || !EMAIL_RE.test(email)) return null
  return email
}

/** Exactly six digits. */
export function isCode(raw: unknown): raw is string {
  return typeof raw === 'string' && /^\d{6}$/.test(raw)
}

/**
 * The largest multiple of 1,000,000 that fits below 2^32. Random values at or
 * above it are thrown away, so every code from 000000 to 999999 is equally
 * likely (a plain `% 1_000_000` would favour the low ones slightly).
 */
export const CODE_SAMPLE_LIMIT = 4_294_000_000

/** A uniformly random 6-digit code from the platform's secure RNG. */
export function generateCode(): string {
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    if (buf[0] < CODE_SAMPLE_LIMIT) return String(buf[0] % 1_000_000).padStart(6, '0')
  }
}

/** A pass token: 32 random bytes, base64url, 43 characters. */
export const PASS_RE = /^[A-Za-z0-9_-]{43}$/

export function generatePassToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const encoder = new TextEncoder()

/** HMAC-SHA256 of `message` under `secret`, as lowercase hex. */
export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('')
}

// Each hash gets its own prefix, so a value hashed for one purpose can never
// stand in for another.

/** What is stored for a code: bound to the email it was requested for. */
export const codeHash = (secret: string, email: string, code: string) =>
  hmacHex(secret, `code:${email}:${code}`)

/** What is stored for a pass token. */
export const passHash = (secret: string, token: string) => hmacHex(secret, `pass:${token}`)

/** What is stored for the token in the owner's Accept/Decline link. */
export const decisionHash = (secret: string, token: string) => hmacHex(secret, `decide:${token}`)

/** Rate-limit key: emails and IPs are never stored in the clear. */
export const rateKey = (secret: string, scope: RateScope, value: string) =>
  scope === 'global' ? Promise.resolve('all') : hmacHex(secret, `rate:${scope}:${value}`)

/** "https://a.com/, http://localhost:5173" → Set{"https://a.com", "http://localhost:5173"} */
export function parseAllowedOrigins(raw: string | undefined | null): Set<string> {
  return new Set(
    (raw ?? '')
      .split(',')
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  )
}

/**
 * CORS headers for an allowed origin, or null when the origin isn't on the
 * list (or the request has none, which is how non-browser clients look).
 */
export function corsHeaders(origin: string | null, allowed: Set<string>): Record<string, string> | null {
  if (!origin || !allowed.has(origin)) return null
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  }
}

/** The caller's IP as Supabase's edge passes it on (first x-forwarded-for hop). */
export function clientIp(headers: Headers): string {
  const first = headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  return first || headers.get('x-real-ip')?.trim() || 'unknown'
}

/** Minimal HTML escaping for the owner email body. */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

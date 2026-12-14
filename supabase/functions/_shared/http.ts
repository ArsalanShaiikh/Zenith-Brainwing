// Runtime plumbing shared by request-code, verify-code and check-pass:
// origin check + CORS, JSON in/out, the service-role database client, the
// rate-limit call and the owner email. Runs on Supabase Edge (Deno).

import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2'
import { corsHeaders, parseAllowedOrigins, rateKey, type RateRule } from './otp.ts'

/** A required secret. A missing one is a setup mistake, so it fails loudly. */
export function env(name: string): string {
  const value = Deno.env.get(name)
  if (!value) throw new Error(`Missing secret: ${name}`)
  return value
}

/**
 * The service-role key Supabase injects into every function. Older projects
 * get SUPABASE_SERVICE_ROLE_KEY; projects on the newer API keys get
 * SUPABASE_SECRET_KEYS (JSON). Either works.
 */
function serviceKey(): string {
  const legacy = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (legacy) return legacy
  const keys = Deno.env.get('SUPABASE_SECRET_KEYS')
  if (keys) {
    try {
      const parsed = JSON.parse(keys)
      const first = typeof parsed === 'string' ? parsed : parsed?.default ?? Object.values(parsed ?? {})[0]
      if (typeof first === 'string' && first) return first
    } catch {
      /* fall through to the error below */
    }
  }
  throw new Error('Missing service role key (SUPABASE_SERVICE_ROLE_KEY / SUPABASE_SECRET_KEYS)')
}

export function adminClient(): SupabaseClient {
  return createClient(env('SUPABASE_URL'), serviceKey(), {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

export function json(status: number, data: unknown, cors: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

type Ctx = { req: Request; body: Record<string, unknown>; cors: Record<string, string> }

/**
 * Serve a POST-only JSON endpoint that answers only the site's own origins
 * (ALLOWED_ORIGINS). Anything else gets 403 before any work is done.
 * Unexpected errors are logged and come back as one generic message.
 */
export function serve(handler: (ctx: Ctx) => Promise<Response>) {
  Deno.serve(async (req) => {
    const cors = corsHeaders(req.headers.get('origin'), parseAllowedOrigins(Deno.env.get('ALLOWED_ORIGINS')))
    if (!cors) return json(403, { error: 'origin_not_allowed' })
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
    if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' }, cors)

    let body: Record<string, unknown>
    try {
      const parsed = await req.json()
      body = parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return json(400, { error: 'bad_request', message: 'Something went wrong. Please try again.' }, cors)
    }

    try {
      return await handler({ req, body, cors })
    } catch (err) {
      console.error(err)
      return json(500, { error: 'server_error', message: 'Something went wrong. Please try again.' }, cors)
    }
  })
}

/**
 * Count this call against every rule. Returns null when allowed, or the scope
 * ('email' | 'ip' | 'global') that is over its limit.
 */
export async function rateLimited(
  db: SupabaseClient,
  kind: 'request' | 'verify' | 'enter',
  rules: RateRule[],
  values: { email: string; ip: string },
  secret: string,
): Promise<string | null> {
  const payload = await Promise.all(
    rules.map(async (r) => ({
      scope: r.scope,
      key: await rateKey(secret, r.scope, r.scope === 'email' ? values.email : values.ip),
      limit: r.limit,
      window: r.window,
    })),
  )
  const { data, error } = await db.rpc('otp_gate_rate_check', { p_kind: kind, p_rules: payload })
  if (error) throw error
  return data === 'ok' ? null : String(data)
}

/** Email the owner (OWNER_EMAIL, never the visitor) about a visitor, through Resend. */
export async function emailOwner(visitorEmail: string, html: string, text: string) {
  const to = env('OWNER_EMAIL')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env('RESEND_API_KEY')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: env('RESEND_FROM'),
      to,
      subject: `Zenith access request: ${visitorEmail}`,
      html,
      text,
      headers: { 'X-Entity-Ref-ID': crypto.randomUUID() }, // stops Gmail threading the requests together
    }),
  })

  if (!res.ok) {
    throw new Error(`Resend ${res.status}: ${await res.text()}`)
  }
}

/**
 * The signed-in /admin user behind this request, from its Authorization
 * header, or null. Anonymous Auth users don't count. (Functions here run
 * with Verify JWT off, so this is the check.)
 */
export async function adminUser(req: Request, db: SupabaseClient): Promise<{ id: string } | null> {
  const jwt = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim()
  if (!jwt) return null
  const { data, error } = await db.auth.getUser(jwt)
  const user = data?.user
  if (error || !user || user.is_anonymous) return null
  return { id: user.id }
}

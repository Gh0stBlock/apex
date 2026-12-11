// Public, auditable Apex telemetry Cloudflare Worker.
// Never reads CF-Connecting-IP, User-Agent, or any identifying header.
// Only reads request.cf?.country (2-letter ISO code) for aggregate regional breakdowns.

export interface AnalyticsEngineDataset {
  writeDataPoint(point: { blobs?: string[]; doubles?: number[]; indexes?: string[] }): void
}

export interface D1DatabaseLike {
  prepare(query: string): { bind(...values: unknown[]): { all<T = Record<string, unknown>>(): Promise<{ results: T[] }>; run(): Promise<unknown> }; all<T = Record<string, unknown>>(): Promise<{ results: T[] }> }
}

export interface Env {
  TELEMETRY_AE?: AnalyticsEngineDataset
  TELEMETRY_DB?: D1DatabaseLike
  LATEST_VERSION?: string
  RELEASE_URL?: string
}

export const MAX_BODY_BYTES = 2048
export const SUPPRESSION_THRESHOLD = 10

const TIER0_KEYS = new Set(['v', 'arch', 'os', 'ch', 'd', 'w', 'm', 'c'])
const TIER1_KEYS = new Set([
  'schema', 'v', 'os', 'arch', 'lang', 'c', 'd', 'w', 'm', 'providers', 'accounts',
  'models', 'modules', 'iphone', 'agentChatPeople', 'cloud', 'autoSwitch', 'permDefault',
  'activity', 'onboarding', 'crashes'
])
const PROVIDERS = new Set(['claude', 'codex', 'antigravity', 'api'])
const MODULES = new Set(['delivery', 'githubBridge', 'testWallet', 'jarvis', 'design', 'remote'])
const MODELS = new Set(['claude-opus', 'claude-sonnet', 'claude-haiku', 'gpt-5', 'o3', 'o4', 'gemini-pro', 'gemini-flash', 'other'])
const ACCOUNTS = new Set(['0', '1', '2', '3+'])
const IPHONE = new Set(['off', 'enabled', 'paired'])
const PEOPLE = new Set(['0', '1', '2-5', '6+'])
const CLOUD = new Set(['0', '1', '2+'])
const PERM = new Set(['manual', 'acceptEdits', 'plan', 'auto', 'bypass'])
const ACTIVITY = new Set(['0', '1-5', '6-20', '21+'])
const ONBOARDING = new Set(['welcome', 'account', 'engine', 'workspace', 'done'])
const CRASH_KEYS = ['renderer', 'main', 'engineExit', 'bridge'] as const

const isVersion = (v: unknown): v is string => typeof v === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v) && v.length <= 32
const isToken = (v: unknown): v is string => typeof v === 'string' && /^[0-9A-Za-z._-]{1,16}$/.test(v)
const isMonth = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}$/.test(v)
const isBit = (v: unknown): v is 0 | 1 => v === 0 || v === 1
const isEnumList = (v: unknown, allowed: Set<string>, max = 12): v is string[] =>
  Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && allowed.has(x))

export function validateTier0(params: URLSearchParams): { ok: true; data: Record<string, string> } | { ok: false; error: string } {
  const data: Record<string, string> = {}
  for (const [key, value] of params.entries()) {
    if (!TIER0_KEYS.has(key)) return { ok: false, error: `unknown_key:${key}` }
    data[key] = value
  }
  if (!isVersion(data.v) || !isToken(data.arch) || !isToken(data.os) || (data.ch !== 'stable' && data.ch !== 'beta')) {
    return { ok: false, error: 'invalid_base_fields' }
  }
  for (const flag of ['d', 'w', 'm']) {
    if (data[flag] !== undefined && data[flag] !== '0' && data[flag] !== '1') return { ok: false, error: `invalid_${flag}` }
  }
  if (data.c !== undefined && !isMonth(data.c)) return { ok: false, error: 'invalid_cohort' }
  return { ok: true, data }
}

export function validateTier1(raw: unknown): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'invalid_object' }
  const body = raw as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (!TIER1_KEYS.has(key)) return { ok: false, error: `unknown_key:${key}` }
  }
  if (
    body.schema !== 1 || !isVersion(body.v) || !isToken(body.os) || !isToken(body.arch) ||
    (body.lang !== 'fr' && body.lang !== 'en') || !isMonth(body.c) || !isBit(body.d) || !isBit(body.w) || !isBit(body.m) ||
    !isEnumList(body.providers, PROVIDERS) || typeof body.accounts !== 'string' || !ACCOUNTS.has(body.accounts) ||
    !isEnumList(body.models, MODELS) || !isEnumList(body.modules, MODULES) ||
    typeof body.iphone !== 'string' || !IPHONE.has(body.iphone) ||
    typeof body.agentChatPeople !== 'string' || !PEOPLE.has(body.agentChatPeople) ||
    typeof body.cloud !== 'string' || !CLOUD.has(body.cloud) || typeof body.autoSwitch !== 'boolean' ||
    typeof body.permDefault !== 'string' || !PERM.has(body.permDefault) ||
    typeof body.activity !== 'string' || !ACTIVITY.has(body.activity) ||
    typeof body.onboarding !== 'string' || !ONBOARDING.has(body.onboarding)
  ) return { ok: false, error: 'invalid_schema' }
  const crashes = body.crashes
  if (!crashes || typeof crashes !== 'object' || Array.isArray(crashes)) return { ok: false, error: 'invalid_crashes' }
  const crashObj = crashes as Record<string, unknown>
  for (const k of Object.keys(crashObj)) if (!(CRASH_KEYS as readonly string[]).includes(k)) return { ok: false, error: `unknown_crash:${k}` }
  for (const k of CRASH_KEYS) {
    const n = crashObj[k]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 999) return { ok: false, error: `invalid_crash:${k}` }
  }
  return { ok: true, data: body }
}

/** Suppresses any aggregate cell under SUPPRESSION_THRESHOLD (10) to prevent small-N re-identification. */
export function suppressSmallCells<T extends { count: number }>(rows: readonly T[]): T[] {
  return rows.filter((row) => typeof row.count === 'number' && row.count >= SUPPRESSION_THRESHOLD)
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } })

export default {
  async fetch(request: Request & { cf?: { country?: string } }, env: Env = {}): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/v1/update') {
      const parsed = validateTier0(url.searchParams)
      if (!parsed.ok) return json({ error: parsed.error }, 400)
      const d = parsed.data
      if (d.d !== undefined) {
        env.TELEMETRY_AE?.writeDataPoint({
          blobs: ['tier0', d.v, d.arch, d.os, d.ch, d.c ?? ''],
          doubles: [Number(d.d), Number(d.w ?? '0'), Number(d.m ?? '0')],
          indexes: [d.v]
        })
      }
      return json({
        latestVersion: env.LATEST_VERSION ?? d.v,
        releaseUrl: env.RELEASE_URL ?? 'https://github.com/Gh0stBlock/apex/releases/latest',
        channel: d.ch
      })
    }

    if (request.method === 'POST' && url.pathname === '/v1/usage') {
      const rawText = await request.text()
      if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) return json({ error: 'payload_too_large' }, 413)
      let body: unknown
      try { body = JSON.parse(rawText) } catch { return json({ error: 'invalid_json' }, 400) }
      const parsed = validateTier1(body)
      if (!parsed.ok) return json({ error: parsed.error }, 400)
      const p = parsed.data
      const country = typeof request.cf?.country === 'string' && /^[A-Z]{2}$/.test(request.cf.country) ? request.cf.country : 'XX'
      env.TELEMETRY_AE?.writeDataPoint({
        blobs: ['tier1', String(p.v), String(p.arch), String(p.os), String(p.lang), String(p.c), country, String(p.accounts), String(p.iphone), String(p.activity), String(p.onboarding)],
        doubles: [Number(p.d), Number(p.w), Number(p.m)],
        indexes: [String(p.v)]
      })
      return new Response(null, { status: 204 })
    }

    if (request.method === 'GET' && url.pathname === '/v1/stats') {
      const rawRows = env.TELEMETRY_DB
        ? (await env.TELEMETRY_DB.prepare('SELECT day, metric, bucket, count FROM daily_rollups WHERE count >= ? ORDER BY day DESC LIMIT 500').bind(SUPPRESSION_THRESHOLD).all<{ day: string; metric: string; bucket: string; count: number }>()).results
        : []
      return json({
        suppressionThreshold: SUPPRESSION_THRESHOLD,
        rollups: suppressSmallCells(rawRows)
      })
    }

    return json({ error: 'not_found' }, 404)
  }
}

// Ethical zero-identifier telemetry schema & pure payload builders (Tier 0 + Tier 1).
// Exact same builders power both outbound pings and the Settings/Onboarding live JSON preview.

export const TIER0_BASE_KEYS = ['v', 'arch', 'os', 'ch'] as const
export const TIER0_COUNTING_KEYS = ['d', 'w', 'm', 'c'] as const
export const TIER0_ALLOWED_KEYS = [...TIER0_BASE_KEYS, ...TIER0_COUNTING_KEYS] as const

export const TIER1_ALLOWED_KEYS = [
  'schema', 'v', 'os', 'arch', 'lang', 'c', 'd', 'w', 'm',
  'providers', 'accounts', 'models', 'modules', 'iphone', 'agentChatPeople',
  'cloud', 'autoSwitch', 'permDefault', 'activity', 'onboarding', 'crashes'
] as const

export const TELEMETRY_PROVIDERS = ['claude', 'codex', 'antigravity', 'api'] as const
export type TelemetryProvider = (typeof TELEMETRY_PROVIDERS)[number]

export const TELEMETRY_MODULES = ['delivery', 'githubBridge', 'testWallet', 'jarvis', 'design', 'remote'] as const
export type TelemetryModuleId = (typeof TELEMETRY_MODULES)[number]

export const TELEMETRY_MODEL_FAMILIES = [
  'claude-opus', 'claude-sonnet', 'claude-haiku', 'gpt-5', 'o3', 'o4', 'gemini-pro', 'gemini-flash', 'other'
] as const
export type TelemetryModelFamily = (typeof TELEMETRY_MODEL_FAMILIES)[number]

export type AccountsBucket = '0' | '1' | '2' | '3+'
export type IphoneStatus = 'off' | 'enabled' | 'paired'
export type AgentChatPeopleBucket = '0' | '1' | '2-5' | '6+'
export type CloudBucket = '0' | '1' | '2+'
export type PermDefaultBucket = 'manual' | 'acceptEdits' | 'plan' | 'auto' | 'bypass'
export type ActivityBucket = '0' | '1-5' | '6-20' | '21+'
export type OnboardingStage = 'welcome' | 'account' | 'engine' | 'workspace' | 'done'
export type CrashCategory = 'renderer' | 'main' | 'engineExit' | 'bridge'
export type CrashCounts = Record<CrashCategory, number>

export interface TelemetryPrefs {
  updateCheckEnabled: boolean
  anonymousInstallCount: boolean
  usageSummaryOptIn: boolean
  silenceEngineTelemetry: boolean
  onboardingPrompted?: boolean
}

export const DEFAULT_TELEMETRY_PREFS: Readonly<TelemetryPrefs> = Object.freeze({
  updateCheckEnabled: true,
  anonymousInstallCount: true,
  usageSummaryOptIn: false,
  silenceEngineTelemetry: false,
  onboardingPrompted: false
})

export interface TelemetrySignals {
  version: string
  osMajor: string
  arch: string
  channel: 'stable' | 'beta'
  lang: 'fr' | 'en'
  providers: readonly TelemetryProvider[]
  accountCount: number
  models: readonly string[]
  modules: readonly string[]
  iphone: IphoneStatus
  agentChatPeopleCount: number
  cloudCount: number
  autoSwitch: boolean
  permDefault: string
  activeConversationsToday: number
  onboarding: OnboardingStage
  crashes: CrashCounts
}

export interface LocalPeriodFlags {
  d: 0 | 1
  w: 0 | 1
  m: 0 | 1
  c: string
}

export interface Tier0Query {
  v: string
  arch: string
  os: string
  ch: 'stable' | 'beta'
  d?: '0' | '1'
  w?: '0' | '1'
  m?: '0' | '1'
  c?: string
}

export interface Tier1Payload {
  schema: 1
  v: string
  os: string
  arch: string
  lang: 'fr' | 'en'
  c: string
  d: 0 | 1
  w: 0 | 1
  m: 0 | 1
  providers: TelemetryProvider[]
  accounts: AccountsBucket
  models: TelemetryModelFamily[]
  modules: TelemetryModuleId[]
  iphone: IphoneStatus
  agentChatPeople: AgentChatPeopleBucket
  cloud: CloudBucket
  autoSwitch: boolean
  permDefault: PermDefaultBucket
  activity: ActivityBucket
  onboarding: OnboardingStage
  crashes: CrashCounts
}

export interface TelemetryLogEntry {
  at: string
  tier: 0 | 1
  endpoint: string
  payload: Tier0Query | Tier1Payload
}

export interface TelemetryPreview {
  endpoint: string
  tier0Url: string
  tier0Query: Tier0Query
  tier1Payload: Tier1Payload
}

export interface TelemetryStateView {
  prefs: TelemetryPrefs
  officialBuild: boolean
  dntEnabled: boolean
  apexTelemetryDisabled: boolean
  envBlocked: boolean
  endpoint: string
  log: TelemetryLogEntry[]
}

export interface PublicUpdateStatus {
  repo: string
  currentVersion: string
  latestVersion?: string
  releaseUrl?: string
  releaseName?: string
  publishedAt?: string
  available: boolean
  checking: boolean
  checkedAt?: number
  error?: string
}

export function sanitizeTelemetryPrefs(raw: unknown, fallback: TelemetryPrefs = DEFAULT_TELEMETRY_PREFS): TelemetryPrefs {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const keys = ['updateCheckEnabled', 'anonymousInstallCount', 'usageSummaryOptIn', 'silenceEngineTelemetry', 'onboardingPrompted'] as const
  return Object.fromEntries(
    keys.map(key => [key, typeof input[key] === 'boolean' ? input[key] : fallback[key]])
  ) as unknown as TelemetryPrefs
}

export function isTelemetryEnvBlocked(env: Record<string, string | undefined> = {}): {
  dntEnabled: boolean
  apexTelemetryDisabled: boolean
  blocked: boolean
} {
  const dntEnabled = env.DO_NOT_TRACK === '1'
  const apexTelemetryDisabled = env.APEX_TELEMETRY === '0'
  return { dntEnabled, apexTelemetryDisabled, blocked: dntEnabled || apexTelemetryDisabled }
}

/** Optional opt-out env flags applied to child AI engine processes when enabled by the user. */
export function engineTelemetryEnv(prefs: Pick<TelemetryPrefs, 'silenceEngineTelemetry'>): Record<string, string> {
  if (!prefs.silenceEngineTelemetry) return {}
  return {
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
  }
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function utcMonth(date: Date): string {
  return date.toISOString().slice(0, 7)
}

/** ISO-8601 week string in UTC (e.g. "2026-W50"). */
export function isoWeek(date: Date): string {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()))
  const day = target.getUTCDay() || 7
  target.setUTCDate(target.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

export function bucketAccounts(count: number): AccountsBucket {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count === 1) return '1'
  if (count === 2) return '2'
  return '3+'
}

export function bucketAgentChatPeople(count: number): AgentChatPeopleBucket {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count === 1) return '1'
  if (count <= 5) return '2-5'
  return '6+'
}

export function bucketCloud(count: number): CloudBucket {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count === 1) return '1'
  return '2+'
}

export function bucketActivity(count: number): ActivityBucket {
  if (!Number.isFinite(count) || count <= 0) return '0'
  if (count <= 5) return '1-5'
  if (count <= 20) return '6-20'
  return '21+'
}

export function mapPermDefault(mode: string | undefined): PermDefaultBucket {
  switch (mode) {
    case 'acceptEdits': return 'acceptEdits'
    case 'plan': return 'plan'
    case 'auto': return 'auto'
    case 'bypassPermissions':
    case 'bypass': return 'bypass'
    default: return 'manual'
  }
}

export function mapModelFamily(model: string): TelemetryModelFamily {
  const lower = model.toLowerCase()
  if (lower.includes('opus')) return 'claude-opus'
  if (lower.includes('sonnet')) return 'claude-sonnet'
  if (lower.includes('haiku')) return 'claude-haiku'
  if (lower.includes('gpt-5') || lower.includes('codex')) return 'gpt-5'
  if (/\bo3\b|^o3[-_]/.test(lower)) return 'o3'
  if (/\bo4\b|^o4[-_]/.test(lower)) return 'o4'
  if (lower.includes('gemini') && lower.includes('flash')) return 'gemini-flash'
  if (lower.includes('gemini')) return 'gemini-pro'
  return 'other'
}

/** Excludes developer-only ids such as apexChats and any unknown/custom module names. */
export function sanitizeTelemetryModules(ids: readonly string[]): TelemetryModuleId[] {
  const allowed = new Set<string>(TELEMETRY_MODULES)
  return [...new Set(ids.filter((id): id is TelemetryModuleId => allowed.has(id)))].sort()
}

function cleanVersion(value: string): string {
  return value.replace(/^v/i, '').replace(/[^0-9A-Za-z.+-]/g, '').slice(0, 32) || '0.0.0'
}

function cleanShortToken(value: string, fallback: string): string {
  return value.replace(/[^0-9A-Za-z._-]/g, '').slice(0, 16) || fallback
}

function cleanMonth(value: string): string {
  return /^\d{4}-\d{2}$/.test(value) ? value : '2026-01'
}

export function buildTier0Query(
  signals: Pick<TelemetrySignals, 'version' | 'arch' | 'osMajor' | 'channel'>,
  flags: LocalPeriodFlags,
  includeCountingFlags: boolean
): Tier0Query {
  const base: Tier0Query = {
    v: cleanVersion(signals.version),
    arch: cleanShortToken(signals.arch, 'unknown'),
    os: cleanShortToken(signals.osMajor, '0'),
    ch: signals.channel === 'beta' ? 'beta' : 'stable'
  }
  if (!includeCountingFlags) return base
  return {
    ...base,
    d: flags.d ? '1' : '0',
    w: flags.w ? '1' : '0',
    m: flags.m ? '1' : '0',
    c: cleanMonth(flags.c)
  }
}

export function formatTier0Url(endpoint: string, query: Tier0Query): string {
  const base = endpoint.replace(/\/+$/, '')
  const params = new URLSearchParams()
  for (const key of TIER0_ALLOWED_KEYS) {
    const val = query[key]
    if (val !== undefined) params.set(key, val)
  }
  return `${base}/v1/update?${params.toString()}`
}

export function buildTier1Payload(signals: TelemetrySignals, flags: LocalPeriodFlags): Tier1Payload {
  const allowedProviders = new Set<string>(TELEMETRY_PROVIDERS)
  const providers = [...new Set(signals.providers.filter((p): p is TelemetryProvider => allowedProviders.has(p)))].sort()
  const models = [...new Set(signals.models.map(mapModelFamily))].sort()
  const clamp = (n: number) => (Number.isFinite(n) && n > 0 ? Math.min(999, Math.floor(n)) : 0)
  return {
    schema: 1,
    v: cleanVersion(signals.version),
    os: cleanShortToken(signals.osMajor, '0'),
    arch: cleanShortToken(signals.arch, 'unknown'),
    lang: signals.lang === 'fr' ? 'fr' : 'en',
    c: cleanMonth(flags.c),
    d: flags.d ? 1 : 0,
    w: flags.w ? 1 : 0,
    m: flags.m ? 1 : 0,
    providers,
    accounts: bucketAccounts(signals.accountCount),
    models,
    modules: sanitizeTelemetryModules(signals.modules),
    iphone: signals.iphone === 'paired' || signals.iphone === 'enabled' ? signals.iphone : 'off',
    agentChatPeople: bucketAgentChatPeople(signals.agentChatPeopleCount),
    cloud: bucketCloud(signals.cloudCount),
    autoSwitch: signals.autoSwitch === true,
    permDefault: mapPermDefault(signals.permDefault),
    activity: bucketActivity(signals.activeConversationsToday),
    onboarding: signals.onboarding,
    crashes: {
      renderer: clamp(signals.crashes.renderer),
      main: clamp(signals.crashes.main),
      engineExit: clamp(signals.crashes.engineExit),
      bridge: clamp(signals.crashes.bridge)
    }
  }
}

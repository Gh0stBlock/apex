// Zero-identifier telemetry client (<150 lines). No third-party SDK; imports nothing from conversations,
// workspace, accounts or wallet code. Receives only narrow enums/counts via getSignals().

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { CORE_CONFIG } from '../core/config'
import {
  buildTier0Query, buildTier1Payload, DEFAULT_TELEMETRY_PREFS, formatTier0Url,
  isTelemetryEnvBlocked, isoWeek, sanitizeTelemetryPrefs, utcDay, utcMonth,
  type CrashCategory, type CrashCounts, type LocalPeriodFlags, type TelemetryLogEntry,
  type TelemetryPrefs, type TelemetryPreview, type TelemetrySignals, type TelemetryStateView
} from '../shared/telemetry'

interface StoredState {
  prefs: TelemetryPrefs
  installMonth: string
  lastCheckDay?: string
  lastWeek?: string
  lastMonth?: string
  lastTier1Day?: string
  crashes: CrashCounts
}

const MAX_LOG = 10
const EMPTY_CRASHES: CrashCounts = { renderer: 0, main: 0, engineExit: 0, bridge: 0 }

export interface TelemetryManagerOptions {
  dataDir: string
  getSignals: (crashes: CrashCounts) => TelemetrySignals
  officialBuild?: boolean
  endpoint?: string
  env?: Record<string, string | undefined>
  fetchImpl?: typeof fetch
  now?: () => Date
}

export class TelemetryManager {
  private readonly statePath: string
  private readonly logPath: string
  private readonly officialBuild: boolean
  private readonly endpoint: string
  private readonly env: Record<string, string | undefined>
  private readonly fetchImpl: typeof fetch
  private readonly now: () => Date
  private readonly getSignals: (crashes: CrashCounts) => TelemetrySignals
  private stored: StoredState
  private log: TelemetryLogEntry[]
  private timer: NodeJS.Timeout | null = null

  constructor(options: TelemetryManagerOptions) {
    mkdirSync(options.dataDir, { recursive: true })
    this.statePath = join(options.dataDir, 'telemetry-state.json')
    this.logPath = join(options.dataDir, 'telemetry-log.json')
    this.officialBuild = options.officialBuild ?? CORE_CONFIG.officialBuild
    this.endpoint = (options.endpoint ?? CORE_CONFIG.telemetryEndpoint).replace(/\/+$/, '')
    this.env = options.env ?? process.env
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => new Date())
    this.getSignals = options.getSignals
    this.stored = this.loadState()
    this.log = this.loadLog()
  }

  private loadState(): StoredState {
    const month = utcMonth(this.now())
    if (!existsSync(this.statePath)) return { prefs: { ...DEFAULT_TELEMETRY_PREFS }, installMonth: month, crashes: { ...EMPTY_CRASHES } }
    try {
      const r = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<StoredState>
      return {
        prefs: sanitizeTelemetryPrefs(r.prefs),
        installMonth: typeof r.installMonth === 'string' && /^\d{4}-\d{2}$/.test(r.installMonth) ? r.installMonth : month,
        lastCheckDay: typeof r.lastCheckDay === 'string' ? r.lastCheckDay : undefined,
        lastWeek: typeof r.lastWeek === 'string' ? r.lastWeek : undefined,
        lastMonth: typeof r.lastMonth === 'string' ? r.lastMonth : undefined,
        lastTier1Day: typeof r.lastTier1Day === 'string' ? r.lastTier1Day : undefined,
        crashes: { ...EMPTY_CRASHES, ...(r.crashes ?? {}) }
      }
    } catch { return { prefs: { ...DEFAULT_TELEMETRY_PREFS }, installMonth: month, crashes: { ...EMPTY_CRASHES } } }
  }

  private loadLog(): TelemetryLogEntry[] {
    if (!existsSync(this.logPath)) return []
    try { const parsed = JSON.parse(readFileSync(this.logPath, 'utf8')); return Array.isArray(parsed) ? (parsed as TelemetryLogEntry[]).slice(-MAX_LOG) : [] }
    catch { return [] }
  }

  private save(path: string, value: unknown): void { const tmp = `${path}.tmp`; writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 }); renameSync(tmp, path) }
  private flags(date: Date): LocalPeriodFlags {
    return { d: this.stored.lastCheckDay !== utcDay(date) ? 1 : 0, w: this.stored.lastWeek !== isoWeek(date) ? 1 : 0, m: this.stored.lastMonth !== utcMonth(date) ? 1 : 0, c: this.stored.installMonth }
  }

  getState(): TelemetryStateView {
    const env = isTelemetryEnvBlocked(this.env)
    return { prefs: { ...this.stored.prefs }, officialBuild: this.officialBuild, dntEnabled: env.dntEnabled, apexTelemetryDisabled: env.apexTelemetryDisabled, envBlocked: env.blocked, endpoint: this.endpoint, log: [...this.log] }
  }

  setPrefs(patch: Partial<TelemetryPrefs>): TelemetryStateView {
    this.stored.prefs = sanitizeTelemetryPrefs({ ...this.stored.prefs, ...patch }, this.stored.prefs)
    this.save(this.statePath, this.stored)
    return this.getState()
  }

  recordCrash(category: CrashCategory): void { this.stored.crashes[category] = (this.stored.crashes[category] ?? 0) + 1; this.save(this.statePath, this.stored) }

  /** Uses the exact same builders as sendDailyIfDue() so preview is byte-identical. */
  preview(): TelemetryPreview {
    const env = isTelemetryEnvBlocked(this.env), flags = this.flags(this.now()), signals = this.getSignals(this.stored.crashes)
    const tier0Query = buildTier0Query(signals, flags, this.stored.prefs.anonymousInstallCount && !env.blocked)
    return { endpoint: this.endpoint, tier0Url: formatTier0Url(this.endpoint, tier0Query), tier0Query, tier1Payload: buildTier1Payload(signals, flags) }
  }

  async sendDailyIfDue(): Promise<{ tier0Sent: boolean; tier1Sent: boolean }> {
    const out = { tier0Sent: false, tier1Sent: false }
    if (!this.officialBuild || !this.endpoint) return out
    const date = this.now(), day = utcDay(date), env = isTelemetryEnvBlocked(this.env), flags = this.flags(date), signals = this.getSignals(this.stored.crashes)
    if (this.stored.prefs.updateCheckEnabled && !env.dntEnabled && this.stored.lastCheckDay !== day) {
      const query = buildTier0Query(signals, flags, this.stored.prefs.anonymousInstallCount && !env.blocked)
      const url = formatTier0Url(this.endpoint, query)
      if (await this.dispatch(url, { method: 'GET' })) {
        this.stored.lastCheckDay = day; this.stored.lastWeek = isoWeek(date); this.stored.lastMonth = utcMonth(date)
        this.save(this.statePath, this.stored)
        this.log = [...this.log, { at: date.toISOString(), tier: 0 as const, endpoint: url, payload: query }].slice(-MAX_LOG)
        this.save(this.logPath, this.log); out.tier0Sent = true
      }
    }
    if (this.stored.prefs.usageSummaryOptIn && !env.blocked && this.stored.lastTier1Day !== day) {
      const payload = buildTier1Payload(signals, flags), url = `${this.endpoint}/v1/usage`
      if (await this.dispatch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })) {
        this.stored.lastTier1Day = day; this.stored.crashes = { ...EMPTY_CRASHES }; this.save(this.statePath, this.stored)
        this.log = [...this.log, { at: date.toISOString(), tier: 1 as const, endpoint: url, payload }].slice(-MAX_LOG)
        this.save(this.logPath, this.log); out.tier1Sent = true
      }
    }
    return out
  }

  private async dispatch(url: string, init: RequestInit): Promise<boolean> {
    const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), 5000)
    try { return (await this.fetchImpl(url, { ...init, credentials: 'omit', headers: { ...(init.headers ?? {}), 'User-Agent': 'Apex' }, signal: ctrl.signal })).ok }
    catch { return false } finally { clearTimeout(t) }
  }

  start(): void {
    if (this.timer || !this.officialBuild) return
    this.timer = setTimeout(() => { void this.sendDailyIfDue(); this.timer = setInterval(() => void this.sendDailyIfDue(), 12 * 3600_000); this.timer.unref?.() }, 30_000)
    this.timer.unref?.()
  }

  dispose(): void { if (this.timer) { clearTimeout(this.timer); clearInterval(this.timer); this.timer = null } }
}

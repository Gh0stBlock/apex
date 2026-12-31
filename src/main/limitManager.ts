import { randomUUID } from 'node:crypto'
import { RESUME_INTERRUPTED_PROMPT } from '../shared/recovery'
import { conversationBusy } from '../shared/orchestration'
import { isFullQuotaActive, providerReserveStatus, quotaResetPassed, supportsAutoRouting, type AutoRoutedProvider, type ProviderReserveStatus } from '../shared/quota'
import { providerOf, type LimitInfo, type RelaisEvent, type SessionSummary } from '../shared/types'
import { parseUserMessage } from '../shared/userMessage'
import type { ConversationNotificationKind } from './notificationText'
import type { Store } from './store'

type LimitPauseReason = 'reserve' | 'limit'

/**
 * What becomes of a send that could only wait for quota. `typed`: the user's prompt, kept in order. `held`: what this
 * manager sends itself, put back first; `next`: the ones after it, kept in order. `continuation`: a resume of interrupted
 * work, covered by any wait already there. `automatic`: refused before anything changes; whoever sends it keeps it and
 * tries again.
 */
export type Parking = 'typed' | 'held' | 'next' | 'continuation' | 'automatic'

/** An automatic prompt was refused because its conversation waits for quota. It never reached an engine. */
export class QuotaHeldError extends Error {
  constructor() { super('Quota en réserve : la conversation attend la réouverture des crédits.') }
}

/**
 * What waited is leaving. What is typed meanwhile leaves after it, once `over`. A Stop sets `cancelled`: what has not left
 * by then never does.
 */
export interface LimitRelease { cancelled: boolean; over: Promise<void> }
/**
 * A wait taken out by a prompt about to leave: `prompts` go first, `done` says whether they left, or which did not
 * (`parked`: the quota closed again, they wait behind the one it stopped), and `end` that the prompt itself left or failed.
 */
export interface LimitClaim { prompts: string[]; release: LimitRelease; done: (sent: boolean | 'parked', left?: string[]) => void; end: () => void }

const typed = (text: string): boolean => ['plain', 'long'].includes(parseUserMessage(text).kind)
const waitingParts = (row: Pick<LimitPause, 'pendingPrompt' | 'pendingParts'> | undefined): string[] => row?.pendingParts ?? (row?.pendingPrompt ? [row.pendingPrompt] : [])
/** What the user typed waits as one message. A message Apex wrote stays on its own: the thread knows it by its exact text. */
function inOrder(prompts: (string | undefined)[]): Pick<LimitPause, 'pendingPrompt' | 'pendingParts'> {
  const parts: string[] = []
  for (const prompt of prompts) {
    if (!prompt) continue
    const last = parts.at(-1)
    if (last !== undefined && typed(last) && typed(prompt)) parts[parts.length - 1] = `${last}\n\n${prompt}`
    else parts.push(prompt)
  }
  return { pendingPrompt: parts.join('\n\n') || undefined, pendingParts: parts.length > 1 ? parts : undefined }
}

export interface ReservePauseInput {
  id: string
  provider: AutoRoutedProvider
  accountId: string
  model: string
  reason: LimitPauseReason
  windowLabel?: string
  usedPercent?: number
  limitPercent?: number
  /** Prompt waiting to be sent once credits reopen. When omitted, RESUME_INTERRUPTED_PROMPT is used. */
  pendingPrompt?: string
  /** Accounts that returned a live rate limit before their cached usage refreshed. */
  failedAccounts?: string[]
  dueAt: number | null
  /** Absent: `held`. */
  parking?: Parking
}

export interface LimitPause extends Omit<ReservePauseInput, 'parking'> {
  /** The messages `pendingPrompt` is made of, when they leave one by one. */
  pendingParts?: string[]
  pausedAt: number
  nextCheckAt: number
  attempts: number
  state: 'paused' | 'resuming'
}

interface Deps {
  store: Store
  summary: (id: string) => SessionSummary | undefined
  pending: (id: string) => boolean
  refresh: (accountId: string) => Promise<void>
  switchAccount: (id: string, accountId: string, routing?: 'auto' | 'manual') => Promise<void>
  resumeSend: (id: string, text: string, valid: () => boolean, parking: Parking) => Promise<unknown>
  emit: (event: RelaisEvent) => void
  changed: () => void
  notify?: (id: string, title: string, body: string, kind: ConversationNotificationKind) => void
  activeAccounts?: (excludeId?: string) => ReadonlyMap<string, number> | undefined
  resetBufferMs?: number
  retryDelaysMs?: readonly number[]
}

const DEFAULT_RESET_BUFFER_MS = 5_000
const DEFAULT_RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const
const UNKNOWN_RESET_POLL_MS = 60_000
const STALE_REFRESH_MS = 20_000

const canWakeStatus = (
  status: ProviderReserveStatus,
  fullQuotaForRow: boolean
): status is ProviderReserveStatus & { available: NonNullable<ProviderReserveStatus['available']> } => {
  const tier = status.available?.tier
  return tier === 'under_reserve' || (fullQuotaForRow && tier === 'reserve')
}

function formatPauseMessage(pause: LimitPause, accountLabel?: string, lang: 'fr' | 'en' = 'fr'): string {
  const who = accountLabel ? ` (${accountLabel})` : ''
  if (pause.reason === 'reserve') {
    if (lang === 'en') {
      const detail = pause.windowLabel && typeof pause.usedPercent === 'number' && typeof pause.limitPercent === 'number'
        ? `: ${pause.windowLabel} at ${Math.round(pause.usedPercent)}% (${pause.limitPercent}% cap)`
        : ''
      return `Reserve protected${who}${detail}. Resumes automatically when credits reopen, or turn on Use full quota under Accounts.`
    }
    const detail = pause.windowLabel && typeof pause.usedPercent === 'number' && typeof pause.limitPercent === 'number'
      ? ` : ${pause.windowLabel} à ${Math.round(pause.usedPercent)} % (seuil ${pause.limitPercent} %)`
      : ''
    return `Marge préservée${who}${detail}. Reprise automatique dès que les crédits se libèrent, ou active « Utiliser tout le quota » sous Comptes.`
  }
  return lang === 'en'
    ? `Usage limit reached on every account${who}. Resumes automatically when credits reopen.`
    : `Limite atteinte sur tous les comptes${who}. Reprise automatique dès que les crédits se libèrent.`
}

export function savedLimitPauses(input: unknown): Record<string, LimitPause> {
  const out: Record<string, LimitPause> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  for (const [id, raw] of Object.entries(input).slice(-256)) {
    const r = raw as Partial<LimitPause> | null
    if (
      !r || r.id !== id || !id || id.length > 256
      || (r.provider !== 'claude' && r.provider !== 'antigravity')
      || typeof r.accountId !== 'string' || !r.accountId || r.accountId.length > 256
      || typeof r.model !== 'string' || !r.model || r.model.length > 200
      || (r.reason !== 'reserve' && r.reason !== 'limit')
      || !Number.isFinite(r.pausedAt) || !Number.isFinite(r.nextCheckAt)
      || (r.dueAt !== null && !Number.isFinite(r.dueAt))
      || !Number.isInteger(r.attempts) || (r.attempts as number) < 0
      // Never blindly replay a continuation whose prior dispatch was interrupted mid-flight.
      || r.state !== 'paused'
    ) continue
    out[id] = {
      id,
      provider: r.provider,
      accountId: r.accountId,
      model: r.model,
      reason: r.reason,
      ...(typeof r.windowLabel === 'string' ? { windowLabel: r.windowLabel.slice(0, 80) } : {}),
      ...(typeof r.usedPercent === 'number' && Number.isFinite(r.usedPercent) ? { usedPercent: r.usedPercent } : {}),
      ...(typeof r.limitPercent === 'number' && Number.isFinite(r.limitPercent) ? { limitPercent: r.limitPercent } : {}),
      ...(typeof r.pendingPrompt === 'string' ? { pendingPrompt: r.pendingPrompt } : {}),
      // An earlier version only rewrites `pendingPrompt`: parts that no longer match it are void.
      ...(Array.isArray(r.pendingParts) && r.pendingParts.every(part => typeof part === 'string' && part) && r.pendingParts.join('\n\n') === r.pendingPrompt ? { pendingParts: r.pendingParts } : {}),
      ...(Array.isArray(r.failedAccounts) ? { failedAccounts: r.failedAccounts.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256).slice(0, 32) } : {}),
      pausedAt: r.pausedAt as number,
      dueAt: r.dueAt as number | null,
      nextCheckAt: r.nextCheckAt as number,
      attempts: r.attempts as number,
      state: 'paused'
    }
  }
  return out
}

/**
 * Integrated reserve and limit manager: keeps 90% (5h) / 95% (7d, Fable) headroom across
 * auto-routed Claude and Google accounts, pauses work instead of burning to 100%, and
 * resumes automatically the moment any eligible account reopens under reserve.
 */
export class LimitManager {
  private timer?: NodeJS.Timeout
  private running = false
  private stopped = true
  private pendingCheck = false
  private releases = new Map<string, LimitRelease & { users: number; finish: () => void }>()

  constructor(private deps: Deps) {}

  private get records(): Record<string, LimitPause> {
    return this.deps.store.state.limitPauses ??= {}
  }

  private limitEvent(id: string, limit: LimitInfo | null): void {
    this.deps.emit({ type: 'session', sessionId: id, event: { type: 'limit', limit } })
  }

  private notice(id: string, tone: 'info' | 'warn', text: string): void {
    this.deps.emit({ type: 'session', sessionId: id, event: { type: 'items', patches: [{ id: `n-${randomUUID()}`, kind: 'notice', tone, text }] } })
  }

  private resetBufferMs(): number { return this.deps.resetBufferMs ?? DEFAULT_RESET_BUFFER_MS }
  private retryDelaysMs(): readonly number[] { return this.deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.arm()
    // Re-evaluate immediately if any paused conversation's deadline passed while Apex was closed.
    if (Object.values(this.records).some(row => row.state === 'paused' && row.nextCheckAt <= Date.now())) {
      void this.runDue().catch(() => undefined)
    }
  }

  dispose(): void {
    this.stopped = true
    clearTimeout(this.timer)
    this.timer = undefined
  }

  hasPaused(): boolean {
    return Object.values(this.records).some(row => row.state === 'paused')
  }

  pausedIds(): string[] {
    return Object.values(this.records).filter(row => row.state === 'paused').map(row => row.id)
  }

  get(id: string): LimitPause | undefined {
    const row = this.records[id]
    return row?.state === 'paused' ? row : undefined
  }

  limitInfo(id: string): LimitInfo | undefined {
    const row = this.get(id)
    if (!row) return undefined
    const account = this.deps.store.account(row.accountId)
    const lang = this.deps.store.state.prefs.language === 'en' ? 'en' : 'fr'
    const resumeSec = row.dueAt ? Math.round(row.dueAt / 1000) : undefined
    return {
      accountId: row.accountId,
      model: row.model,
      message: formatPauseMessage(row, account?.label, lang),
      resetsAt: resumeSec,
      resumeAt: resumeSec,
      lastPrompt: row.pendingPrompt,
      reserve: row.reason === 'reserve',
      autoResume: true
    }
  }

  /** The conversation waits for quota, or is being resumed after it. */
  holds(id: string): boolean { return !!this.records[id] || this.releases.has(id) }
  releasing(id: string): LimitRelease | undefined { return this.releases.get(id) }
  private release(id: string): { release: LimitRelease; end: () => void } {
    let release = this.releases.get(id)
    if (!release) {
      let finish!: () => void
      const over = new Promise<void>(resolve => { finish = resolve })
      this.releases.set(id, release = { cancelled: false, over, users: 0, finish })
    }
    const open = release
    open.users++
    return { release: open, end: () => { if (--open.users) return; this.releases.delete(id); open.finish() } }
  }
  /** The resume already planned for a conversation: nothing else may plan or send a second one. */
  scheduled(id: string): Pick<LimitPause, 'accountId' | 'model' | 'dueAt' | 'nextCheckAt'> | undefined { return this.records[id] }

  /**
   * Asked once for every prompt about to leave. A typed one takes the wait out, with the prompt waiting in it. Nothing is
   * saved before `done`, except along with a sent message: closed in between, Apex still finds the wait.
   */
  claim(id: string, parking: Parking): LimitClaim | 'parked' | undefined {
    const row = this.records[id]
    if (!row || parking === 'held') return undefined
    if (parking === 'automatic') throw new QuotaHeldError()
    if (parking === 'continuation') {
      if (row.state === 'paused') { row.nextCheckAt = Date.now(); this.arm() }
      return 'parked'
    }
    if (row.state !== 'paused') return undefined
    delete this.records[id]
    const { release, end } = this.release(id)
    return {
      prompts: waitingParts(row),
      release, end,
      done: (sent, left = waitingParts(row)) => {
        const next = this.records[id]
        if (sent === 'parked') {
          if (left.length && !release.cancelled) this.records[id] = { ...(next ?? row), ...inOrder([...waitingParts(next), ...left]) }
        } else if (!sent && !release.cancelled) this.records[id] = next?.state === 'paused' ? { ...next, ...inOrder([...left, ...waitingParts(next)]) } : { ...row, ...inOrder(left) }
        // The prompt has left or not, whatever the disk says: a failed write is tried again, never reported as a failed send.
        try { this.deps.store.flush() } catch { this.deps.store.save() }
        this.limitEvent(id, this.limitInfo(id) ?? null)
        this.deps.changed()
        this.arm()
      }
    }
  }

  pause(input: ReservePauseInput): LimitPause {
    if (input.parking === 'automatic') throw new QuotaHeldError()
    const before = this.records[input.id]
    if (input.parking === 'continuation' && before) return before
    const waiting = before?.state === 'paused' ? waitingParts(before) : []
    // The generic resume is what a pause without a prompt already does; a prompt the user typed replaces it.
    const own = input.pendingPrompt === RESUME_INTERRUPTED_PROMPT ? undefined : input.pendingPrompt
    const pending = inOrder(input.parking === 'typed' || input.parking === 'next' ? [...waiting, own] : [own, ...waiting])
    const now = Date.now()
    const dueAt = input.dueAt && input.dueAt > now ? input.dueAt : null
    const nextCheckAt = dueAt ? dueAt + this.resetBufferMs() : now + UNKNOWN_RESET_POLL_MS
    const row: LimitPause = {
      id: input.id,
      provider: input.provider,
      accountId: input.accountId,
      model: input.model,
      reason: input.reason,
      ...(input.windowLabel ? { windowLabel: input.windowLabel } : {}),
      ...(typeof input.usedPercent === 'number' ? { usedPercent: input.usedPercent } : {}),
      ...(typeof input.limitPercent === 'number' ? { limitPercent: input.limitPercent } : {}),
      ...(pending.pendingPrompt !== undefined ? pending : {}),
      ...(input.failedAccounts?.length ? { failedAccounts: [...new Set(input.failedAccounts)].slice(0, 32) } : {}),
      pausedAt: now,
      dueAt,
      nextCheckAt,
      attempts: 0,
      state: 'paused'
    }
    this.records[input.id] = row
    // Not saved: the send fails and its author keeps the text, so it must not wait here as well.
    try { this.deps.store.flush() } catch (error) {
      if (before) this.records[input.id] = before; else delete this.records[input.id]
      throw error
    }
    const info = this.limitInfo(input.id)!
    this.deps.emit({ type: 'session', sessionId: input.id, event: { type: 'status', status: 'idle' } })
    this.limitEvent(input.id, info)
    this.deps.changed()
    this.arm()
    return row
  }

  cancel(id: string, clearBanner = true): boolean {
    const release = this.releases.get(id)
    if (release) release.cancelled = true
    if (this.records[id]?.state !== 'paused') return false
    delete this.records[id]
    this.deps.store.flush()
    if (clearBanner) this.limitEvent(id, null)
    this.deps.changed()
    this.arm()
    return true
  }

  /** Explicit user opt-in to spend the remaining 5-10% reserve immediately on the current account. */
  async override(id: string): Promise<void> {
    const row = this.records[id]
    if (!row) return
    const summary = this.deps.summary(id)
    if (!summary) { this.cancel(id); return }
    const accountId = summary.accountId ?? row.accountId
    delete this.records[id]
    this.deps.store.flush()
    this.limitEvent(id, null)
    this.deps.changed()
    this.arm()
    await this.deps.switchAccount(id, accountId, 'manual')
    await this.sendWaiting(id, row, this.alive(id))
  }

  private alive(id: string): () => boolean {
    return () => { const rec = this.deps.store.session(id); return !this.stopped && !rec.deleted && !this.deps.summary(id)?.archived }
  }

  /** One message after the other. The first may start a turn, the next ones queue behind it. What was never tried waits again. */
  private async sendWaiting(id: string, row: LimitPause, valid: () => boolean): Promise<void> {
    const left = waitingParts(row).slice(), alive = this.alive(id), { release, end } = this.release(id)
    try {
      let outcome = await this.deps.resumeSend(id, left.shift() ?? RESUME_INTERRUPTED_PROMPT, valid, 'held')
      // `parked`: the quota closed again, the rest waits behind the prompt it stopped.
      while (left.length && outcome !== 'parked' && !release.cancelled && alive()) outcome = await this.deps.resumeSend(id, left.shift()!, alive, 'next')
    } finally {
      end()
      if (left.length && !release.cancelled) {
        // The quota may have closed again meanwhile, with a wait of its own.
        const next = this.records[id] === row ? undefined : this.records[id]
        this.records[id] = { ...(next ?? { ...row, state: 'paused', nextCheckAt: Date.now() + UNKNOWN_RESET_POLL_MS }), ...inOrder([...waitingParts(next), ...left]) }
        try { this.deps.store.flush() } catch { this.deps.store.save() }
        this.limitEvent(id, this.limitInfo(id) ?? null)
        this.deps.changed()
        this.arm()
      }
    }
  }

  /**
   * Use full quota for this row: `on` is the switch, `wakes` whether the last points may resume it. After a real 100 %
   * stop they may only once the reset it waits for has passed, so an account that refuses them is never asked in a loop.
   */
  private fullQuota(row: LimitPause, now: number): { on: boolean; wakes: boolean } {
    const on = isFullQuotaActive(this.deps.store.state.prefs, now)
    return { on, wakes: on && (row.reason === 'reserve' || (row.dueAt !== null && row.dueAt <= now)) }
  }

  private staleFailedIds(row: LimitPause): Set<string> | undefined {
    if (row.reason !== 'limit') return undefined
    const ids = new Set<string>([row.accountId, ...(row.failedAccounts ?? [])])
    const stale = new Set<string>()
    for (const accountId of ids) {
      const account = this.deps.store.account(accountId)
      if (!account) continue
      const updatedAt = account.usage?.updatedAt ?? 0
      if (updatedAt <= row.pausedAt) stale.add(accountId)
    }
    return stale.size ? stale : undefined
  }

  /** Called whenever any account's quota updates: immediately wakes paused chats if headroom appeared. */
  onAccountsUpdated(): void {
    if (this.stopped || !this.hasPaused()) return
    const now = Date.now()
    let wakeNow = false
    let updated = false
    for (const row of Object.values(this.records)) {
      if (row.state !== 'paused') continue
      const summary = this.deps.summary(row.id)
      const model = summary?.model ?? row.model
      const excludeIds = this.staleFailedIds(row)
      const active = this.deps.activeAccounts?.(row.id)
      const fullQuota = this.fullQuota(row, now)
      const status = providerReserveStatus(this.deps.store.state.accounts, row.provider, model, { now, preferredId: summary?.accountId ?? row.accountId, excludeIds, active, stayOnPreferred: true, fullQuota: fullQuota.wakes })
      const resetStatus = excludeIds || fullQuota.on !== fullQuota.wakes
        ? providerReserveStatus(this.deps.store.state.accounts, row.provider, model, { now, preferredId: summary?.accountId ?? row.accountId, active, stayOnPreferred: true, fullQuota: fullQuota.on })
        : status
      if (canWakeStatus(status, fullQuota.wakes)) {
        row.nextCheckAt = now
        wakeNow = true
        updated = true
      } else if (resetStatus.nextResetAtMs && (!row.dueAt || resetStatus.nextResetAtMs < row.dueAt)) {
        row.dueAt = resetStatus.nextResetAtMs
        row.nextCheckAt = Math.min(row.nextCheckAt, resetStatus.nextResetAtMs + this.resetBufferMs())
        this.limitEvent(row.id, this.limitInfo(row.id) ?? null)
        updated = true
      }
    }
    if (updated) {
      this.deps.store.save()
      this.deps.changed()
    }
    if (wakeNow) {
      if (this.running) this.pendingCheck = true
      else void this.runDue().catch(() => undefined)
    } else {
      this.arm()
    }
  }

  private arm(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.stopped || this.running) return
    const times = Object.values(this.records).filter(row => row.state === 'paused').map(row => row.nextCheckAt)
    if (!times.length) return
    const next = Math.min(...times)
    const delay = Math.min(2_147_483_647, Math.max(0, next - Date.now()))
    this.timer = setTimeout(() => { void this.runDue().catch(() => undefined) }, delay)
    this.timer.unref()
  }

  private allowsRouting(row: LimitPause, routing: 'auto' | 'manual' | undefined): boolean {
    if (routing === 'auto') return true
    if (routing === 'manual') return row.reason === 'limit' && this.deps.store.state.prefs.autoSwitch === true
    return this.deps.store.state.prefs.autoSwitch === true
  }

  private isEligibleTarget(row: LimitPause): SessionSummary | undefined {
    const summary = this.deps.summary(row.id)
    const rec = this.deps.store.session(row.id)
    if (!summary || rec.deleted || summary.archived || summary.heldElsewhere || summary.transition || summary.scheduledAccountId) return undefined
    if (!this.allowsRouting(row, rec.accountRouting)) return undefined
    if (rec.preparedMission) return undefined
    if (!supportsAutoRouting(summary.provider ?? 'claude') || (summary.provider ?? 'claude') !== row.provider) return undefined
    if (conversationBusy(summary) || this.deps.pending(row.id)) return undefined
    return summary
  }

  private scheduleRetry(row: LimitPause, statusResetMs: number | null): void {
    const now = Date.now()
    if (statusResetMs && statusResetMs > now + this.resetBufferMs()) {
      row.dueAt = statusResetMs
      row.nextCheckAt = statusResetMs + this.resetBufferMs()
      row.attempts = 0
    } else {
      const delays = this.retryDelaysMs()
      const delay = delays[Math.min(row.attempts, delays.length - 1)] ?? UNKNOWN_RESET_POLL_MS
      row.attempts += 1
      row.nextCheckAt = now + delay
    }
    this.deps.store.flush()
    const info = this.limitInfo(row.id)
    if (info) this.limitEvent(row.id, info)
    this.deps.changed()
  }

  private async refreshStaleProviderAccounts(provider: AutoRoutedProvider, now: number, staleFailed?: ReadonlySet<string>): Promise<void> {
    const candidates = this.deps.store.state.accounts.filter(account => {
      if (providerOf(account) !== provider || !account.loggedIn || account.loginPending) return false
      if (staleFailed?.has(account.id)) return true
      const u = account.usage
      if (!u) return true
      return !u.updatedAt || now - u.updatedAt > STALE_REFRESH_MS || quotaResetPassed(u, now)
    })
    for (const account of candidates) {
      if (this.stopped) return
      await this.deps.refresh(account.id).catch(() => undefined)
    }
  }

  private async processRow(id: string, row: LimitPause): Promise<void> {
    if (this.stopped || this.records[id] !== row || row.state !== 'paused') return
    const summary = this.isEligibleTarget(row)
    if (!summary) {
      // Remove stale pauses for deleted, archived, manual, provider-changed or already active chats.
      const currentSummary = this.deps.summary(id)
      const rec = this.deps.store.session(id)
      if (!currentSummary || rec.deleted || rec.archived || !this.allowsRouting(row, rec.accountRouting) || (currentSummary.provider ?? 'claude') !== row.provider) {
        this.cancel(id, false)
      } else {
        this.scheduleRetry(row, row.dueAt)
      }
      return
    }
    const model = summary.model ?? row.model
    const now = Date.now()
    let excludeIds = this.staleFailedIds(row)
    const active = this.deps.activeAccounts?.(id)
    let fullQuota = this.fullQuota(row, now)
    let status = providerReserveStatus(this.deps.store.state.accounts, row.provider, model, { now, preferredId: summary.accountId, excludeIds, active, stayOnPreferred: true, fullQuota: fullQuota.wakes })
    if (!canWakeStatus(status, fullQuota.wakes)) {
      await this.refreshStaleProviderAccounts(row.provider, Date.now(), excludeIds)
      if (this.stopped || this.records[id] !== row || row.state !== 'paused') return
      excludeIds = this.staleFailedIds(row)
      const afterNow = Date.now()
      fullQuota = this.fullQuota(row, afterNow)
      status = providerReserveStatus(this.deps.store.state.accounts, row.provider, model, { now: afterNow, preferredId: summary.accountId, excludeIds, active: this.deps.activeAccounts?.(id), stayOnPreferred: true, fullQuota: fullQuota.wakes })
    }
    if (!canWakeStatus(status, fullQuota.wakes)) {
      const resetStatus = excludeIds || fullQuota.on !== fullQuota.wakes
        ? providerReserveStatus(this.deps.store.state.accounts, row.provider, model, { now: Date.now(), preferredId: summary.accountId, active: this.deps.activeAccounts?.(id), stayOnPreferred: true, fullQuota: fullQuota.on })
        : status
      this.scheduleRetry(row, resetStatus.nextResetAtMs)
      return
    }
    // Re-verify target eligibility after async refresh.
    const live = this.isEligibleTarget(row)
    if (!live) {
      if (!this.deps.summary(id) || this.deps.store.session(id).deleted || this.deps.store.session(id).archived || !this.allowsRouting(row, this.deps.store.session(id).accountRouting)) {
        this.cancel(id, false)
      }
      return
    }
    const targetAccount = status.available.account
    row.state = 'resuming'
    this.deps.store.flush()
    // From here on, changing account included: what is typed meanwhile must not pass in front.
    const { end } = this.release(id)
    const valid = (): boolean => {
      if (this.stopped) return false
      const current = this.deps.summary(id)
      const rec = this.deps.store.session(id)
      return !!current && !rec.deleted && !current.archived && !current.heldElsewhere && this.allowsRouting(row, rec.accountRouting) && !this.deps.pending(id)
    }
    try {
      if (live.accountId !== targetAccount.id) {
        const routing = this.deps.store.session(id).accountRouting === 'manual' ? undefined : 'auto'
        await this.deps.switchAccount(id, targetAccount.id, routing)
      }
      if (!valid()) {
        delete this.records[id]
        this.deps.store.flush()
        this.deps.changed()
        return
      }
      const lang = this.deps.store.state.prefs.language === 'en' ? 'en' : 'fr'
      this.limitEvent(id, null)
      this.notice(id, 'info', lang === 'en' ? `Credits available again on ${targetAccount.label}: resuming automatically.` : `Crédits de nouveau disponibles sur ${targetAccount.label} : reprise automatique.`)
      await this.sendWaiting(id, row, valid)
      if (this.records[id] === row) {
        delete this.records[id]
        this.deps.store.flush()
        this.deps.changed()
        this.deps.notify?.(id, live.title, lang === 'en' ? `Resumed automatically on ${targetAccount.label}` : `Reprise automatique sur ${targetAccount.label}`, 'progress')
      }
    } catch {
      // Never blindly retry an ambiguous dispatch after crossing the engine boundary.
      if (this.records[id] === row) {
        delete this.records[id]
        this.deps.store.flush()
      }
      const lang = this.deps.store.state.prefs.language === 'en' ? 'en' : 'fr'
      this.notice(id, 'warn', lang === 'en' ? 'Automatic resume after reserve pause was not confirmed. Check the thread before sending again.' : 'Reprise automatique après pause réserve non confirmée. Vérifie le fil avant de relancer.')
      this.deps.changed()
    } finally { end() }
  }

  async runDue(): Promise<void> {
    if (this.running || this.stopped) return
    this.running = true
    try {
      do {
        this.pendingCheck = false
        const due = Object.entries(this.records)
          .filter(([, row]) => row.state === 'paused' && row.nextCheckAt <= Date.now())
          .sort((a, b) => a[1].pausedAt - b[1].pausedAt)
        for (const [id, row] of due) {
          if (this.stopped) break
          await this.processRow(id, row)
        }
      } while (this.pendingCheck && !this.stopped)
    } finally {
      this.running = false
      this.arm()
    }
  }
}

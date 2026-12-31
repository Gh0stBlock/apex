import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LimitManager, savedLimitPauses } from '../src/main/limitManager'
import { Store } from '../src/main/store'
import { RESUME_INTERRUPTED_PROMPT } from '../src/shared/recovery'
import type { Account, RelaisEvent, SessionSummary } from '../src/shared/types'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'apex-limit-mgr-'))
  const store = new Store(dir)
  const future = Math.ceil(Date.now() / 1000) + 3600
  const accounts: Account[] = [
    {
      id: 'a', label: 'Account A', letter: 'A', color: '#000', kind: 'cli', configDir: null, loggedIn: true,
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.92, resetsAt: future }, sevenDay: { utilization: 0.3, resetsAt: future + 86400 } }
    },
    {
      id: 'b', label: 'Account B', letter: 'B', color: '#111', kind: 'profile', configDir: null, loggedIn: true,
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.96, resetsAt: future + 600 }, sevenDay: { utilization: 0.97, resetsAt: future + 172800 } }
    }
  ]
  store.state.accounts = accounts
  store.state.prefs.autoSwitch = true
  store.patchSession('s1', { provider: 'claude', accountId: 'a', accountRouting: 'auto', model: 'claude-opus-5-5', createdInRelais: true })
  const events: RelaisEvent[] = []
  const switched: { id: string; accountId: string; routing?: 'auto' | 'manual' }[] = []
  const sent: { id: string; text: string }[] = []
  const notified: { id: string; title: string; body: string }[] = []
  const refreshed: string[] = []
  let busy = false
  let pending = false
  const summary = (id: string): SessionSummary | undefined => {
    const rec = store.state.sessions[id]
    if (!rec || rec.deleted) return undefined
    return {
      id,
      provider: rec.provider ?? 'claude',
      title: rec.title ?? 'Worker 1',
      cwd: dir,
      accountId: rec.accountId ?? 'a',
      accountRouting: rec.accountRouting,
      model: rec.model ?? 'claude-opus-5-5',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      pinned: false,
      archived: rec.archived === true,
      lastActivityAt: Date.now(),
      source: 'relais',
      hasTranscript: true,
      status: busy ? 'running' : 'idle',
      heldElsewhere: false
    }
  }
  let refreshImpl: (id: string) => Promise<void> = async (id) => { refreshed.push(id) }
  const mgr = new LimitManager({
    store,
    summary,
    pending: () => pending,
    refresh: (id) => refreshImpl(id),
    switchAccount: async (id, accountId, routing) => {
      switched.push({ id, accountId, routing })
      store.patchSession(id, { accountId, ...(routing ? { accountRouting: routing } : {}) })
    },
    resumeSend: async (id, text, valid) => {
      if (!valid()) throw new Error('Cancelled')
      sent.push({ id, text })
    },
    emit: (e) => events.push(e),
    changed: () => undefined,
    notify: (id, title, body) => notified.push({ id, title, body }),
    resetBufferMs: 5_000,
    retryDelaysMs: [15_000, 30_000, 60_000]
  })
  return {
    dir, store, mgr, events, switched, sent, notified, refreshed,
    setBusy: (v: boolean) => { busy = v },
    setPending: (v: boolean) => { pending = v },
    setRefresh: (fn: (id: string) => Promise<void>) => { refreshImpl = fn }
  }
}

describe('LimitManager', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('persists paused entries across restarts and drops ambiguous in-flight resuming entries', () => {
    const t = setup()
    const due = Date.now() + 60_000
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', windowLabel: '5h', usedPercent: 92, limitPercent: 90,
      pendingPrompt: 'Finish deployment', dueAt: due
    })
    expect(t.mgr.hasPaused()).toBe(true)
    expect(t.mgr.limitInfo('s1')).toMatchObject({ reserve: true, autoResume: true, lastPrompt: 'Finish deployment' })
    // Simulate a crash while another entry was mid-dispatch ('resuming').
    const saved = savedLimitPauses({
      s1: t.store.state.limitPauses!.s1,
      crashed: { ...t.store.state.limitPauses!.s1, id: 'crashed', state: 'resuming' }
    })
    expect(Object.keys(saved)).toEqual(['s1'])
    expect(saved.s1.pendingPrompt).toBe('Finish deployment')
    t.mgr.dispose()
  })

  it('wakes at dueAt + 5s, switches to whichever pool account reopened under reserve first, and resumes automatically', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-11-20T18:00:00.000Z')
    vi.setSystemTime(base)
    const t = setup()
    const resetSec = Math.round((base + 120_000) / 1000)
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: base, fiveHour: { utilization: 0.94, resetsAt: resetSec + 3600 }, sevenDay: { utilization: 0.4, resetsAt: resetSec + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: base, fiveHour: { utilization: 0.92, resetsAt: resetSec }, sevenDay: { utilization: 0.3, resetsAt: resetSec + 86400 } } })
    t.setRefresh(async (id) => {
      t.refreshed.push(id)
      if (id === 'b' && Date.now() >= resetSec * 1000) {
        t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.0, resetsAt: resetSec + 18000 }, sevenDay: { utilization: 0.3, resetsAt: resetSec + 86400 } } })
      }
    })
    t.mgr.start()
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', windowLabel: '5h', usedPercent: 94, limitPercent: 90,
      dueAt: resetSec * 1000
    })
    // Before deadline: nothing resumed yet.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(t.sent).toEqual([])
    // At dueAt + 5s: refreshes stale accounts, discovers B reopened, switches from A to B and resumes!
    await vi.advanceTimersByTimeAsync(5_000)
    expect(t.switched).toEqual([{ id: 's1', accountId: 'b', routing: 'auto' }])
    expect(t.sent).toEqual([{ id: 's1', text: RESUME_INTERRUPTED_PROMPT }])
    expect(t.mgr.hasPaused()).toBe(false)
    expect(t.notified).toHaveLength(1)
    t.mgr.dispose()
  })

  it('resumes immediately on onAccountsUpdated when any pool account drops under reserve, and uses fast 15s/30s retries when provider lags', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-11-20T18:00:00.000Z')
    vi.setSystemTime(base)
    const t = setup()
    const resetSec = Math.round((base + 60_000) / 1000)
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: base, fiveHour: { utilization: 0.93, resetsAt: resetSec }, sevenDay: { utilization: 0.2, resetsAt: resetSec + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: base, fiveHour: { utilization: 0.95, resetsAt: resetSec + 3600 }, sevenDay: { utilization: 0.96, resetsAt: resetSec + 86400 } } })
    let refreshCalls = 0
    t.setRefresh(async (id) => {
      t.refreshed.push(id)
      if (id === 'a') {
        refreshCalls++
        // First refresh after deadline: provider hasn't rolled over yet (still 93% with elapsed reset).
        if (refreshCalls >= 2) {
          t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.02, resetsAt: resetSec + 18000 }, sevenDay: { utilization: 0.2, resetsAt: resetSec + 86400 } } })
        }
      }
    })
    t.mgr.start()
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', pendingPrompt: 'Continue shipping', dueAt: resetSec * 1000
    })
    // First check at dueAt + 5s: provider still lagging -> schedules fast 15s retry.
    await vi.advanceTimersByTimeAsync(65_000)
    expect(t.sent).toEqual([])
    expect(refreshCalls).toBe(1)
    // 15s later: second refresh sees 2% -> resumes immediately!
    await vi.advanceTimersByTimeAsync(15_000)
    expect(t.sent).toEqual([{ id: 's1', text: 'Continue shipping' }])
    expect(t.mgr.hasPaused()).toBe(false)

    // Instant wake-up via onAccountsUpdated without waiting for timer:
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.91, resetsAt: resetSec + 18000 }, sevenDay: { utilization: 0.2, resetsAt: resetSec + 86400 } } })
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', pendingPrompt: 'Second task', dueAt: (resetSec + 18000) * 1000
    })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.1, resetsAt: resetSec + 18000 }, sevenDay: { utilization: 0.2, resetsAt: resetSec + 86400 } } })
    t.mgr.onAccountsUpdated()
    await Promise.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(t.sent).toHaveLength(2)
    expect(t.sent[1]).toEqual({ id: 's1', text: 'Second task' })
    expect(t.switched.at(-1)).toEqual({ id: 's1', accountId: 'b', routing: 'auto' })
    t.mgr.dispose()
  })

  it('never falsely wakes on a stale pre-429 cached gauge after a real limit pause', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2026-11-20T18:00:00.000Z')
    vi.setSystemTime(base)
    const t = setup()
    const resetSec = Math.round((base + 1800_000) / 1000)
    // Account A still shows stale 82% from before the live 429; Account B is in 7d reserve.
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: base - 10_000, fiveHour: { utilization: 0.82, resetsAt: resetSec }, sevenDay: { utilization: 0.2, resetsAt: resetSec + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: base, sevenDay: { utilization: 0.96, resetsAt: resetSec + 86400 } } })
    t.mgr.start()
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'limit', failedAccounts: ['a'], pendingPrompt: 'Retry after limit', dueAt: resetSec * 1000
    })
    // Unrelated update on B must NOT treat A's stale 82% reading as under_reserve.
    t.mgr.onAccountsUpdated()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.sent).toEqual([])
    expect(t.mgr.hasPaused()).toBe(true)
    t.mgr.dispose()
  })

  it('supports manual override (pins manual and resumes immediately) and cancel', async () => {
    const t = setup()
    t.mgr.start()
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', pendingPrompt: 'Urgent prompt', dueAt: Date.now() + 3_600_000
    })
    await t.mgr.override('s1')
    expect(t.switched).toEqual([{ id: 's1', accountId: 'a', routing: 'manual' }])
    expect(t.sent).toEqual([{ id: 's1', text: 'Urgent prompt' }])
    expect(t.mgr.hasPaused()).toBe(false)

    // Cancel removes pause and clears banner.
    t.store.patchSession('s1', { accountRouting: 'auto' })
    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', pendingPrompt: 'Cancelled prompt', dueAt: Date.now() + 3_600_000
    })
    expect(t.mgr.cancel('s1')).toBe(true)
    expect(t.mgr.hasPaused()).toBe(false)
    expect(t.events.at(-1)).toEqual({ type: 'session', sessionId: 's1', event: { type: 'limit', limit: null } })
    t.mgr.dispose()
  })

  it('wakes only reserve-paused conversations when Use full quota is turned on with real quota left, keeps real limits paused, and formats FR/EN pause messages', async () => {
    const t = setup()
    const future = Math.ceil(Date.now() / 1000) + 3600
    t.store.patchSession('s2', { provider: 'claude', accountId: 'b', accountRouting: 'auto', model: 'claude-opus-5-5', createdInRelais: true })
    t.store.patchAccount('a', { usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.93, resetsAt: future }, sevenDay: { utilization: 0.3, resetsAt: future + 86400 } } })
    t.store.patchAccount('b', { usage: { status: 'rejected', resetsAt: future + 600, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future + 600 } } })
    t.mgr.start()

    t.mgr.pause({
      id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', windowLabel: '5h', usedPercent: 93, limitPercent: 90,
      pendingPrompt: 'Resume from reserve', dueAt: future * 1000
    })
    t.mgr.pause({
      id: 's2', provider: 'claude', accountId: 'b', model: 'claude-opus-5-5',
      reason: 'limit', failedAccounts: ['b'],
      pendingPrompt: 'Stay paused on real limit', dueAt: (future + 600) * 1000
    })
    expect(t.mgr.limitInfo('s1')?.message).toContain('Utiliser tout le quota')
    t.store.patchPrefs({ language: 'en' })
    expect(t.mgr.limitInfo('s1')?.message).toContain('Use full quota')
    expect(t.mgr.limitInfo('s2')?.message).toContain('Usage limit reached on every account')

    // Turning Use full quota on wakes s1 (paused by reserve, Account A has 7% left) while s2 (paused by real provider limit) stays paused.
    t.store.patchPrefs({ fullQuotaUntil: Date.now() + 3_600_000 })
    t.mgr.onAccountsUpdated()
    await vi.waitFor(() => expect(t.sent).toEqual([{ id: 's1', text: 'Resume from reserve' }]))
    expect(t.mgr.get('s1')).toBeUndefined()
    expect(t.mgr.get('s2')?.state).toBe('paused')

    // If no account really has observed included quota left (blocked, paid overage, or unknown), a reserve pause does not wake prematurely.
    t.store.patchSession('s3', { provider: 'claude', accountId: 'a', accountRouting: 'auto', model: 'claude-opus-5-5', createdInRelais: true })
    t.store.patchAccount('a', { usage: { status: 'rejected', isUsingOverage: true, resetsAt: future, updatedAt: Date.now(), fiveHour: { utilization: 1, resetsAt: future } } })
    t.mgr.pause({
      id: 's3', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5',
      reason: 'reserve', pendingPrompt: 'No real quota left', dueAt: future * 1000
    })
    t.mgr.onAccountsUpdated()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(t.sent).toHaveLength(1)
    expect(t.mgr.get('s3')?.state).toBe('paused')
    t.mgr.dispose()
  })

  it('resumes a conversation stopped at 100 % when its window resets, on the last weekly points, only while Use full quota is on', async () => {
    const t = setup()
    const now = Date.now(), reset = Math.floor(now / 1000) - 60, week = reset + 172_800
    const usage = { status: 'allowed' as const, updatedAt: now, fiveHour: { utilization: 0, resetsAt: reset + 18_000 }, sevenDay: { utilization: 0.97, resetsAt: week } }
    t.store.patchAccount('b', { usage: { status: 'rejected', resetsAt: week, updatedAt: now, sevenDay: { utilization: 1, resetsAt: week } } })
    t.mgr.start()
    t.mgr.pause({ id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5', reason: 'limit', pendingPrompt: 'After the reset', dueAt: now + 3_600_000 })
    const row = t.store.state.limitPauses!.s1
    row.pausedAt = now - 3_600_000

    // Before the reset, the account that just refused is not asked again, even if it reports a little room.
    t.store.patchPrefs({ fullQuotaUntil: now + 3_600_000 })
    t.store.patchAccount('a', { usage })
    t.mgr.onAccountsUpdated()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(t.sent).toEqual([])

    // The five-hour window reset: the weekly margin (97 %) still holds it with the switch off, not with it on.
    row.dueAt = reset * 1000
    t.store.patchPrefs({ fullQuotaUntil: null })
    t.mgr.onAccountsUpdated()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(t.sent).toEqual([])
    row.dueAt = reset * 1000
    t.store.patchPrefs({ fullQuotaUntil: now + 3_600_000 })
    t.mgr.onAccountsUpdated()
    await vi.waitFor(() => expect(t.sent).toEqual([{ id: 's1', text: 'After the reset' }]))
    t.mgr.dispose()
  })

  it('resumes a hard-limit pause on a manually pinned chat while prefs.autoSwitch is on, without resuming reserve pauses on manual chats', async () => {
    const t = setup()
    const now = Date.now(), future = Math.ceil(now / 1000) + 3600
    t.store.patchSession('s1', { accountRouting: 'manual' })
    t.store.patchAccount('a', { usage: { status: 'rejected', resetsAt: future, updatedAt: now, fiveHour: { utilization: 1, resetsAt: future } } })
    t.store.patchAccount('b', { usage: { status: 'rejected', resetsAt: future + 600, updatedAt: now, fiveHour: { utilization: 1, resetsAt: future + 600 } } })
    t.mgr.start()
    t.mgr.pause({ id: 's1', provider: 'claude', accountId: 'a', model: 'claude-opus-5-5', reason: 'limit', failedAccounts: ['a'], pendingPrompt: 'Retry manual chat', dueAt: future * 1000 })
    t.store.patchAccount('b', { usage: { status: 'allowed', updatedAt: Date.now() + 1, fiveHour: { utilization: 0.1, resetsAt: future + 600 }, sevenDay: { utilization: 0.2, resetsAt: future + 86400 } } })
    t.mgr.onAccountsUpdated()
    await vi.waitFor(() => expect(t.sent).toEqual([{ id: 's1', text: 'Retry manual chat' }]))
    expect(t.switched).toEqual([{ id: 's1', accountId: 'b', routing: undefined }])
    expect(t.store.session('s1').accountRouting).toBe('manual')
    // A reserve pause on a manual chat is cancelled instead of resuming.
    t.mgr.pause({ id: 's1', provider: 'claude', accountId: 'b', model: 'claude-opus-5-5', reason: 'reserve', pendingPrompt: 'No reserve auto-resume', dueAt: future * 1000 })
    t.mgr.onAccountsUpdated()
    await vi.waitFor(() => expect(t.mgr.hasPaused()).toBe(false))
    expect(t.sent).toHaveLength(1)
    t.mgr.dispose()
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Account, Prefs, SessionSummary } from '../../../src/shared/types'
import { ERROR_NOTICE, Redactor, projectAccount, projectItem, projectLimit, projectPrefs, projectSummary } from '../src/project'
import { BACKGROUND_PUBLISH_MS, Hub } from '../src/hub'

const SECRET_EMAIL = 'alex.secret@example-mail.com'
const account: Account = {
  id: 'acct-1', provider: 'claude', label: 'alex.secret', letter: 'J', color: '#d97757', kind: 'profile',
  configDir: '/Users/alex/Library/Application Support/Apex/profiles/p-1', email: SECRET_EMAIL, orgName: 'Secret Org', orgId: 'org-123',
  accountUuid: 'uuid-123', subscriptionType: 'max', loggedIn: true, error: 'token for alex.secret@example-mail.com expired',
  cloudEnvId: 'env_abc', models: [{ value: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['high', 'xhigh'] }],
  usage: { status: 'allowed', rateLimitType: 'five_hour', fiveHour: { utilization: 0.4, resetsAt: 1 }, updatedAt: 2 }
}
const forbidden = [SECRET_EMAIL, 'alex.secret', 'Secret Org', 'org-123', 'uuid-123', '/Users/alex', 'p-1', 'env_abc', 'five_hour']
const baseSummary = (over: Partial<SessionSummary> = {}): SessionSummary => ({
  id: 'c1', provider: 'claude', title: 'Fix', cwd: '/Users/alex/projects/code/web-app', accountId: 'acct-1',
  pinned: false, archived: false, lastActivityAt: 1, source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false, ...over
})
const basePrefs = (over: Partial<Prefs> = {}): Prefs => ({
  defaultModel: 'm', defaultEffort: 'xhigh', defaultMode: 'bypassPermissions', recentCwds: [], autoSwitch: false, guardConnectors: true, ...over
})

afterEach(() => { vi.useRealTimers() })

describe('projections', () => {
  const redactor = new Redactor([account])
  const proj = (it_: Parameters<typeof projectItem>[0], kind?: (id: string) => 'tool' | 'usage' | undefined) => projectItem(it_, redactor, kind ?? (() => undefined))

  it('accounts: allowlist only, label hiding the email', () => {
    const before = JSON.stringify(account), json = JSON.stringify(projectAccount(account, redactor))
    for (const f of forbidden) expect(json).not.toContain(f)
    expect(JSON.parse(json)).toMatchObject({ id: 'acct-1', label: 'J', letter: 'J', needsAttention: true, usage: { fiveHour: { utilization: 0.4 } } })
    expect(JSON.stringify(account)).toBe(before)
  })

  it('accounts: model-scoped Claude limits do not mark the whole account as rejected on iPhone', () => {
    const future = Math.floor(Date.now() / 1000) + 3600
    for (const rateLimitType of ['seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included']) {
      const projected = projectAccount({
        ...account,
        usage: {
          status: 'rejected', rateLimitType, resetsAt: future, updatedAt: 10,
          fiveHour: { utilization: 0.2, resetsAt: future },
          scoped: [{ label: 'Opus', utilization: 1, resetsAt: future }]
        }
      }, redactor)
      expect(projected.usage?.status).toBe('allowed')
      expect(projected.usage?.resetsAt).toBeUndefined()
      expect(projected.usage?.scoped).toEqual([{ label: 'Opus', utilization: 1, resetsAt: future }])
    }
    // Account-wide limits stay rejected with their reset time
    for (const rateLimitType of ['five_hour', undefined]) {
      const projected = projectAccount({
        ...account,
        usage: { status: 'rejected', ...(rateLimitType ? { rateLimitType } : {}), resetsAt: future, updatedAt: 10 }
      }, redactor)
      expect(projected.usage).toMatchObject({ status: 'rejected', resetsAt: future })
    }
    expect(projectAccount({ ...account, usage: undefined }, redactor).usage).toBeUndefined()
  })

  it('accounts: an alias carries the version it resolves to and its description, malformed ones dropped', () => {
    const projected = projectAccount({ ...account, models: [
      { value: 'sonnet', label: 'Sonnet', resolvedModel: 'claude-sonnet-5-5', description: 'Sonnet 5.5 · ' + 'x'.repeat(400) },
      { value: 'haiku', label: 'Haiku', resolvedModel: 'claude haiku; rm', description: '' }
    ] }, redactor).models
    expect(projected[0]).toMatchObject({ value: 'sonnet', resolvedModel: 'claude-sonnet-5-5' })
    expect(projected[0].description).toHaveLength(160)
    expect(projected[1]).toEqual({ value: 'haiku', label: 'Haiku' })
  })

  it('preferences: no guard flag, no last folder, only valid recent folders', () => {
    const home = mkdtempSync(join(tmpdir(), 'apex-proj-')); mkdirSync(join(home, 'code'))
    const prefs = basePrefs({ recentCwds: [join(home, 'code'), '/etc', join(home, '.ssh')], lastCwd: '/etc', autoSwitch: true, language: 'fr' })
    const p = projectPrefs(prefs, { home, excluded: [] })
    expect(Object.keys(p).sort()).toEqual(['collapsedCategories', 'conversationOrders', 'customFolders', 'defaultEffort', 'defaultMode', 'defaultModel', 'expandedOrganizers', 'language', 'modules', 'recentFolders', 'systemFolders'])
    expect(p.modules).toEqual({ testWallet: false, githubBridge: false })
    expect(p.systemFolders.map((f) => f.id)).toEqual(['dev', 'marketing', 'operation', 'productivite', 'autre'])
    expect(p.systemFolders.find((f) => f.id === 'marketing')?.name).toBe('Marketing')
    expect(p.customFolders).toEqual([])
    expect(projectPrefs({ ...prefs, conversationOrders: { 'active:autre': ['b', 'a', 'b'], bogus: ['x'] } as never }, { home, excluded: [] }).conversationOrders).toEqual({ 'active:autre': ['b', 'a'] })
    expect(p.recentFolders).toEqual(['~/code'])
    expect(projectPrefs({ ...prefs, collapsedCategories: { productivite: true, autre: false, bogus: true } as never }, { home, excluded: [] }).collapsedCategories).toEqual({ productivite: true, autre: false })
  })

  it('preferences: the Mac default folder comes first (the phone starts new conversations there), once, and only if valid', () => {
    const home = mkdtempSync(join(tmpdir(), 'apex-proj-')); mkdirSync(join(home, 'Claude')); mkdirSync(join(home, 'code'))
    const prefs = basePrefs({ recentCwds: [join(home, 'code'), join(home, 'Claude')] })
    expect(projectPrefs(prefs, { home, excluded: [] }, join(home, 'Claude')).recentFolders).toEqual(['~/Claude', '~/code'])
    for (const def of [undefined, join(home, 'removed'), null]) expect(projectPrefs(prefs, { home, excluded: [] }, def).recentFolders).toEqual(['~/code', '~/Claude'])
  })

  it('custom Mac folders: id and name only, with their folded state and order; invalid entries dropped', () => {
    const home = mkdtempSync(join(tmpdir(), 'apex-proj-')), work = 'folder:0cf63a32-2587-451e-b0de-3d70c77e48a0'
    const prefs = { ...basePrefs(), lastCwd: '', hideEmptySystemFolders: true,
      customFolders: [{ id: work, name: 'each other', secret: 'x' }, { id: 'folder:not-a-uuid', name: 'Bad' }, { id: 'folder:11111111-2222-4333-8444-555555555555', name: 'Autre' }],
      collapsedCategories: { [work]: true, 'folder:22222222-2222-4333-8444-555555555555': true, autre: false },
      conversationOrders: { [`active:${work}`]: ['b', 'a'], 'active:folder:22222222-2222-4333-8444-555555555555': ['x'] } } as unknown as Prefs
    const p = projectPrefs(prefs, { home, excluded: [] })
    expect(p.customFolders).toEqual([{ id: work, name: 'each other' }])
    expect(p.hideEmptySystemFolders).toBe(true)
    expect(p.collapsedCategories).toEqual({ [work]: true, autre: false })
    expect(p.conversationOrders).toEqual({ [`active:${work}`]: ['b', 'a'] })
    expect(JSON.stringify(p)).not.toContain('secret')
  })

  it('summaries: a conversation in a custom folder carries its folder and keeps a built-in category for older phones', () => {
    const s = baseSummary({ id: 'c2' })
    expect(projectSummary({ ...s, categoryOverride: 'folder:0cf63a32-2587-451e-b0de-3d70c77e48a0' }, '/Users/alex')).toMatchObject({ category: 'dev', folderId: 'folder:0cf63a32-2587-451e-b0de-3d70c77e48a0' })
    expect(projectSummary({ ...s, categoryOverride: 'operation' }, '/Users/alex')).not.toHaveProperty('folderId')
    expect(projectSummary(s, '/Users/alex')).not.toHaveProperty('folderId')
  })

  it('summaries: folder relative to home, category computed', () => {
    const s = baseSummary(), r = projectSummary(s, '/Users/alex')
    expect(r.folder).toBe('~/projects/code/web-app'); expect(r.category).toBe('dev')
    expect(JSON.stringify(r)).not.toContain('/Users/alex')
    expect(projectSummary({ ...s, cwd: '/tmp/x' }, '/Users/alex').folder).toBe('(outside home)')
    expect(projectSummary({ ...s, scheduledAccountId: 'acct-2', pendingConfiguration: true }, '/Users/alex')).toMatchObject({ scheduledAccountId: 'acct-2', pendingConfiguration: true })
  })

  it('items: content faithful, payloads clipped, thinking dropped, error notices generic, input unchanged', () => {
    const tool = { id: 't1', kind: 'tool' as const, name: 'Bash', input: { command: 'x'.repeat(5000), deep: { a: { b: { c: { d: 1 } } } } }, result: 'y'.repeat(5000), done: true }
    const before = JSON.stringify(tool), p = proj(tool)!
    expect((p.input as { command: string }).command.length).toBeLessThan(2100)
    expect(JSON.stringify(p.input)).toContain('…')
    expect((p.result as string).length).toBeLessThan(2100)
    expect(JSON.stringify(tool)).toBe(before)
    expect(proj({ ...tool, location: '/Users/alex/private/settings.ts' })).toMatchObject({ fileName: 'settings.ts' })
    expect(proj({ id: 'response', kind: 'text', model: 'gemini-4-carbon-high' })).toMatchObject({ engineModel: 'gemini-4-carbon-high' })
    expect(proj({ id: 'u', kind: 'user', text: `mail ${SECRET_EMAIL}` })).toEqual({ id: 'u', kind: 'user', text: `mail ${SECRET_EMAIL}` })
    expect(proj({ id: 'th', kind: 'thinking', text: 'secret plan' })).toEqual({ id: 'th', kind: 'thinking' })
    expect(proj({ id: 'n', kind: 'notice', tone: 'error', text: 'stderr: /Users/alex/.env OPENAI_KEY=sk-abcdefghijklmnopqrstuvwx' })).toEqual({ id: 'n', kind: 'notice', tone: 'error', text: ERROR_NOTICE })
    const info = proj({ id: 'n2', kind: 'notice', tone: 'info', text: `Suite avec Claude · alex.secret (${SECRET_EMAIL}) in /Users/alex/x` })!
    for (const f of [SECRET_EMAIL, 'alex.secret', '/Users/alex']) expect(String(info.text)).not.toContain(f)
    expect(proj({ id: 't1', result: 'z'.repeat(3000) }, () => 'tool')!.result).toMatch(/more characters/)
    expect(proj({ id: 'zz', text: 'x' })).toBeNull()
    expect(proj({ id: 'p1', kind: 'plan', steps: [{ label: 'Lire', status: 'completed' }, { step: 'Écrire', status: 'inProgress' }, { label: 'x', status: 'weird' }] } as never))
      .toEqual({ id: 'p1', kind: 'plan', steps: [{ label: 'Lire', status: 'completed' }, { label: 'Écrire', status: 'in_progress' }] })
    expect(proj({ id: 'usage:m1', kind: 'usage', usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, total: 117, partial: true } }))
      .toEqual({ id: 'usage:m1', kind: 'usage', usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 2, total: 117, partial: true } })
    expect(proj({ id: 'usage:m1', usage: { input: 11, output: 6, cacheRead: 100, cacheWrite: 2, total: 119 }, wholeTurn: true } as never, () => 'usage'))
      .toEqual({ id: 'usage:m1', usage: { input: 11, output: 6, cacheRead: 100, cacheWrite: 2, total: 119 }, wholeTurn: true })
    expect(proj({ id: 'usage:x', kind: 'usage', usage: { input: -1, output: 'a', cacheRead: 0, cacheWrite: 0, total: 0, secret: 'k' } as never })).toEqual({ id: 'usage:x', kind: 'usage' })
    expect(proj({ id: 'u2', kind: 'user', text: 'hi', tokenUsage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, includesSubagents: true } }))
      .toEqual({ id: 'u2', kind: 'user', text: 'hi', tokenUsage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3, includesSubagents: true } })
    expect(proj({ id: 'u-q', kind: 'user', text: 'queued', delivery: 'queued' })).toEqual({ id: 'u-q', kind: 'user', text: 'queued', delivery: 'queued' })
    expect(proj({ id: 'u-u', kind: 'user', text: 'lost', delivery: 'unconfirmed' })).toEqual({ id: 'u-u', kind: 'user', text: 'lost', delivery: 'unconfirmed' })
    expect(proj({ id: 'u-q', delivery: 'sent' } as never, () => 'user' as never)).toEqual({ id: 'u-q', delivery: 'sent' })
    expect(proj({ id: 'u-bad', kind: 'user', text: 'x', delivery: 'bogus' as never })).toEqual({ id: 'u-bad', kind: 'user', text: 'x' })
    expect(proj({ id: 'm1:0', kind: 'text', text: 'Fini', phase: 'final', messageId: 'm1' })).toEqual({ id: 'm1:0', kind: 'text', text: 'Fini', phase: 'final', messageId: 'm1' })
    expect(proj({ id: 'm2', kind: 'text', text: 'x', phase: 'other' as never, messageId: 'y'.repeat(300) })).toEqual({ id: 'm2', kind: 'text', text: 'x' })
  })

  it('orchestration exposes only catalog links, creation times and activity counts, never task content', () => {
    const s = baseSummary({ id: 'worker', title: 'Test', cwd: '', lastActivityAt: 20, createdAt: 10, coordinatorId: 'organizer',
      background: { count: 2, tasks: [{ id: 'secret-task', label: SECRET_EMAIL }], lastSignalAt: 12 }, pendingMessages: { queued: 1, unconfirmed: 0 } })
    const before = JSON.stringify(s), p = projectSummary(s, '/Users/alex', new Set(['worker', 'organizer']))
    expect(p).toMatchObject({ coordinatorId: 'organizer', createdAt: 10, activity: { kind: 'background', running: true, attention: false, background: 2, queued: 1, unconfirmed: 0 } })
    expect(JSON.stringify(p)).not.toContain(SECRET_EMAIL); expect(JSON.stringify(p)).not.toContain('secret-task'); expect(JSON.stringify(s)).toBe(before)
    expect(projectSummary(s, '/Users/alex', new Set(['worker']))).not.toHaveProperty('coordinatorId')
    expect(projectSummary({ ...s, coordinatorId: 'worker', createdAt: NaN }, '/Users/alex', new Set(['worker']))).not.toHaveProperty('coordinatorId')
    expect(projectSummary({ ...s, createdAt: Infinity }, '/Users/alex')).not.toHaveProperty('createdAt')
    expect(projectSummary({ ...s, background: { ...s.background!, unconfirmed: true } }, '/Users/alex').activity).toMatchObject({ kind: 'unconfirmed', running: false, attention: true, background: 0, unconfirmed: 2 })
  })

  it('background work refreshes metadata for a phone on another conversation, without task descriptions', () => {
    const s = baseSummary({ id: 'worker', title: 'Test', cwd: '', accountId: null, lastActivityAt: 20 })
    const prefs = basePrefs({ defaultMode: 'default', expandedOrganizers: ['organizer', 'organizer', '', 'x'.repeat(300)] })
    const hub = new Hub({ home: '/Users/alex', rule: { home: '/Users/alex', excluded: [] }, accounts: () => [], prefs: () => prefs, summaries: () => [s], presentOn: () => 'another' })
    hub.activate()
    const lines: string[] = []
    hub.subscribe({ deviceId: 'phone', write: (line) => { lines.push(line); return true }, close: () => {} }, null)
    lines.length = 0
    s.background = { count: 1, tasks: [{ id: 'private-task', label: SECRET_EMAIL }] }
    hub.observe({ type: 'session', sessionId: s.id, event: { type: 'background', state: s.background } })
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({ t: 'catalog', upsert: [{ id: 'worker', activity: { background: 1, running: true } }] })
    expect(lines[0]).not.toContain(SECRET_EMAIL); expect(lines[0]).not.toContain('private-task')
    expect((hub.bootstrap().prefs as { expandedOrganizers: string[] }).expandedOrganizers).toEqual(['organizer'])
    hub.deactivate()
  })

  it('publishes a burst of background signals once per window and reprojects only replaced summaries', () => {
    vi.useFakeTimers()
    let list: SessionSummary[] = []
    const summaries = vi.fn(() => list)
    const hub = new Hub({ home: '/Users/alex', rule: { home: '/Users/alex', excluded: [] }, accounts: () => [], prefs: () => basePrefs(), summaries, presentOn: () => 'another' })
    // Cold: an empty catalog, then a first background signal publishes nothing to remove or add.
    hub.activate()
    const lines: string[] = []
    hub.subscribe({ deviceId: 'phone', write: (line) => { lines.push(line); return true }, close: () => {} }, null)
    lines.length = 0
    hub.observe({ type: 'session', sessionId: 'worker', event: { type: 'background', state: { count: 0, tasks: [] } } })
    expect(lines).toHaveLength(0)
    vi.advanceTimersByTime(BACKGROUND_PUBLISH_MS)
    let titleReads = 0
    const stable = baseSummary({ id: 'stable', lastActivityAt: 5 })
    Object.defineProperty(stable, 'title', { enumerable: true, get: () => { titleReads++; return 'Stable' } })
    const worker = (count: number) => baseSummary({ id: 'worker', lastActivityAt: 20, background: { count, tasks: [] } })
    list = [worker(1), stable]
    summaries.mockClear()
    const signal = (count: number) => { list = [worker(count), stable]; hub.observe({ type: 'session', sessionId: 'worker', event: { type: 'background', state: { count, tasks: [] } } }) }
    // First signal: at once. Five more within the window: one publish at its end, with the latest state.
    signal(1)
    expect(lines).toHaveLength(1)
    const projected = titleReads
    expect(projected).toBeGreaterThan(0)
    for (let n = 2; n <= 6; n++) signal(n)
    expect(lines).toHaveLength(1)
    vi.advanceTimersByTime(BACKGROUND_PUBLISH_MS)
    expect(lines).toHaveLength(2)
    expect(JSON.parse(lines[1])).toMatchObject({ t: 'catalog', upsert: [{ id: 'worker', activity: { background: 6 } }] })
    expect(summaries).toHaveBeenCalledTimes(2)
    // The unchanged summary object was projected once for all these publishes.
    expect(titleReads).toBe(projected)
    // A catalog event carries a list at least as recent: it replaces a pending background publish.
    signal(7)
    hub.observe({ type: 'catalog', sessions: list })
    expect(lines).toHaveLength(3)
    vi.advanceTimersByTime(BACKGROUND_PUBLISH_MS)
    expect(lines).toHaveLength(3)
    // Remote access turned off: a pending publish never fires (8 is published at once, 9 never).
    vi.advanceTimersByTime(BACKGROUND_PUBLISH_MS)
    signal(8)
    signal(9)
    expect(summaries).toHaveBeenCalledTimes(3)
    hub.deactivate()
    vi.advanceTimersByTime(BACKGROUND_PUBLISH_MS)
    expect(summaries).toHaveBeenCalledTimes(3)
  })

  it('redacts short local parts as whole words only', () => {
    expect(new Redactor([{ email: 'al@x.io', label: 'Perso', letter: 'P' }]).text('compte al actif, alias ok')).toBe('compte P actif, alias ok')
  })

  it('limits: redacted message, never the last prompt', () => {
    const l = projectLimit({ accountId: 'acct-1', message: `Limit for ${SECRET_EMAIL}`, resetsAt: 5, lastPrompt: 'my private prompt' }, redactor)!
    expect(JSON.stringify(l)).not.toContain(SECRET_EMAIL); expect(JSON.stringify(l)).not.toContain('private prompt')
  })

  it('skips projection, comparison and encoding while dormant, encodes each summary once, and never leaves a gap on return', () => {
    vi.useFakeTimers()
    let list: SessionSummary[] = [baseSummary({ id: 'c1', title: 'Initial' })]
    const summaries = vi.fn(() => list)
    let bridgeSnap: { room?: undefined; bridges: []; totalUnread: number; activeCount: number; attentionCount: number } = { bridges: [], totalUnread: 0, activeCount: 0, attentionCount: 0 }
    const hub = new Hub({
      home: '/Users/alex', rule: { home: '/Users/alex', excluded: [] },
      accounts: () => [account], prefs: () => basePrefs({ modules: { delivery: false, githubBridge: true, testWallet: false, jarvis: false, design: false, apexChats: false, loadManager: false } }),
      summaries, presentOn: () => null, agentChat: () => bridgeSnap
    })

    // Cold/dormant after activate: zero summaries read, zero encoding
    hub.activate()
    expect(summaries).toHaveBeenCalledTimes(0)
    expect(hub.canResumeFrom(0)).toBe(false)

    // Events while no phone has ever synced do zero projection/encoding and keep seq unchanged
    list = [baseSummary({ id: 'c1', title: 'Changed while dormant' })]
    hub.observe({ type: 'session', sessionId: 'c1', event: { type: 'background', state: { count: 1, tasks: [] } } })
    hub.observe({ type: 'catalog', sessions: list })
    hub.observe({ type: 'prefs', prefs: basePrefs() })
    hub.observe({ type: 'projects', projects: [] })
    hub.observe({ type: 'github-bridge', snapshot: bridgeSnap })
    expect(summaries).toHaveBeenCalledTimes(0)
    expect(hub.seq).toBe(0)

    // First phone bootstraps: wakes hub and projects/encodes each summary once
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const boot = hub.bootstrap()
    expect((boot.sessions as { title: string }[])[0].title).toBe('Changed while dormant')
    const seqAfterBoot = boot.seq as number
    expect(hub.canResumeFrom(seqAfterBoot)).toBe(true)

    // Changed summary on publishCatalog is JSON-encoded once (not twice via push)
    stringifySpy.mockClear()
    const subLines: Record<string, unknown>[] = []
    const sub = { deviceId: 'p1', write: (l: string) => { subLines.push(JSON.parse(l)); return true }, close: () => {} }
    hub.subscribe(sub, seqAfterBoot)
    subLines.length = 0
    const updated = baseSummary({ id: 'c1', title: 'UniqueMarkerOnce' })
    list = [updated]
    hub.observe({ type: 'catalog', sessions: list })
    expect(subLines).toHaveLength(1)
    expect(subLines[0]).toMatchObject({ t: 'catalog', upsert: [{ id: 'c1', title: 'UniqueMarkerOnce' }] })
    const summaryStringifies = stringifySpy.mock.calls.filter(([arg]) => typeof arg === 'object' && arg !== null && JSON.stringify(arg).includes('UniqueMarkerOnce'))
    expect(summaryStringifies).toHaveLength(1)
    stringifySpy.mockRestore()

    // Short disconnect: phone comes back and receives every change from replay buffer
    const seqBeforeShortLeave = hub.seq
    hub.unsubscribe(sub)
    vi.advanceTimersByTime(5 * 60_000)
    list = [baseSummary({ id: 'c1', title: 'During short disconnect' })]
    hub.observe({ type: 'catalog', sessions: list })
    expect(hub.canResumeFrom(seqBeforeShortLeave)).toBe(true)
    const replayLines: Record<string, unknown>[] = []
    const sub2 = { deviceId: 'p1', write: (l: string) => { replayLines.push(JSON.parse(l)); return true }, close: () => {} }
    hub.subscribe(sub2, seqBeforeShortLeave)
    expect(replayLines.some((l) => l.t === 'catalog' && (l.upsert as { title: string }[])[0]?.title === 'During short disconnect')).toBe(true)
    expect(replayLines.some((l) => l.t === 'resync')).toBe(false)

    // Long disconnect (> 20 min): hub sleeps, skips all work, and returning phone MUST get resync / full snapshot, never a gap
    const seqBeforeLongLeave = hub.seq
    hub.unsubscribe(sub2)
    vi.advanceTimersByTime(21 * 60_000)
    summaries.mockClear()
    list = [baseSummary({ id: 'c1', title: 'During long absence' }), baseSummary({ id: 'c2', title: 'Added while asleep' })]
    hub.observe({ type: 'session', sessionId: 'c1', event: { type: 'background', state: { count: 2, tasks: [] } } })
    hub.observe({ type: 'catalog', sessions: list })
    bridgeSnap = { bridges: [], totalUnread: 3, activeCount: 1, attentionCount: 0 }
    hub.observe({ type: 'github-bridge', snapshot: bridgeSnap })
    expect(summaries).toHaveBeenCalledTimes(0)
    expect(hub.canResumeFrom(seqBeforeLongLeave)).toBe(false)

    // Direct stream reconnect with old seq gets resync (never silent catch-up)
    const returnLines: Record<string, unknown>[] = []
    const sub3 = { deviceId: 'p1', write: (l: string) => { returnLines.push(JSON.parse(l)); return true }, close: () => {} }
    hub.subscribe(sub3, seqBeforeLongLeave)
    expect(returnLines.map((l) => l.t)).toEqual(['hello', 'resync'])
    hub.deactivate()
  })
})

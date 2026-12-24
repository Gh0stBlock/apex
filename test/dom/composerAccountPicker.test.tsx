// @vitest-environment jsdom
import { act } from 'react'
import { useDomHost } from './helpers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Account, AccountRouting, Effort, PermissionMode, SessionSummary } from '../../src/shared/types'
import { Composer } from '../../src/renderer/src/components/Composer'
import { routeProviderAccount, supportsAutoRouting } from '../../src/shared/quota'
import { accountModel } from '../../src/shared/accountModels'
import { providerOf, isApiAccount } from '../../src/shared/types'

const future = Math.ceil(Date.now() / 1000) + 3600

const mocks = vi.hoisted(() => ({
  send: vi.fn(async () => true),
  update: vi.fn(async () => {}),
  setDraft: vi.fn(),
  state: {
    accounts: [] as Account[],
    sessions: [] as SessionSummary[],
    statuses: {} as Record<string, string>,
    backgrounds: {} as Record<string, any>,
    stopping: {} as Record<string, any>,
    convs: {} as Record<string, any>,
    newDraft: {
      cwd: '/work/apex',
      accountId: 'claude-fast',
      accountRouting: 'auto' as AccountRouting,
      model: 'claude-opus-5-5',
      effort: 'xhigh' as Effort,
      permissionMode: 'bypassPermissions' as PermissionMode,
      fastMode: false
    },
    prefs: {
      language: 'en' as 'fr' | 'en',
      defaultModel: 'claude-opus-5-5',
      defaultEffort: 'xhigh' as Effort,
      defaultMode: 'bypassPermissions' as PermissionMode,
      recentCwds: ['/work/apex'],
      autoSwitch: false,
      guardConnectors: true,
      modules: undefined as Record<string, boolean> | undefined
    }
  }
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (state: typeof mocks.state) => unknown) => select(mocks.state),
  getState: () => mocks.state,
  sendMessage: mocks.send,
  updateSession: mocks.update,
  setNewDraft: (patch: any) => {
    mocks.setDraft(patch)
    const next = { ...mocks.state.newDraft, ...patch }
    if (patch.accountId && patch.accountId !== mocks.state.newDraft.accountId) {
      const target = mocks.state.accounts.find(a => a.id === patch.accountId)
      const prev = mocks.state.accounts.find(a => a.id === mocks.state.newDraft.accountId)
      if (!target || !prev || providerOf(target) !== providerOf(prev) || isApiAccount(target)) {
        next.model = patch.model ?? accountModel(target, mocks.state.prefs.defaultModel)
      }
    }
    if (next.accountRouting === 'auto') {
      const cur = mocks.state.accounts.find(a => a.id === next.accountId)
      if (cur && supportsAutoRouting(providerOf(cur))) {
        const routed = routeProviderAccount(mocks.state.accounts, providerOf(cur) as 'claude' | 'antigravity', next.model, { preferredId: cur.id, includeBlocked: true })
        if (routed) next.accountId = routed.account.id
      } else {
        next.accountRouting = 'manual'
      }
    }
    mocks.state.newDraft = next
  },
  interrupt: vi.fn(),
  pickFolder: vi.fn(),
  setConversationFastMode: vi.fn(),
  toast: vi.fn(),
  api: { importFiles: vi.fn(), previewFile: vi.fn(), openExternal: vi.fn() }
}))

vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }),
  translate: (fr: string, en?: string) => en ?? fr
}))

const dom = useDomHost({ resizeObserver: true })
const click = (el: HTMLElement) => act(async () => el.click())
const render = (sessionId: string | null = null) => act(async () => dom.root.render(<Composer sessionId={sessionId} />))

function makeAccounts(): Account[] {
  const claudeModels = [
    { value: 'default', label: 'Default', resolvedModel: 'claude-opus-5-5' },
    { value: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5' },
    { value: 'fable', label: 'Fable 5.2' },
    { value: 'sonnet', label: 'Sonnet 5.5' }
  ]
  return [
    {
      id: 'claude-blocked', label: 'alex.personal', letter: 'J', color: '#333333', kind: 'cli', configDir: null, loggedIn: true, provider: 'claude',
      email: 'j@example.com', models: claudeModels,
      usage: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: future + 2 * 86400, updatedAt: Date.now(), sevenDay: { utilization: 1, resetsAt: future + 2 * 86400 } }
    },
    {
      id: 'claude-reserve', label: 'reserve', letter: 'M', color: '#aa5500', kind: 'profile', configDir: '/p1', loggedIn: true, provider: 'claude',
      email: 'm@example.com', models: claudeModels,
      usage: { status: 'allowed', updatedAt: Date.now(), sevenDay: { utilization: 0.98, resetsAt: future + 7200 }, scoped: [{ label: 'Fable', utilization: 0.1, resetsAt: future + 7200, sharePercent: 50 }] }
    },
    {
      id: 'claude-weekly', label: 'Claude', letter: 'C', color: '#2266aa', kind: 'profile', configDir: '/p2', loggedIn: true, provider: 'claude',
      email: 'c1@example.com', models: claudeModels,
      usage: { status: 'allowed', updatedAt: Date.now(), sevenDay: { utilization: 0.94, resetsAt: future + 5 * 86400 }, scoped: [{ label: 'Fable', utilization: 0.3, resetsAt: future + 5 * 86400, sharePercent: 50 }] }
    },
    {
      id: 'claude-fast', label: 'Claude', letter: 'C', color: '#22aa66', kind: 'profile', configDir: '/p3', loggedIn: true, provider: 'claude',
      email: 'c2@example.com', models: claudeModels,
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.82, resetsAt: future + 3600 }, sevenDay: { utilization: 0.09, resetsAt: future + 7 * 86400 }, scoped: [{ label: 'Fable', utilization: 0.96, resetsAt: future + 7 * 86400, sharePercent: 50 }] }
    },
    {
      id: 'codex-cli', label: 'ChatGPT', letter: 'O', color: '#111111', kind: 'profile', configDir: '/cx', loggedIn: true, provider: 'codex',
      email: 'gpt@example.com', models: [{ value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' }],
      usage: { status: 'allowed', updatedAt: Date.now(), windows: [{ label: '7 jours', utilization: 0.04, resetsAt: future + 6 * 86400 }] }
    },
    {
      id: 'antigravity-personal', label: 'Antigravity', letter: 'G', color: '#4285f4', kind: 'profile', configDir: null, loggedIn: true, provider: 'antigravity',
      models: [{ value: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
      usage: { status: 'allowed', updatedAt: Date.now(), fiveHour: { utilization: 0.06, resetsAt: future + 3600 }, sevenDay: { utilization: 0.38, resetsAt: future + 6 * 86400 } }
    },
    {
      id: 'api-1', label: 'Abliteration', letter: 'A', color: '#993399', kind: 'profile', configDir: '/ab', loggedIn: true, provider: 'abliteration',
      models: [{ value: 'model-x', label: 'Model X' }]
    }
  ]
}

beforeEach(() => {Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  mocks.state.accounts = makeAccounts()
  mocks.state.sessions = []
  mocks.state.statuses = {}
  mocks.state.backgrounds = {}
  mocks.state.stopping = {}
  mocks.state.prefs.modules = undefined
  mocks.state.newDraft = {
    cwd: '/work/apex',
    accountId: 'claude-fast',
    accountRouting: 'auto',
    model: 'claude-opus-5-5',
    effort: 'xhigh',
    permissionMode: 'bypassPermissions',
    fastMode: false
  }
  mocks.send.mockClear()
  mocks.update.mockClear()
  mocks.setDraft.mockClear()})


describe('Composer provider-first account selector', () => {
  it('shows Claude, ChatGPT and Google at the first level, with chevrons only for Claude and Google, and shows the chosen account before sending', async () => {
    await render(null)
    const trigger = dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!
    expect(trigger.textContent).toContain('Claude')
    expect(trigger.textContent).toContain('Auto')
    expect(trigger.getAttribute('aria-label')).toContain('c2@example.com')

    await click(trigger)
    const listbox = document.querySelector<HTMLElement>('[role="listbox"]')!
    expect(listbox.querySelector('button button')).toBeNull()

    const topOptions = [...listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(topOptions.map(el => el.dataset.value)).toEqual(['auto:claude', 'codex-cli', 'auto:antigravity', 'api-1'])
    expect(topOptions[0].textContent).toContain('c2@example.com')
    expect(topOptions[2].textContent).toContain('Antigravity')

    // Only Claude and Google have disclosure chevrons; ChatGPT uses its single account directly.
    const chevrons = [...listbox.querySelectorAll<HTMLButtonElement>('.popover-expand')]
    expect(chevrons).toHaveLength(2)

    // Clicking Claude's chevron reveals individual accounts without closing the menu.
    await click(chevrons[0])
    const expanded = [...listbox.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    expect(expanded.map(el => el.dataset.value)).toContain('claude-reserve')
    expect(expanded.find(el => el.dataset.value === 'claude-reserve')?.textContent).toContain('reserve')

    // Clicking a specific Claude account pins it manually.
    await click(expanded.find(el => el.dataset.value === 'claude-reserve')!)
    expect(mocks.setDraft).toHaveBeenCalledWith({ accountId: 'claude-reserve', accountRouting: 'manual' })
    expect(document.querySelector('[role="listbox"]')).toBeNull()

    await render(null)
    expect(dom.host.querySelector('.composer-account .composer-account-label')?.textContent).toBe('reserve')
    expect(dom.host.querySelector('.composer-account .composer-account-auto')).toBeNull()

    // Clicking ChatGPT directly selects the single ChatGPT account in one click.
    await click(dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
    await click(document.querySelector<HTMLButtonElement>('[role="option"][data-value="codex-cli"]')!)
    expect(mocks.setDraft).toHaveBeenLastCalledWith({ accountId: 'codex-cli', accountRouting: 'manual' })

    // Clicking Google selects Google auto and displays Antigravity immediately; chevron reveals connected Google account(s).
    await render(null)
    await click(dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
    await click(document.querySelector<HTMLButtonElement>('[role="option"][data-value="auto:antigravity"]')!)
    expect(mocks.setDraft).toHaveBeenLastCalledWith({ accountId: 'antigravity-personal', accountRouting: 'auto' })
    await render(null)
    expect(dom.host.querySelector('.composer-account .composer-account-label')?.textContent).toBe('Antigravity')
    expect(dom.host.querySelector('.composer-account .composer-account-auto')?.textContent).toBe('Auto')

    await click(dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
    const googleChevron = [...document.querySelectorAll<HTMLButtonElement>('.popover-expand')][1]
    await click(googleChevron)
    const googleChild = document.querySelector<HTMLButtonElement>('[role="option"][data-value="antigravity-personal"]')!
    expect(googleChild).not.toBeNull()
    await click(googleChild)
    expect(mocks.setDraft).toHaveBeenLastCalledWith({ accountId: 'antigravity-personal', accountRouting: 'manual' })
  })

  it('re-routes the displayed Claude account immediately before sending when switching to Fable', async () => {
    await render(null)
    // Opus 5.5 picks claude-fast (5h 82% < 90%, resets soonest), even though claude-fast has Fable at 96% reserve.
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c2@example.com')

    // Switch model to Fable: claude-fast has Fable=96% (reserve), so composer re-routes immediately to claude-weekly (Fable=30%).
    await click(dom.host.querySelector<HTMLButtonElement>('.composer-model .picker-trigger')!)
    await click(document.querySelector<HTMLButtonElement>('[role="option"][data-value="fable"]')!)
    await render(null)
    expect(mocks.state.newDraft.accountId).toBe('claude-weekly')
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c1@example.com')
  })

  it('supports keyboard ArrowRight/ArrowLeft disclosure and skips chevron buttons on ArrowDown', async () => {
    await render(null)
    await click(dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
    expect((document.activeElement as HTMLElement)?.dataset.value).toBe('auto:claude')

    // ArrowDown moves directly from Claude to ChatGPT, skipping the chevron button.
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect((document.activeElement as HTMLElement)?.dataset.value).toBe('codex-cli')

    // ArrowUp returns to Claude, ArrowRight expands Claude accounts, ArrowDown enters first child, ArrowLeft collapses back to Claude.
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })) })
    expect((document.activeElement as HTMLElement)?.dataset.value).toBe('auto:claude')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(document.querySelector('[role="option"][data-value="claude-blocked"]')).not.toBeNull()
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
    expect((document.activeElement as HTMLElement)?.dataset.value).toBe('claude-blocked')
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })) })
    expect(document.querySelector('[role="option"][data-value="claude-blocked"]')).toBeNull()
    expect((document.activeElement as HTMLElement)?.dataset.value).toBe('auto:claude')
  })

  it('shows a pending safe handover notice on a busy auto Claude thread without disrupting the active turn', async () => {
    mocks.state.sessions = [{
      id: 's-busy', title: 'Working thread', cwd: '/work/apex', provider: 'claude',
      accountId: 'claude-reserve', accountRouting: 'auto', model: 'claude-opus-5-5',
      effort: 'xhigh', permissionMode: 'bypassPermissions', pinned: false, archived: false,
      lastActivityAt: Date.now(), source: 'relais', hasTranscript: true, status: 'running', heldElsewhere: false
    }]
    mocks.state.statuses = { 's-busy': 'running' }
    await render('s-busy')
    // While running, trigger keeps showing the currently running account (reserve), plus a safe handover notice for the next account.
    expect(dom.host.querySelector('.composer-account .composer-account-label')?.textContent).toBe('reserve')
    expect(dom.host.textContent).toContain('Automatic handover at the next safe moment')
    expect(dom.host.textContent).toContain('c2@example.com')
  })

  it('shows reserve-pause and auto-resume hint when every Claude account is in reserve', async () => {
    for (const acc of mocks.state.accounts.filter(a => a.provider === 'claude')) {
      if (acc.id === 'claude-weekly') acc.usage!.sevenDay!.utilization = 0.96
      if (acc.id === 'claude-fast') acc.usage!.fiveHour!.utilization = 0.92
    }
    await render(null)
    await click(dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
    const claudeAuto = document.querySelector<HTMLButtonElement>('[role="option"][data-value="auto:claude"]')!
    expect(claudeAuto.textContent).toContain('Reserve pause (90% / 95%)')
    expect(claudeAuto.textContent).toContain('auto-resumes')
  })

  it('keeps the account popover position and maxHeight stable without scrollbar wrap/unwrap flicker', async () => {
    let onResize: ResizeObserverCallback | undefined
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) { onResize = cb }
      observe() {}
      disconnect() {}
    })
    const prevHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 820 })
    try {
      await render(null)
      const trigger = dom.host.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({ left: 210, right: 355, top: 766, bottom: 794, width: 145, height: 28, x: 210, y: 766, toJSON: () => ({}) })
      await click(trigger)
      const popover = document.querySelector<HTMLElement>('.popover')!
      // Simulate Retina subpixel natural height (357.4px) where setting maxHeight=357 triggers a 10px scrollbar that wraps lines to 396px.
      const overflows = () => {
        const mh = Number.parseFloat(popover.style.maxHeight)
        return Number.isFinite(mh) && mh < 357.4
      }
      Object.defineProperty(popover, 'clientHeight', { configurable: true, get: () => 355 })
      Object.defineProperty(popover, 'scrollHeight', { configurable: true, get: () => (overflows() ? 396 : 355) })
      vi.spyOn(popover, 'getBoundingClientRect').mockImplementation(() => ({
        left: 15, right: 355, top: Number.parseFloat(popover.style.top) || 0, bottom: (Number.parseFloat(popover.style.top) || 0) + 357.4,
        width: 340, height: 357.4, x: 15, y: Number.parseFloat(popover.style.top) || 0, toJSON: () => ({})
      }))
      await act(async () => { onResize?.([], {} as ResizeObserver) })
      const topAfterFirst = popover.style.top
      const maxAfterFirst = Number.parseFloat(popover.style.maxHeight)
      expect(maxAfterFirst).toBeGreaterThanOrEqual(480)
      for (let i = 0; i < 6; i++) {
        await act(async () => { onResize?.([], {} as ResizeObserver) })
        expect(popover.style.top).toBe(topAfterFirst)
        expect(Number.parseFloat(popover.style.maxHeight)).toBe(maxAfterFirst)
      }
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevHeight })
    }
  })

  it('announces the load-scored account for new drafts and stays on the open conversation account when Load Manager is on', async () => {
    // claude-fast: 5h 82% (headroom 8/0.5=16), 7d 9% (86/7=12.3) -> score 12.3.
    // claude-weekly: give it 7d 35% resetting in 2d -> score (95-35)/2 = 30 (beats claude-fast when Load Manager is on, while claude-fast still wins legacy earliest-reset when off).
    const weekly = mocks.state.accounts.find(a => a.id === 'claude-weekly')!
    weekly.usage!.sevenDay = { utilization: 0.35, resetsAt: future + 2 * 86400 }

    // Module off: legacy order picks claude-fast (earliest reset).
    await render(null)
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c2@example.com')

    // Module on, new draft: follows score and announces claude-weekly (c1@example.com).
    mocks.state.prefs.modules = { loadManager: true }
    await render(null)
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c1@example.com')

    // Neighbours crowd claude-weekly (4 running -> 30/5 = 6 < 12.3): new draft announces claude-fast (c2@example.com).
    mocks.state.sessions = Array.from({ length: 4 }, (_, i) => ({
      id: `busy-${i}`, title: `Busy ${i}`, cwd: '/work/apex', provider: 'claude' as const,
      accountId: 'claude-weekly', accountRouting: 'auto' as const, model: 'claude-opus-5-5',
      effort: 'xhigh' as const, permissionMode: 'bypassPermissions' as const, pinned: false, archived: false,
      lastActivityAt: Date.now(), source: 'relais' as const, hasTranscript: true, status: 'running' as const, heldElsewhere: false
    }))
    mocks.state.statuses = Object.fromEntries(mocks.state.sessions.map(s => [s.id, 'running']))
    await render(null)
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c2@example.com')

    // Open conversation on claude-weekly (idle, under_reserve): stays on claude-weekly despite the 4 busy neighbours.
    mocks.state.sessions.push({
      id: 's-open', title: 'Open chat', cwd: '/work/apex', provider: 'claude',
      accountId: 'claude-weekly', accountRouting: 'auto', model: 'claude-opus-5-5',
      effort: 'xhigh', permissionMode: 'bypassPermissions', pinned: false, archived: false,
      lastActivityAt: Date.now(), source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false
    })
    mocks.state.statuses['s-open'] = 'idle'
    await render('s-open')
    expect(dom.host.querySelector('.composer-account .picker-trigger')?.getAttribute('aria-label')).toContain('c1@example.com')
  })

  it('offers a click to send as soon as something is typed while Claude works, and keeps Stop beside it', async () => {
    mocks.state.sessions = [{
      id: 's-busy', title: 'Busy chat', cwd: '/work/apex', provider: 'claude', accountId: 'claude-weekly', model: 'claude-opus-5-5',
      effort: 'xhigh', permissionMode: 'bypassPermissions', pinned: false, archived: false,
      lastActivityAt: Date.now(), source: 'relais', hasTranscript: true, status: 'running', heldElsewhere: false
    }]
    mocks.state.statuses = { 's-busy': 'running' }
    const send = () => dom.host.querySelector<HTMLButtonElement>('[aria-label="Send message"]')
    await render('s-busy')
    const box = dom.host.querySelector('textarea')!
    expect(box.placeholder).toBe('Write while it works…')
    expect(send()).toBeNull()
    expect(dom.host.querySelector('[aria-label="Stop response"]')).not.toBeNull()
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Where are we?')
      box.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(dom.host.querySelector('[aria-label="Stop response"]')).not.toBeNull()
    await click(send()!)
    expect(mocks.send).toHaveBeenCalledWith('Where are we?', [], [], 's-busy')
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { click, useDomHost } from './helpers'
import type { Account, SessionSummary } from '../../src/shared/types'
import type { InterruptedConversation, RecoveryView } from '../../src/shared/recovery'
import { ResumeInterrupted } from '../../src/renderer/src/components/ResumeInterrupted'
import { Composer } from '../../src/renderer/src/components/Composer'
import { textDrafts } from '../../src/renderer/src/composerDrafts'

const mocks = vi.hoisted(() => ({
  resume: vi.fn(async () => ({ started: 2, failed: 0, uncertain: 0 })),
  forget: vi.fn(async () => {}),
  dismiss: vi.fn(async () => {}),
  cancel: vi.fn(async () => {}),
  select: vi.fn(async () => {}),
  toast: vi.fn(),
  send: vi.fn(async () => true),
  state: {
    recovery: {
      resuming: false,
      conversations: [] as InterruptedConversation[]
    } as RecoveryView,
    sessions: [
      { id: 'g1', title: 'Google PR', cwd: '/repo', accountId: 'antigravity-personal', provider: 'antigravity', model: 'gemini-4-carbon', effort: 'high', permissionMode: 'default', status: 'idle', pinned: false, archived: false, lastActivityAt: 3, source: 'relais', hasTranscript: true, heldElsewhere: false }
    ] as SessionSummary[],
    accounts: [
      { id: 'antigravity-personal', label: 'Google', letter: 'G', color: '#4285F4', provider: 'antigravity', kind: 'profile', configDir: null, loggedIn: true, models: [{ value: 'gemini-4-carbon', label: 'Carbon', efforts: ['high'] }] },
      { id: 'claude-work', label: 'Claude Work', letter: 'C', color: '#D97757', provider: 'claude', kind: 'profile', configDir: null, loggedIn: true, models: [] }
    ] as Account[],
    convs: {
      g1: { items: [{ id: 'inbox:1', kind: 'notice', tone: 'info', fromConversation: 'c1', text: 'Direct message' }] }
    },
    statuses: { g1: 'idle' } as Record<string, string>,
    backgrounds: {},
    stopping: {},
    newDraft: { cwd: '/repo', accountId: 'antigravity-personal', model: 'gemini-4-carbon', effort: 'high', permissionMode: 'default' },
    prefs: { defaultModel: 'default', defaultEffort: 'high', defaultMode: 'default', recentCwds: [] }
  }
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
  select: mocks.select,
  toast: mocks.toast,
  sendMessage: mocks.send,
  updateSession: vi.fn(),
  interrupt: vi.fn(),
  pickFolder: vi.fn(),
  setNewDraft: vi.fn(),
  setConversationFastMode: vi.fn(),
  api: {
    resumeInterrupted: mocks.resume,
    forgetInterrupted: mocks.forget,
    dismissInterrupted: mocks.dismiss,
    cancelInterrupted: mocks.cancel,
    importFiles: vi.fn(),
    openExternal: vi.fn()
  }
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }),
  translate: (fr: string, en?: string) => en ?? fr
}))

const dom = useDomHost({ resizeObserver: true })

beforeEach(() => {
  textDrafts.edit('g1', '')
  mocks.resume.mockReset().mockResolvedValue({ started: 2, failed: 0, uncertain: 0 })
  mocks.forget.mockReset().mockResolvedValue(undefined)
  mocks.dismiss.mockReset().mockResolvedValue(undefined)
  mocks.cancel.mockReset().mockResolvedValue(undefined)
  mocks.select.mockReset().mockResolvedValue(undefined)
  mocks.toast.mockReset()
  const now = Date.now()
  mocks.state.recovery = {
    resuming: false,
    conversations: [
      { id: 'c1', title: 'Claude PR', provider: 'claude', accountId: 'claude-work', at: now - 60_000, status: 'pending', stale: false, uncertain: false },
      { id: 'g1', title: 'Google PR', provider: 'antigravity', accountId: 'antigravity-personal', at: now - 120_000, status: 'pending', stale: false, uncertain: false },
      { id: 'old1', title: 'Old Codex PR', provider: 'codex', accountId: null, at: now - 30 * 3600_000, status: 'pending', stale: true, uncertain: false },
      { id: 'blk1', title: 'Limited chat', provider: 'claude', accountId: 'claude-work', at: now - 180_000, status: 'blocked', stale: false, reasonCode: 'account_limited', uncertain: false }
    ]
  }
})

it('opens the RecoveryPopover from one compact header pill, pre-checks recent pending items only, and supports selective resume, open, forget and two-step dismiss', async () => {
  await dom.render(<><ResumeInterrupted current={mocks.state.sessions[0]} /><Composer sessionId="g1" /></>)
  expect(dom.host.textContent).not.toContain('Continue with incoming messages')

  // Single compact pill with attention dot (blocked item present), does not blindly fire on click.
  const pill = dom.host.querySelector<HTMLButtonElement>('.recovery-pill')!
  expect(pill.textContent).toContain('Interrupted · 4')
  expect(pill.querySelector('.recovery-pill-dot')).not.toBeNull()
  expect(dom.host.querySelectorAll('.recovery-controls button')).toHaveLength(1)

  await click(pill)
  expect(mocks.resume).not.toHaveBeenCalled()

  const popover = document.querySelector<HTMLElement>('.recovery-popover')!
  expect(popover).not.toBeNull()
  // Popover must declare .popover and .no-drag so native browser views hide behind it and drag regions never swallow clicks.
  expect(popover.classList.contains('popover')).toBe(true)
  expect(popover.classList.contains('no-drag')).toBe(true)
  // Inline localized blocked reason is rendered directly in DOM, not hidden in a tooltip.
  expect(popover.textContent).toContain('Blocked')
  expect(popover.textContent).toContain('This account has reached its usage limit.')
  // Recent (< 24h) ready items checked by default; Older (> 24h) unchecked & collapsed.
  const checks = [...popover.querySelectorAll<HTMLInputElement>('.recovery-row-check')]
  expect(checks.filter(c => c.checked)).toHaveLength(2)
  const footerResume = popover.querySelector<HTMLButtonElement>('.recovery-list-footer .primary')!
  expect(footerResume.textContent).toBe('Resume selected (2)')

  // Resume selected passes the exact selected subset IDs.
  await click(footerResume)
  expect(mocks.resume).toHaveBeenCalledExactlyOnceWith(['c1', 'g1'], true, undefined)
  expect(mocks.toast).toHaveBeenCalledWith('2 conversations resumed', 'info')

  // Per-row dismiss calls forgetInterrupted(id).
  await act(async () => popover.querySelector<HTMLButtonElement>('[data-recovery-id="blk1"] .recovery-row-forget')!.click())
  expect(mocks.forget).toHaveBeenCalledExactlyOnceWith('blk1')

  // Two-step Dismiss all requires explicit confirmation when > 1 item.
  const dismissBtn = [...popover.querySelectorAll<HTMLButtonElement>('.recovery-text-btn')].find(b => b.textContent === 'Dismiss all')!
  await click(dismissBtn)
  expect(mocks.dismiss).not.toHaveBeenCalled()
  const confirmBtn = [...popover.querySelectorAll<HTMLButtonElement>('.recovery-text-btn')].find(b => b.textContent === 'Confirm dismiss')!
  await click(confirmBtn)
  expect(mocks.dismiss).toHaveBeenCalledExactlyOnceWith('all')
})

it('shows live batch progress and Stop remaining while a batch is resuming', async () => {
  mocks.state.recovery = {
    resuming: true,
    batchProgress: { total: 4, done: 1, activeIds: ['c1'] },
    conversations: [
      { id: 'c1', title: 'Claude PR', provider: 'claude', accountId: 'claude-work', at: Date.now() - 60_000, status: 'resuming', stale: false, uncertain: false },
      { id: 'g1', title: 'Google PR', provider: 'antigravity', accountId: 'antigravity-personal', at: Date.now() - 120_000, status: 'pending', stale: false, uncertain: false }
    ]
  }
  await dom.render(<ResumeInterrupted current={mocks.state.sessions[0]} />)
  const pill = dom.host.querySelector<HTMLButtonElement>('.recovery-pill')!
  expect(pill.textContent).toContain('1/4 resuming…')
  await click(pill)
  const stopBtn = [...document.querySelectorAll<HTMLButtonElement>('.recovery-list-footer button')].find(b => b.textContent === 'Stop remaining')!
  await click(stopBtn)
  expect(mocks.cancel).toHaveBeenCalledOnce()
})

it('offers a stopped Google chat a single Resume chat pill when 0 tracked interruptions exist', async () => {
  mocks.state.recovery = { resuming: false, conversations: [] }
  const current = { ...mocks.state.sessions[0], id: 'stopped', googleResume: 'suggested' as const, status: 'error' as const }
  await dom.render(<ResumeInterrupted current={current} />)
  const button = dom.host.querySelector<HTMLButtonElement>('.recovery-pill')!
  expect(button.getAttribute('aria-label')).toBe('Resume this Google chat')
  await click(button)
  expect(mocks.resume).toHaveBeenCalledExactlyOnceWith('stopped', true, true)
})

it('shows the Google acknowledgement delay without offering a second send', async () => {
  mocks.state.recovery = {
    resuming: false,
    conversations: [
      { id: 'g1', title: 'Google PR', provider: 'antigravity', accountId: 'antigravity-personal', at: Date.now(), status: 'confirming', stale: false, uncertain: false, confirming: true }
    ]
  }
  await dom.render(<ResumeInterrupted current={mocks.state.sessions[0]} />)
  const pill = dom.host.querySelector<HTMLButtonElement>('.recovery-pill')!
  expect(pill.textContent).toContain('Awaiting Google…')
  await click(pill)
  const popover = document.querySelector<HTMLElement>('.recovery-popover')!
  expect(popover.querySelector('[role="status"]')?.textContent).toBe('Awaiting Google…')
  expect(popover.querySelector<HTMLButtonElement>('.recovery-list-footer .primary')?.disabled).toBe(true)
  expect(mocks.resume).not.toHaveBeenCalled()
})

it('keeps RecoveryPopover height stable across ResizeObserver passes without border-box shrinking', async () => {
  let onResize: ResizeObserverCallback | undefined
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeObserverCallback) { onResize = cb }
    observe() {}
    disconnect() {}
  })
  await dom.render(<ResumeInterrupted current={mocks.state.sessions[0]} />)
  const pill = dom.host.querySelector<HTMLButtonElement>('.recovery-pill')!
  vi.spyOn(pill, 'getBoundingClientRect').mockReturnValue({ left: 800, right: 920, top: 6, bottom: 33, width: 120, height: 27, x: 800, y: 6, toJSON: () => ({}) })
  await click(pill)
  const popover = document.querySelector<HTMLElement>('.recovery-popover')!
  // Simulate Chromium border-box (2px vertical border) with an inner flex scroll list where scrollHeight = borderBox - 2.
  const currentBorderBox = () => Math.min(400, Number.parseFloat(popover.style.maxHeight) || 400)
  Object.defineProperty(popover, 'scrollHeight', { configurable: true, get: () => currentBorderBox() - 2 })
  vi.spyOn(popover, 'getBoundingClientRect').mockImplementation(() => {
    const h = currentBorderBox()
    return { left: 500, right: 920, top: 39, bottom: 39 + h, width: 420, height: h, x: 500, y: 39, toJSON: () => ({}) }
  })
  const initialMax = Number.parseFloat(popover.style.maxHeight)
  expect(initialMax).toBeGreaterThanOrEqual(400)
  for (let i = 0; i < 10; i++) {
    await act(async () => { onResize?.([], {} as ResizeObserver) })
  }
  expect(Number.parseFloat(popover.style.maxHeight)).toBe(initialMax)
  expect(currentBorderBox()).toBe(400)
})

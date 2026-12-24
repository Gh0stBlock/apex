// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { textDrafts } from '../../src/renderer/src/composerDrafts'
import { Composer } from '../../src/renderer/src/components/Composer'
import { useDomHost } from './helpers'

const mocks = vi.hoisted(() => ({
  send: vi.fn(async () => true),
  state: {
    accounts: [{ id: 'a', label: 'Claude', letter: 'C', color: '#333', kind: 'cli', configDir: null, loggedIn: true, provider: 'claude' }],
    sessions: [{ id: 's1', provider: 'claude', accountId: 'a', model: 'default', effort: 'high', permissionMode: 'default' }],
    statuses: {} as Record<string, string>, backgrounds: {}, stopping: {},
    convs: {} as Record<string, { suggestion?: string }>,
    newDraft: { cwd: '/work', accountId: 'a', model: 'default', effort: 'high' },
    prefs: { language: 'en', defaultModel: 'default', defaultEffort: 'high', defaultMode: 'default', recentCwds: [], autoSwitch: false, guardConnectors: true, promptSuggestions: undefined as boolean | undefined }
  }
}))
vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (state: typeof mocks.state) => unknown) => select(mocks.state), getState: () => mocks.state, sendMessage: mocks.send,
  updateSession: vi.fn(), setNewDraft: vi.fn(), interrupt: vi.fn(), pickFolder: vi.fn(), setConversationFastMode: vi.fn(), toast: vi.fn(), api: {}
}))
vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }), translate: (fr: string, en?: string) => en ?? fr }))

const dom = useDomHost({ resizeObserver: true })
const render = (id: string | null = 's1') => act(async () => dom.root.render(<Composer key={Math.random()} sessionId={id} />))
const box = () => dom.host.querySelector<HTMLTextAreaElement>('textarea')!
const chip = () => dom.host.querySelector<HTMLButtonElement>('.composer-suggestion')
const write = (text: string) => act(async () => textDrafts.edit('s1', text))
const press = async (key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  await act(async () => { box().dispatchEvent(event) })
  return event.defaultPrevented
}

beforeEach(async () => {
  await write('')
  mocks.send.mockClear()
  mocks.state.statuses = {}
  mocks.state.convs = { s1: { suggestion: 'run the tests' } }
  mocks.state.prefs.promptSuggestions = undefined
})

describe('Suggested reply in the composer', () => {
  it('shows it in the empty box, Tab only fills the box, Enter then sends it', async () => {
    await render()
    expect(box().placeholder).toBe('run the tests')
    expect(chip()!.getAttribute('aria-label')).toContain('run the tests')
    expect(await press('Enter')).toBe(true)
    expect(mocks.send).not.toHaveBeenCalled() // never sent without being accepted first
    expect(await press('Tab', { shiftKey: true })).toBe(false) // keyboard navigation still works
    expect(await press('Tab')).toBe(true)
    expect(box().value).toBe('run the tests')
    expect(chip()).toBeNull()
    expect(mocks.send).not.toHaveBeenCalled()
    expect(await press('Tab')).toBe(false)
    await press('Enter')
    expect(mocks.send).toHaveBeenCalledTimes(1)
  })
  it('is accepted by the right arrow and by a click', async () => {
    await render()
    await press('ArrowRight')
    expect(box().value).toBe('run the tests')
    await write('')
    await render()
    await act(async () => chip()!.click())
    expect(box().value).toBe('run the tests')
  })
  it('stays away while a reply runs, over a draft, when turned off and when there is none', async () => {
    const hidden = async (id: string | null = 's1') => { await render(id); expect(chip()).toBeNull(); expect(box().placeholder).not.toBe('run the tests'); expect(await press('Tab')).toBe(false) }
    mocks.state.statuses = { s1: 'running' }; await hidden()
    mocks.state.statuses = {}; await write('my own words'); await hidden()
    await write(''); mocks.state.prefs.promptSuggestions = false; await hidden()
    mocks.state.prefs.promptSuggestions = undefined; mocks.state.convs = {}; await hidden(); await hidden(null)
  })
})

// @vitest-environment jsdom
import { act } from 'react'
import { useDomHost } from './helpers'
import { beforeEach, expect, it, vi } from 'vitest'
import {REVEAL_MAIN_CONVERSATION} from '../../src/shared/conversationLinks'
import type { Account, SessionSummary } from '../../src/shared/types'
import { ApexChatsButton } from '../../src/renderer/src/components/ApexChatsButton'
import { Composer } from '../../src/renderer/src/components/Composer'
import { textDrafts } from '../../src/renderer/src/composerDrafts'

const mocks = vi.hoisted(() => ({
  load: vi.fn(), view: vi.fn(), send: vi.fn(), update: vi.fn(), interrupt: vi.fn(), select: vi.fn(), accounts: vi.fn(), unread: vi.fn(async () => {}),
  state: {
    sessions: [] as SessionSummary[], accounts: [] as Account[], statuses: {} as Record<string, string>, backgrounds: {}, stopping: {}, unread: {},
    newDraft: { cwd: '/unrelated', accountId: 'claude', model: 'default', effort: 'high', permissionMode: 'default' },
    prefs: { defaultModel: 'default', defaultEffort: 'high', defaultMode: 'default', recentCwds: [] }
  }
}))
vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (state: typeof mocks.state) => unknown) => select(mocks.state), loadApexChat: mocks.load, setApexChatView: mocks.view,
  sendMessage: mocks.send, updateSession: mocks.update, interrupt: mocks.interrupt, select: mocks.select, openAccounts: mocks.accounts,
  pickFolder: vi.fn(), setNewDraft: vi.fn(), setConversationFastMode: vi.fn(), toast: vi.fn(),
  api: { setUnread: mocks.unread, reveal: vi.fn(), importFiles: vi.fn() }
}))
vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }) }))
vi.mock('../../src/renderer/src/components/Conversation', () => ({
  Conversation: ({ sessionId }: { sessionId: string }) => <div className="conversation" data-session={sessionId}><Composer sessionId={sessionId}/></div>
}))

const dom = useDomHost({ restoreMocks: true, resizeObserver: true })
const toggle = () => dom.host.querySelector<HTMLButtonElement>('.apex-chats-toggle')!
// A closing panel is still drawn for its exit animation, but no longer open.
const panel = () => document.querySelector<HTMLDivElement>('.apex-chats[data-state="open"]')
const drawn = () => document.querySelector<HTMLDivElement>('.apex-chats')
const wait = (ms: number) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)) })
const tab = (target: string) => document.getElementById(`apex-chat-tab-${target}`)!
const click = (element: HTMLElement) => act(async () => element.click())
const pointer = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })) })
const press = (element: Element | Window, key: string, metaKey = false) => act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey, bubbles: true, cancelable: true })) })

beforeEach(() => {Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  localStorage.clear()
  for (const id of ['mac-id', 'mobile-id', 'other']) { textDrafts.edit(id, '') }
  mocks.state.sessions = ['mac-id', 'mobile-id', 'other'].map(id => ({ id, title: id, cwd: '/source/apex', accountId: 'claude', model: 'first', effort: 'high', permissionMode: 'default', status: 'idle' } as SessionSummary))
  mocks.state.accounts = [{ id: 'claude', label: 'Claude', letter: 'T', provider: 'claude', loggedIn: true, models: [{ value: 'first', label: 'First' }, { value: 'second', label: 'Second' }] } as Account,
    { id: 'gpt', label: 'ChatGPT Pro', letter: 'C', provider: 'codex', loggedIn: true, models: [{ value: 'gpt', label: 'GPT' }] } as Account]
  mocks.state.statuses = {}
  mocks.load.mockReset().mockImplementation(async (target: string) => `${target}-id`)
  mocks.view.mockClear(); mocks.send.mockReset().mockResolvedValue(true); mocks.update.mockClear(); mocks.interrupt.mockClear(); mocks.select.mockClear(); mocks.accounts.mockClear()})
const render = (withMain = false) => act(async () => dom.root.render(<>{withMain && <Composer sessionId="other"/>}<ApexChatsButton/></>))

it('opens on demand and retains separate drafts through tab switches, outside dismissal and reopening', async () => {
  await render()
  expect(panel()).toBeNull(); expect(mocks.load).not.toHaveBeenCalled()
  await click(toggle())
  expect(panel()?.getAttribute('role')).toBe('dialog'); expect(document.querySelectorAll('[role="tab"]')).toHaveLength(2)
  await act(async () => textDrafts.edit('mac-id', 'Change the Mac sidebar'))
  await click(tab('mobile'))
  expect(panel()?.querySelector('textarea')?.value).toBe('')
  await act(async () => textDrafts.edit('mobile-id', 'Change the mobile layout'))
  await click(tab('mac'))
  expect(panel()?.querySelector('textarea')?.value).toBe('Change the Mac sidebar')
  await pointer(dom.host)
  expect(panel()).toBeNull(); expect(mocks.view).toHaveBeenLastCalledWith(undefined)
  await click(toggle()); expect(panel()?.querySelector('textarea')?.value).toBe('Change the Mac sidebar')
  await click(tab('mobile')); expect(panel()?.querySelector('textarea')?.value).toBe('Change the mobile layout')
  expect(mocks.send).not.toHaveBeenCalled(); expect(mocks.interrupt).not.toHaveBeenCalled()
})

it('reveals a requested conversation behind the popup and preserves the outgoing draft',async()=>{
  await render();await click(toggle())
  await act(async()=>textDrafts.edit('mac-id','Keep my draft'))
  await act(async()=>window.dispatchEvent(new Event(REVEAL_MAIN_CONVERSATION)))
  expect(panel()).toBeNull()
  expect(textDrafts.get('mac-id').text).toBe('Keep my draft')
  expect(mocks.interrupt).not.toHaveBeenCalled()
})

it('sends from the selected popup, restores a refused draft and keeps the other draft intact', async () => {
  await render(true); await click(toggle()); await click(tab('mobile'))
  await act(async () => { textDrafts.edit('other', 'Main draft'); textDrafts.edit('mobile-id', 'Fix mobile') })
  mocks.send.mockResolvedValueOnce(false)
  await press(panel()!.querySelector('textarea')!, 'Enter')
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith('Fix mobile', [], [], 'mobile-id')
  expect(panel()?.querySelector('textarea')?.value).toBe('Fix mobile')
  expect(textDrafts.get('other').text).toBe('Main draft')
  await press(panel()!.querySelector('textarea')!, 'Enter')
  expect(panel()?.querySelector('textarea')?.value).toBe('')
})

it('lets a real portalled model picker change settings without dismissing the popup', async () => {
  await render(); await click(toggle())
  await click(panel()!.querySelector<HTMLButtonElement>('.composer-model .picker-trigger')!)
  const option = document.querySelector<HTMLElement>('[role="option"][data-value="second"]')!
  await pointer(option); expect(panel()).not.toBeNull()
  await click(option)
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith('mac-id', { model: 'second' })
  expect(panel()).not.toBeNull(); expect(document.querySelector('[role="listbox"]')).toBeNull()
})

it('uses Escape to close a busy popup without stopping its work, then restores focus', async () => {
  mocks.state.statuses['mac-id'] = 'running'
  await render(); await click(toggle())
  await press(panel()!.querySelector('textarea')!, 'Escape')
  expect(panel()).toBeNull(); expect(mocks.interrupt).not.toHaveBeenCalled(); expect(document.activeElement).toBe(toggle())
  await click(toggle()); await click(toggle()); expect(panel()).toBeNull()
})

it('closes a picker first on Escape and routes the attach shortcut only to the popup composer', async () => {
  await render(true); await click(toggle())
  const inputClick = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {})
  await press(window, 'o', true)
  expect(inputClick).toHaveBeenCalledTimes(1)
  expect(inputClick.mock.instances[0]).toBe(panel()!.querySelector('input[type="file"]'))
  await click(panel()!.querySelector<HTMLButtonElement>('.composer-model .picker-trigger')!)
  await press(document.activeElement!, 'Escape')
  expect(document.querySelector('[role="listbox"]')).toBeNull(); expect(panel()).not.toBeNull()
})

it('ignores a late load from an old tab and remembers the selected tab after remount', async () => {
  let finish!: (id: string) => void
  mocks.load.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve }))
  await render(); await click(toggle()); await click(tab('mobile'))
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mobile-id')
  await act(async () => finish('mac-id'))
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mobile-id')
  await act(async () => dom.root.render(<ApexChatsButton key="restart"/>))
  await click(toggle())
  expect(tab('mobile').getAttribute('aria-selected')).toBe('true')
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mobile-id')
})

it('shows native errors, retries without sending and provides keyboard tab navigation and full-view access', async () => {
  mocks.load.mockRejectedValueOnce(Error('Source folder unavailable'))
  await render(); await click(toggle())
  expect(panel()?.querySelector('[role="alert"]')?.textContent).toContain('Source folder unavailable')
  await click([...panel()!.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Retry')!)
  await press(tab('mac'), 'ArrowRight')
  expect(tab('mobile').getAttribute('aria-selected')).toBe('true')
  await click(panel()!.querySelector<HTMLButtonElement>('[aria-label="Open in main view"]')!)
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('mobile-id'); expect(panel()).toBeNull(); expect(mocks.send).not.toHaveBeenCalled()
})

it('animates out without taking input, then unmounts, and reopens at once if pressed meanwhile', async () => {
  await render(); await click(toggle())
  await pointer(dom.host)
  expect(panel()).toBeNull(); expect(drawn()?.getAttribute('data-state')).toBe('closing'); expect(drawn()?.hasAttribute('inert')).toBe(true)
  await click(toggle()); expect(panel()).not.toBeNull()
  await wait(200); expect(panel()).not.toBeNull()
  await click(toggle()); await wait(200)
  expect(drawn()).toBeNull()
})

it('shows a known conversation at once on reopening and after a restart, while it is checked again', async () => {
  await render(); await click(toggle())
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mac-id')
  await click(toggle()); await wait(200)
  mocks.load.mockImplementation(() => new Promise<string>(() => {}))
  await click(toggle())
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mac-id')
  expect(panel()?.textContent).not.toContain('Opening conversation')
  await act(async () => dom.root.render(<ApexChatsButton key="restart"/>))
  await click(toggle())
  expect(panel()?.querySelector('.conversation')?.getAttribute('data-session')).toBe('mac-id')
})

it('names the account and engine of each tab, as a conversation header does, and switches engine from the composer', async () => {
  mocks.state.sessions = mocks.state.sessions.map(session => session.id === 'mobile-id' ? { ...session, accountId: 'gpt', model: 'gpt' } : session)
  await render(); await click(toggle())
  expect(panel()?.querySelector('.apex-chat-account')?.textContent).toContain('Claude')
  expect(panel()?.querySelector('.apex-chat-account')?.textContent).toContain('Anthropic')
  await click(tab('mobile'))
  expect(panel()?.querySelector('.apex-chat-account')?.textContent).toContain('ChatGPT Pro')
  expect(panel()?.querySelector('.apex-chat-account')?.textContent).toContain('OpenAI')
  await click(panel()!.querySelector<HTMLButtonElement>('.composer-account .picker-trigger')!)
  const option = document.querySelector<HTMLElement>('[role="option"][data-value="auto:claude"]')!
  await pointer(option); await click(option)
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith('mobile-id', { accountId: 'claude', accountRouting: 'auto' })
  expect(panel()).not.toBeNull()
})

// @vitest-environment jsdom
/** A long conversation draws its last turns first. Whatever the reader does next works as if all of them were drawn. */
import { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { Item, ItemPatch, RelaisEvent, SessionEvent, SessionSummary } from '../../src/shared/types'
import { nextFrame, setField, useDomHost } from './helpers'

const TURN = 100, VIEWPORT = 600
// Hundreds of turns are drawn for real: the default time is short on a busy machine.
vi.setConfig({ testTimeout: 20_000 })
const listeners: ((event: RelaisEvent) => void)[] = []
const snapshots = new Map<string, Record<string, unknown>>()
const session = (id: string) => ({ id, title: id, cwd: '/work', accountId: 'a1', pinned: false, archived: false, lastActivityAt: 1, source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false, revision: 1 }) as SessionSummary
const ids = Array.from({ length: 20 }, (_, i) => `long-${i}`)
const relais: Record<string, unknown> = {
  boot: async () => ({ prefs: { setupCompleted: true, language: 'en', defaultModel: 'opus', defaultEffort: 'high', defaultMode: 'default', recentCwds: [], modules: {} }, accounts: [{ id: 'a1', label: 'Claude 1', letter: 'C', color: '#D97757', loggedIn: true, kind: 'cli', configDir: null }], sessions: ids.map(session), projects: [], dataDir: '/x' }),
  onEvent: (listener: (event: RelaisEvent) => void) => { listeners.push(listener); return () => {} },
  open: vi.fn(async (id: string) => snapshots.get(id)), cloudTasks: async () => ({ tasks: [] }), localServersBatch: async () => ({})
}
let store: typeof import('../../src/renderer/src/store'), Conversation: typeof import('../../src/renderer/src/components/Conversation')['Conversation']
let revision = 1, next = 0
const dom = useDomHost({ observers: true, restoreMocks: true })
beforeAll(async () => {
  Object.defineProperty(window, 'relais', { value: new Proxy(relais, { get: (known, name: string) => name in known ? known[name] : async () => undefined }), configurable: true })
  store = await import('../../src/renderer/src/store'); ({ Conversation } = await import('../../src/renderer/src/components/Conversation'))
  await store.boot()
}, 60_000)
beforeEach(() => {
  // Every turn is 100 px high, in a thread seen through 600 px.
  const isThread = (node: Element) => node.classList.contains('messages')
  let known: { list: HTMLCollection; count: number; first?: Element; rows: Map<Element, number> } | undefined
  const rows = (thread: HTMLElement) => {
    const list = thread.firstElementChild!.children
    if (known?.list !== list || known.count !== list.length || known.first !== list[0]) known = { list, count: list.length, first: list[0], rows: new Map([...list].filter(node => node.matches('[data-turn-id]:not([hidden])')).map((node, i) => [node, i])) }
    return known.rows
  }
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) { return isThread(this) ? VIEWPORT : 0 })
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return isThread(this) ? rows(this).size * TURN : 0 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (isThread(this)) return new DOMRect(0, 0, 800, VIEWPORT)
    const thread = this.closest<HTMLElement>('.messages'), turn = this.closest('[data-turn-id]')
    return thread && turn ? new DOMRect(0, (rows(thread).get(turn) ?? -1) * TURN - thread.scrollTop, 800, TURN) : new DOMRect()
  })
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
})
afterEach(() => { window.getSelection()?.removeAllRanges(); (relais.open as ReturnType<typeof vi.fn>).mockClear() })

const turnItems = (from: number, to: number): Item[] => Array.from({ length: to - from }, (_, i) => [
  { kind: 'user', id: `u${from + i}`, text: `Request ${from + i} end`, delivery: 'sent' }, { kind: 'text', id: `x${from + i}`, text: `Answer ${from + i} end`, phase: 'final' }
] as Item[]).flat()
async function open(items: Item[], patch: Record<string, unknown> = {}) {
  const id = ids[next++]
  snapshots.set(id, { id, items, hiddenBefore: 0, history: { limit: 6000, hasMore: false }, status: 'idle', draft: null, thinking: false, pending: [], limit: null, revision: 1, ...patch })
  await act(async () => store.select(id))
  await dom.render(<Conversation key={id} sessionId={id} />)
  return id
}
const change = (sessionId: string, event: SessionEvent) => act(async () => { for (const listener of listeners) listener({ type: 'session', sessionId, revision: ++revision, event }) })
const add = (sessionId: string, items: Item[]) => change(sessionId, { type: 'items', patches: items as ItemPatch[] })
const thread = () => dom.host.querySelector<HTMLElement>('.messages')!
const turns = () => [...thread().querySelectorAll<HTMLElement>('[data-turn-id]')].map(node => node.dataset.turnId)
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `u${from + i}`)
const scrollTo = (top: number) => act(async () => { thread().scrollTop = top; thread().dispatchEvent(new Event('scroll', { bubbles: true })); await nextFrame() })
/** The first turn in view, and how far it is from the top. */
const reading = () => { const top = thread().scrollTop, all = [...thread().querySelectorAll<HTMLElement>('[data-turn-id]:not([hidden])')]; return [all[Math.floor(top / TURN)]?.dataset.turnId, top % TURN] }
const all = range(0, 130)

it('draws the last 60 turns, then 60 more near the top without moving what is being read', async () => {
  await open(turnItems(0, 130))
  expect(turns()).toEqual(range(70, 130))
  expect(thread().scrollTop).toBe(60 * TURN)
  await scrollTo(1050)
  expect(turns()).toHaveLength(60)
  await scrollTo(150)
  expect(turns()).toEqual(range(10, 130)); expect(reading()).toEqual(['u71', 50])
  await scrollTo(120); await scrollTo(130); await scrollTo(110)
  expect(turns()).toEqual(all); expect(reading()).toEqual(['u1', 10])
  expect(relais.open).toHaveBeenCalledTimes(1)
})

it('reads older history only once every turn already here is drawn, and draws all it brings', async () => {
  const id = await open(turnItems(100, 170), { hiddenBefore: 200, history: { limit: 140, hasMore: true } })
  expect(turns()).toEqual(range(110, 170))
  expect(dom.host.querySelector('.history-toolbar')?.textContent).toBe('Load earlier messages220 older items')
  await scrollTo(100)
  expect(turns()).toEqual(range(100, 170)); expect(relais.open).toHaveBeenCalledTimes(1)
  expect(dom.host.querySelector('.history-toolbar')?.textContent).toBe('Load earlier messages200 older items')
  snapshots.set(id, { ...snapshots.get(id), items: turnItems(0, 170), hiddenBefore: 0, history: { limit: 740, hasMore: false }, revision: ++revision })
  await scrollTo(900); await scrollTo(100)
  expect(relais.open).toHaveBeenCalledTimes(2)
  expect(turns()).toEqual(range(0, 170)); expect(reading()).toEqual(['u101', 0])
  expect(dom.host.querySelector('.history-toolbar')).toBeNull()
})

it('draws a short thread whole, an empty one too, and never removes a turn when new ones arrive', async () => {
  const empty = await open([])
  expect(turns()).toEqual([]); expect(dom.host.querySelector('.history-toolbar')).toBeNull()
  await add(empty, turnItems(0, 70)); await add(empty, turnItems(70, 80))
  expect(turns()).toEqual(range(0, 80))
  const short = await open(turnItems(0, 60))
  expect(turns()).toEqual(range(0, 60)); expect(dom.host.querySelector('.history-toolbar')).toBeNull()
  await add(short, turnItems(60, 90))
  expect(turns()).toEqual(range(0, 90))
  const long = await open(turnItems(0, 130))
  await add(long, turnItems(130, 160))
  expect(turns()).toEqual(range(70, 160)); expect(thread().scrollTop).toBe(thread().scrollHeight)
})

it('finds a word in every turn, and keeps the reader in place when the find bar opens', async () => {
  await open(turnItems(0, 130))
  await scrollTo(3050)
  const at = reading()
  await act(async () => { window.dispatchEvent(new Event('apex:conversation-find', { cancelable: true })) })
  expect(turns()).toEqual(all); expect(reading()).toEqual(at)
  await setField(dom.host.querySelector<HTMLInputElement>('#conversation-find-input')!, 'Answer')
  expect(dom.host.querySelector('.conv-find-count')?.textContent).toBe('1 / 130')
  await setField(dom.host.querySelector<HTMLInputElement>('#conversation-find-input')!, 'Request 3 end')
  expect(dom.host.querySelector('.conv-find-count')?.textContent).toBe('1 / 1')
  expect(dom.host.querySelector('.search-message-highlight')?.getAttribute('data-message-id')).toBe('u3')
})

it('jumps to a message older than the turns drawn', async () => {
  const id = await open(turnItems(0, 130)), into = vi.mocked(HTMLElement.prototype.scrollIntoView)
  await act(async () => { await store.openSearchResult({ sessionId: id, itemId: 'x5', anchor: 'Answer 5 end' } as never); await nextFrame(); await nextFrame() })
  expect(store.getState().searchJump).toMatchObject({ resolvedId: 'x5' })
  expect((into.mock.contexts.at(-1) as HTMLElement).dataset.messageId).toBe('x5')
  expect(document.activeElement?.getAttribute('data-message-id')).toBe('x5')
  await act(async () => store.dismissSearchJump())
})

it.each([
  ['select all', () => document.body.dispatchEvent(new Event('selectstart', { bubbles: true }))],
  ['Home', () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))],
  ['Command and up', () => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', metaKey: true, bubbles: true }))]
])('reaches every message with %s', async (_name, gesture) => {
  await open(turnItems(0, 130))
  await scrollTo(3050)
  const at = reading()
  await act(async () => { gesture() })
  expect(turns()).toEqual(all); expect(reading()).toEqual(at)
})

it('comes back to the message the reader left, however old, with turns above it', async () => {
  const id = await open(turnItems(0, 300))
  for (let page = 0; page < 3; page++) { await scrollTo(2000); await scrollTo(100) }
  await scrollTo(3025)
  const at = reading()
  expect(at).toEqual([expect.stringMatching(/^u\d+$/), 25])
  await dom.render(null)
  await dom.render(<Conversation key={id} sessionId={id} />)
  expect(reading()).toEqual(at); expect(turns().length).toBeLessThanOrEqual(300)
  await scrollTo(0)
  expect(reading()[0]).not.toBe(turns()[0])
})

it('comes back to the turn whose open work box held what the reader was on', async () => {
  const tool = (i: number) => ({ kind: 'tool', id: `t${i}`, name: 'Bash', input: {}, done: true }) as Item
  const id = await open(Array.from({ length: 200 }, (_, i) => { const [ask, answer] = turnItems(i, i + 1); return [ask, tool(i), answer] }).flat())
  await act(async () => dom.host.querySelector<HTMLButtonElement>('[data-turn-id="u145"] .process-head')!.click())
  await scrollTo(530)
  expect(reading()).toEqual(['u145', 30])
  // Everything of the turn shares its place here: the box is what the reader sees first.
  dom.host.querySelector('[data-message-id="u145"]')!.removeAttribute('data-message-id')
  await dom.render(null)
  await dom.render(<Conversation key={id} sessionId={id} />)
  expect(dom.host.querySelector('[data-message-id="t145"]')).toBeNull()
  expect(reading()).toEqual(['u145', 30])
})

it('keeps the reader in place when a new read gives the turns other ids', async () => {
  const renamed = (items: Item[], from: number) => items.map((item, i) => i < from * 2 ? item : { ...item, id: `v${item.id}` })
  const id = await open(turnItems(0, 200))
  await scrollTo(3000)
  expect(reading()).toEqual(['u170', 0])
  const reread = async (items: Item[]) => { snapshots.set(id, { ...snapshots.get(id), items, revision: ++revision }); await act(async () => { await store.refreshConversation(id) }) }
  await reread(renamed(turnItems(0, 200), 0))
  expect(turns()).toHaveLength(60); expect(reading()).toEqual(['vu170', 0])
  // Only the oldest turn drawn changes its id.
  await reread(renamed(turnItems(0, 200), 0).map((item, i) => i < 282 ? { ...item, id: `w${item.id}` } : item))
  expect(turns()).toHaveLength(60); expect(reading()).toEqual(['vu170', 0])
})

it('leaves the turns drawn alone when the gesture is meant for something else', async () => {
  await open(turnItems(0, 130))
  const key = (target: EventTarget, init: KeyboardEventInit) => act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) })
  const elsewhere = document.body.appendChild(document.createElement('button'))
  await key(elsewhere, { key: 'Home' })
  elsewhere.addEventListener('keydown', event => event.preventDefault())
  await key(elsewhere, { key: 'ArrowUp', metaKey: true })
  elsewhere.remove()
  const layer = document.body.appendChild(document.createElement('div'))
  layer.className = 'modal-backdrop'
  await key(document.body, { key: 'Home' })
  await act(async () => { document.body.dispatchEvent(new Event('selectstart', { bubbles: true })) })
  layer.remove()
  expect(turns()).toHaveLength(60)
  await key(thread().querySelector('[data-message-id]')!, { key: 'Home' })
  expect(turns()).toEqual(all)
})

it('opens a run of messages whole, even when it began before the turns drawn', async () => {
  const mail = (i: number): Item => ({ kind: 'user', id: `m${i}`, text: `[Message from Apex conversation: Worker ${i}]\nSource: apex://conversation/w1\n\nReport ${i}`, delivery: 'sent' }) as Item
  await open([...turnItems(0, 10), ...Array.from({ length: 71 }, (_, i) => mail(i)), ...turnItems(81, 130)])
  expect(turns()[0]).toBe('m60')
  const line = () => dom.host.querySelector<HTMLButtonElement>('.traffic-run .traffic-toggle')!
  await act(async () => line().click())
  expect(line().getAttribute('aria-expanded')).toBe('true')
  expect(turns()[0]).toBe('m0')
  expect(dom.host.querySelectorAll('[data-message-id].in-run:not([hidden])')).toHaveLength(71)
})

it('keeps the line of a run of messages that began before the turns drawn, and fills the window when they fold into it', async () => {
  const mail = (i: number): Item => ({ kind: 'user', id: `m${i}`, text: `[Message from Apex conversation: Worker ${i}]\nSource: apex://conversation/w1\n\nReport ${i}`, delivery: 'sent' }) as Item
  await open([...turnItems(0, 80), ...Array.from({ length: 130 }, (_, i) => mail(i)), ...turnItems(80, 110)])
  const lines = [...dom.host.querySelectorAll('.traffic-run')]
  expect(lines.map(line => line.textContent)).toEqual(['130 messages from other conversations'])
  expect(lines[0].closest('[hidden]')).toBeNull()
  // Nothing but folded messages: the turns before them are drawn, as there would be nothing to scroll.
  await open([...turnItems(0, 80), ...Array.from({ length: 130 }, (_, i) => mail(i))])
  expect(dom.host.querySelector('.traffic-run')?.textContent).toBe('130 messages from other conversations')
  expect(thread().scrollHeight).toBeGreaterThan(VIEWPORT); expect(thread().scrollTop).toBe(thread().scrollHeight)
})

it('writes the reply without redrawing the thread, follows its end, and leaves a selection alone', async () => {
  const id = await open([...turnItems(0, 80), { kind: 'user', id: 'u80', text: 'Last request', delivery: 'sent' } as Item, { kind: 'tool', id: 't', name: 'Bash', input: {}, done: true } as Item], { status: 'running' })
  const traffic = vi.spyOn(await import('../../src/renderer/src/components/Traffic'), 'useTraffic')
  await act(async () => [...dom.host.querySelectorAll<HTMLButtonElement>('.process-head')].at(-1)!.click())
  await act(async () => { thread().scrollTop = thread().scrollHeight; thread().dispatchEvent(new Event('scroll', { bubbles: true })) })
  traffic.mockClear()
  const live = () => dom.host.querySelector('.msg.streaming')?.textContent
  let height = 9000
  vi.spyOn(thread(), 'scrollHeight', 'get').mockImplementation(() => height)
  for (let i = 1; i <= 10; i++) { height = 9000 + i; await change(id, { type: 'draft', text: `piece ${i}`, thinking: false }); expect(live()).toBe(`piece ${i}`); expect(thread().scrollTop).toBe(height) }
  expect(traffic).not.toHaveBeenCalled()
  window.getSelection()!.selectAllChildren(dom.host.querySelector('[data-message-id="x79"]')!)
  height = 9500
  await change(id, { type: 'draft', text: 'piece 11', thinking: false })
  expect(live()).toBe('piece 11'); expect(thread().scrollTop).toBe(9010); expect(window.getSelection()!.toString()).toContain('Answer 79 end')
  window.getSelection()!.removeAllRanges()
  // The box the reader opened stays open when its turn ends.
  const box = [...dom.host.querySelectorAll('.process')].at(-1)!
  await add(id, [{ kind: 'text', id: 'x80', text: 'Done', phase: 'final' } as Item])
  await change(id, { type: 'turn-done', isError: false }); await change(id, { type: 'status', status: 'idle' })
  expect(live()).toBeUndefined()
  expect([...dom.host.querySelectorAll('.process')].at(-1)).toBe(box); expect(box.classList.contains('open')).toBe(true)
})

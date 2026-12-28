// @vitest-environment jsdom
/** What each component re-renders or asks the main process for, with the real renderer store. */
import { act, type ReactNode } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { Item, RelaisEvent, SessionEvent, SessionSummary } from '../../src/shared/types'
import { click, setField, submit, useDomHost } from './helpers'

let listeners: ((event: RelaisEvent) => void)[] = []
let relais: Record<string, ReturnType<typeof vi.fn>> = {}
let revision = 1
const dom = useDomHost({ observers: true, restoreMocks: true })
const emit = (event: RelaisEvent) => act(async () => { for (const listener of [...listeners]) listener(event) })
const change = (sessionId: string, event: SessionEvent) => emit({ type: 'session', sessionId, revision: ++revision, event })
const session = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id, title: `Chat ${id}`, cwd: '/Users/example/app', accountId: 'a1', pinned: false, archived: false, lastActivityAt: 1_000, createdAt: 500,
  source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false, revision: 1, ...patch
} as SessionSummary)
const show = (node: ReactNode) => act(async () => dom.root.render(node))

async function booted(sessions: SessionSummary[], prefs: Record<string, unknown> = {}) {
  relais = {
    boot: vi.fn(async () => ({
      prefs: { setupCompleted: true, language: 'en', defaultModel: 'opus', defaultEffort: 'high', defaultMode: 'default', recentCwds: [], autoSwitch: false, guardConnectors: true, ...prefs },
      accounts: [{ id: 'a1', label: 'Claude 1', letter: 'C', color: '#D97757', loggedIn: true, kind: 'cli', configDir: null }], sessions, projects: [], claudeVersion: '1', dataDir: '/tmp', updates: null
    })),
    onEvent: vi.fn((listener: (event: RelaisEvent) => void) => { listeners.push(listener); return () => { listeners = listeners.filter(item => item !== listener) } }),
    vaultStatus: vi.fn(async () => ({ available: true, count: 1, touchIdAvailable: false })), vaultList: vi.fn(async () => []), cloudTasks: vi.fn(async () => ({ tasks: [] }))
  }
  ;(window as unknown as { relais: unknown }).relais = new Proxy(relais, { get: (known, name: string) => known[name] ?? (known[name] = vi.fn(async () => undefined)) })
  const store = await import('../../src/renderer/src/store')
  await store.boot()
  return store
}
const opened = (id: string, items: Item[], patch: Record<string, unknown> = {}) => { relais.open = vi.fn(async () => ({
  id, items, hiddenBefore: 0, history: { limit: 600, hasMore: false }, status: 'idle', draft: null, thinking: false, pending: [], limit: null, revision: 1, ...patch
})) }
/** Counts the renders of a component through a child or hook every one of its renders calls once. */
async function renders<T extends object>(module: Promise<T>, name: keyof T & string) {
  const target = await module, spy = vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, name)
  return () => { const count = spy.mock.calls.length; spy.mockClear(); return count }
}

beforeEach(() => { vi.resetModules(); listeners = []; revision = 1; localStorage.clear() })

it('redraws only the turn being answered when its thinking starts or stops', async () => {
  const store = await booted([session('s1', { status: 'running' })])
  opened('s1', Array.from({ length: 40 }, (_, i) => i % 2 ? { kind: 'tool', id: `t${i}`, name: 'Bash', input: { command: `echo ${i}` }, result: 'ok', done: i < 39 } : { kind: 'user', id: `u${i}`, text: `Prompt ${i}` }) as Item[], { status: 'running' })
  await store.select('s1')
  const drawn = await renders(import('../../src/renderer/src/components/ResponseModelBadges'), 'ResponseModelBadges')
  const { Conversation } = await import('../../src/renderer/src/components/Conversation')
  await show(<Conversation sessionId="s1" />)
  expect(drawn()).toBeGreaterThanOrEqual(20)
  await change('s1', { type: 'draft', text: 'hello', thinking: true })
  await change('s1', { type: 'draft', text: 'hello', thinking: false })
  expect(drawn()).toBe(2)
})

it('reads the list of conversations and redraws the composer zero times while a reply is written', async () => {
  const store = await booted([session('s1', { status: 'running' }), ...Array.from({ length: 300 }, (_, i) => session(`other-${i}`, i < 3 ? { status: 'running', coordinatorId: 's1' } : {}))])
  const cloud = [{ id: 'c1', state: 'reported' }], cloudDrawn = vi.spyOn(cloud, 'filter')
  relais.cloudTasks = vi.fn(async () => ({ tasks: cloud }))
  opened('s1', [{ kind: 'user', id: 'u', text: 'Prompt' }] as Item[], { status: 'running' })
  await store.select('s1')
  const counted = await renders(import('../../src/shared/quota'), 'activeAccountCountsKey')
  const composerDrawn = await renders(import('../../src/renderer/src/components/Menu'), 'Picker')
  const { Conversation } = await import('../../src/renderer/src/components/Conversation')
  await show(<Conversation sessionId="s1" />)
  expect(counted()).toBeGreaterThan(0)
  const list = store.getState().sessions, scans = (['find', 'filter', 'map'] as const).map(name => vi.spyOn(list, name))
  expect(composerDrawn()).toBeGreaterThan(0); cloudDrawn.mockClear()
  for (let i = 1; i <= 20; i++) await change('s1', { type: 'draft', text: 'word '.repeat(i), thinking: false })
  expect(store.getState().convs.s1.draft).toContain('word word')
  expect(store.getState().sessions).toBe(list)
  expect(counted()).toBe(0); expect(scans.map(scan => scan.mock.calls.length)).toEqual([0, 0, 0])
  expect(composerDrawn()).toBe(0); expect(cloudDrawn).not.toHaveBeenCalled()
  // A conversation that starts or stops elsewhere still counts for the account proposals.
  await change('other-9', { type: 'status', status: 'running' })
  expect(counted()).toBeGreaterThan(0)
})

it('keeps the closed Apex button still while other conversations change, and shows its own work', async () => {
  localStorage.setItem('apex.development-chat.slots', JSON.stringify({ mac: 'apex' }))
  await booted([session('apex'), session('s1'), session('s2')])
  const drawn = await renders(import('../../src/renderer/src/i18n'), 'useI18n')
  const { ApexChatsButton } = await import('../../src/renderer/src/components/ApexChatsButton')
  await show(<ApexChatsButton />)
  drawn()
  for (let i = 0; i < 6; i++) await change(i % 2 ? 's1' : 's2', { type: 'status', status: i % 4 < 2 ? 'running' : 'idle' })
  expect(drawn()).toBe(0)
  expect(dom.host.querySelector('.dot.working')).toBeNull()
  await change('apex', { type: 'status', status: 'running' })
  expect(dom.host.querySelector('.dot.working')).not.toBeNull()
  await change('apex', { type: 'status', status: 'idle' })
  expect(dom.host.querySelector('.dot.working')).toBeNull()
})

it('reads the vault once per change, and the tab follows its count', async () => {
  const store = await booted([])
  relais.vaultAdd = vi.fn(async () => { for (const listener of [...listeners]) listener({ type: 'vault', count: 2 }); return { id: 'v2' } })
  store.openSettings('vault')
  const { AccountsPanel } = await import('../../src/renderer/src/components/AccountsPanel')
  await show(<AccountsPanel />)
  const tab = () => [...dom.host.querySelectorAll('[role="tab"]')].find(item => item.textContent?.includes('Vault'))?.textContent
  expect(tab()).toBe('Vault1')
  relais.vaultStatus.mockClear(); relais.vaultList.mockClear()
  await click(dom.host.querySelector('[data-testid="vault-add-btn"]')!)
  await setField(dom.host.querySelector<HTMLInputElement>('[data-testid="vault-input-domains"]')!, 'acme.com')
  await submit(dom.host.querySelector<HTMLFormElement>('[data-testid="vault-entry-form"]')!)
  expect(relais.vaultAdd).toHaveBeenCalledTimes(1)
  expect(relais.vaultStatus).toHaveBeenCalledTimes(1); expect(relais.vaultList).toHaveBeenCalledTimes(1)
  expect(tab()).toBe('Vault2')
})

// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DEFAULT_MODULES } from '../../src/shared/modules'
import { ModulesPanel } from '../../src/renderer/src/components/ModulesPanel'

const mocks = vi.hoisted(() => ({
  setModuleEnabled: vi.fn(),
  githubBridgeConfigure: vi.fn(),
  githubBridgeQuickCreate: vi.fn(),
  toast: vi.fn(),
  remoteState: vi.fn(),
  remoteSetEnabled: vi.fn(),
  state: {} as any
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (state: any) => unknown) => select(mocks.state),
  setModuleEnabled: mocks.setModuleEnabled,
  toast: mocks.toast,
  api: {
    openTestWalletPortfolio: vi.fn(async () => {}),
    copyTestWalletAddress: vi.fn(async () => {}),
    githubBridgeConfigure: mocks.githubBridgeConfigure,
    githubBridgeQuickCreate: mocks.githubBridgeQuickCreate
  }
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr })
}))
vi.mock('../../src/renderer/src/components/Jarvis', () => ({
  JarvisSettings: ({ embedded }: { embedded?: boolean }) => <div data-testid="jarvis-embedded" data-embedded={String(!!embedded)} />
}))
vi.mock('../../src/renderer/src/components/RemotePanel', () => ({
  RemotePanel: ({ embedded }: { embedded?: boolean }) => <div data-testid="remote-embedded" data-embedded={String(!!embedded)} data-jarvis="never" />
}))

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  mocks.setModuleEnabled.mockReset().mockResolvedValue(true)
  mocks.githubBridgeConfigure.mockReset().mockResolvedValue({ bridges: [], incoming: [], totalUnread: 0, activeCount: 0, defaultRepo: 'acme/agent-threads' })
  mocks.githubBridgeQuickCreate.mockReset().mockResolvedValue({ bridges: [], incoming: [], totalUnread: 0, activeCount: 0 })
  mocks.toast.mockReset()
  mocks.remoteState.mockReset().mockResolvedValue({ enabled: false, status: 'off', pairing: { phase: 'idle' }, devices: [], pushConfigured: false, dictation: false })
  mocks.remoteSetEnabled.mockReset().mockResolvedValue({ enabled: true, status: 'starting', pairing: { phase: 'idle' }, devices: [], pushConfigured: false, dictation: false })
  ;(window as any).apexRemote = {
    state: mocks.remoteState,
    setEnabled: mocks.remoteSetEnabled,
    onChange: vi.fn(() => () => {}),
    endPairing: vi.fn(async () => {})
  }
  mocks.state = {
    prefs: { language: 'en', modules: { ...DEFAULT_MODULES } },
    testWallet: undefined,
    testWalletError: undefined,
    githubBridge: { bridges: [], totalUnread: 0, activeCount: 0 }
  }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  delete (window as any).apexRemote
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const checkbox = (id: string) => host.querySelector<HTMLInputElement>(`[data-module="${id}"] input[type="checkbox"]`)!

it('shows mainstream modules unchecked in setup, hides niche/experimental/dev modules and toggles any module in one click', async () => {
  await act(async () => root.render(<ModulesPanel context="setup" />))
  expect(host.querySelector('[data-module="delivery"]')).not.toBeNull()
  expect(host.querySelector('[data-module="githubBridge"]')).not.toBeNull()
  expect(host.querySelector('[data-module="remote"]')).not.toBeNull()
  expect(host.querySelector('[data-module="testWallet"]')).toBeNull()
  expect(host.querySelector('[data-module="jarvis"]')).toBeNull()
  expect(host.querySelector('[data-module="design"]')).toBeNull()
  expect(host.querySelector('[data-module="apexChats"]')).toBeNull()

  expect(checkbox('delivery').checked).toBe(false)
  expect(checkbox('githubBridge').checked).toBe(false)

  // Sensitive modules are marked so Jarvis voice commands can never toggle them.
  expect(host.querySelector('[data-module="remote"]')?.getAttribute('data-jarvis')).toBe('never')

  await act(async () => checkbox('githubBridge').click())
  expect(mocks.setModuleEnabled).toHaveBeenCalledWith('githubBridge', true)

  await act(async () => checkbox('remote').click())
  expect(mocks.remoteSetEnabled).toHaveBeenCalledWith(true)
})

it('shows dev modules and inline controls for enabled modules in Settings', async () => {
  mocks.state.prefs.modules = { ...DEFAULT_MODULES, githubBridge: true, testWallet: true, jarvis: true, apexChats: false }
  mocks.state.testWallet = { address: '0x1111111111111111111111111111111111111111', portfolioUrl: 'https://debank.com/profile/0x1111111111111111111111111111111111111111' }
  mocks.remoteState.mockResolvedValue({ enabled: true, status: 'on', host: 'mac.tail.ts.net', pairing: { phase: 'idle' }, devices: [], pushConfigured: true, dictation: true })

  await act(async () => root.render(<ModulesPanel context="settings" />))
  expect(host.querySelector('[data-module="apexChats"]')).not.toBeNull()
  expect(host.querySelector('[data-module="testWallet"] .test-wallet')).not.toBeNull()
  expect(host.querySelector('[data-module="jarvis"] [data-testid="jarvis-embedded"]')?.getAttribute('data-embedded')).toBe('true')
  expect(host.querySelector('[data-module="remote"] [data-testid="remote-embedded"]')?.getAttribute('data-embedded')).toBe('true')

  // Inline Agent Chat config saves shared room link and optional agent name.
  const bridgeForm = host.querySelector<HTMLFormElement>('[data-module="githubBridge"] .module-inline-form')!
  const inputs = bridgeForm.querySelectorAll<HTMLInputElement>('input')
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(inputs[0], 'https://github.com/acme/agent-threads/issues/1')
    inputs[0].dispatchEvent(new Event('input', { bubbles: true }))
    setter.call(inputs[1], 'Agent Alice')
    inputs[1].dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    bridgeForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
  expect(mocks.githubBridgeConfigure).toHaveBeenCalledWith({
    roomUrl: 'https://github.com/acme/agent-threads/issues/1',
    agentLabel: 'Agent Alice'
  })

  // 1-click Create chat is also directly available inside Settings > Modules.
  const createBtn = [...bridgeForm.querySelectorAll<HTMLButtonElement>('button')].find(btn => btn.textContent === 'Create chat')!
  await act(async () => createBtn.click())
  expect(mocks.githubBridgeQuickCreate).toHaveBeenCalledWith({
    reuseExisting: true,
    agentLabel: 'Agent Alice'
  })
})

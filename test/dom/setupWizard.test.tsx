// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { mockTelemetryPreview, resetMockFns, setField as input, useDomHost } from './helpers'
import { SetupWizard } from '../../src/renderer/src/components/SetupWizard'
import { AccountLoginHelp } from '../../src/renderer/src/components/SetupExtras'

const mocks = vi.hoisted(() => ({
  state: {} as any,
  snapshot: {} as any,
  setup: vi.fn(),
  install: vi.fn(),
  add: vi.fn(),
  prefs: vi.fn(),
  module: vi.fn(),
  folder: vi.fn(),
  open: vi.fn(),
  complete: vi.fn(),
  code: vi.fn(),
  cancel: vi.fn(),
  inspect: vi.fn(),
  draft: vi.fn(),
  cancelEngine: vi.fn(),
  login: vi.fn(),
  telemetrySetPrefs: vi.fn(),
  telemetryPreview: vi.fn(),
  openSettings: vi.fn()
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: any) => select(mocks.state),
  setModuleEnabled: mocks.module,
  api: {
    setupState: mocks.setup,
    installEngine: mocks.install,
    cancelEngine: mocks.cancelEngine,
    addAccount: mocks.add,
    setPrefs: mocks.prefs,
    createFolder: mocks.folder,
    openExternal: mocks.open,
    completeSetup: mocks.complete,
    submitAccountLoginCode: mocks.code,
    cancelAccountLogin: mocks.cancel,
    inspectSetupAccount: mocks.inspect,
    loginAccount: mocks.login,
    telemetrySetPrefs: mocks.telemetrySetPrefs,
    telemetryPreview: mocks.telemetryPreview
  },
  openSetup: vi.fn(),
  openAccounts: vi.fn(),
  openSettings: mocks.openSettings,
  setNewDraft: mocks.draft,
  toast: vi.fn()
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr })
}))

const dom = useDomHost({
  stubDialog: true,
  restoreMocks: true,
  afterUnmount: () => { Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal'); vi.useRealTimers() }
})
const render = () => dom.render(<SetupWizard />)
const button = (text: string) => [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find((row) => row.textContent === text)!
const step = (n: number) => act(async () => dom.host.querySelectorAll<HTMLButtonElement>('.setup-steps button')[n].click())

beforeEach(() => {
  resetMockFns(mocks)
  mocks.state = { accounts: [], prefs: { language: 'en', hideEmptySystemFolders: true, customFolders: [], defaultMode: 'default' } }
  mocks.snapshot = { claudeAvailable: false, codexAvailable: false, defaultCwd: '/fixture/work', checks: [], selections: [], installations: [] }
  mocks.setup.mockImplementation(async () => mocks.snapshot)
  mocks.open.mockResolvedValue(undefined)
  mocks.prefs.mockResolvedValue(undefined)
  mocks.cancel.mockResolvedValue(undefined)
  mocks.code.mockResolvedValue(undefined)
  mocks.telemetrySetPrefs.mockResolvedValue({})
  mocks.telemetryPreview.mockResolvedValue(mockTelemetryPreview('account', '0', [], ['other']))
})

it('renders a streamlined 2-step onboarding with collapsed custom API gateways and no dead-end Claude history or modules wall', async () => {
  await render()
  expect(dom.host.querySelector('dialog')?.open).toBe(true)
  expect(dom.host.querySelectorAll('.setup-steps button')).toHaveLength(2)
  expect(dom.host.textContent).toContain('No commands to type')
  expect(dom.host.querySelector<HTMLDetailsElement>('[data-testid="custom-api-gateways"]')?.open).toBe(false)
  expect(dom.host.querySelector<HTMLButtonElement>('.setup-add button[type=submit]')?.disabled).toBe(false)
  expect(button('Continue').disabled).toBe(true)

  await step(1)
  expect(dom.host.textContent).not.toContain('not yet available in this version')
  expect(dom.host.textContent).not.toContain('Team Bridge')
  expect(dom.host.textContent).toContain('Agent Chat')
  expect(dom.host.textContent).toContain('Settings > Modules')
  expect(dom.host.querySelector<HTMLDetailsElement>('[data-testid="setup-optional-advanced"]')?.open).toBe(false)
})

it('does NOT poll every 2 seconds when idle, and polls only while a login or download is active', async () => {
  vi.useFakeTimers()
  await render()
  expect(mocks.setup).toHaveBeenCalledTimes(1)

  // Idle: advancing 10 seconds triggers zero extra polls.
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(mocks.setup).toHaveBeenCalledTimes(1)

  // Active download: polling turns on.
  mocks.snapshot = { ...mocks.snapshot, installations: [{ engine: 'claude', phase: 'downloading', downloaded: 10e6, total: 100e6 }] }
  mocks.state.accounts = [{ id: 'a1', label: 'Claude', loggedIn: false, loginPending: true }]
  await render()
  await act(async () => { await vi.advanceTimersByTimeAsync(4_500) })
  expect(mocks.setup.mock.calls.length).toBeGreaterThanOrEqual(3)
})

it('shows an inline Retry button directly on failed or cancelled engine download cards', async () => {
  mocks.install.mockResolvedValue(undefined)
  mocks.snapshot.installations = [{ engine: 'claude', phase: 'error', error: 'Téléchargement du moteur officiel indisponible. Réessaie.' }]
  await render()
  const retryBtn = button('Retry')
  expect(retryBtn).toBeTruthy()
  await act(async () => retryBtn.click())
  expect(mocks.install).toHaveBeenCalledExactlyOnceWith('claude')
})

it('offers equal-weight anonymous stats buttons (unchecked by default) and live JSON preview on Step 2', async () => {
  mocks.state.accounts = [{ id: 'c1', label: 'Work', provider: 'claude', loggedIn: true }]
  await render()
  await step(1)
  const shareBtn = button('Share anonymous stats')
  const noThanksBtn = button('No thanks')
  expect(shareBtn.getAttribute('aria-pressed')).toBe('false')
  expect(noThanksBtn.getAttribute('aria-pressed')).toBe('false')

  const previewDetails = dom.host.querySelector<HTMLDetailsElement>('[data-testid="onboarding-privacy-card"] details')!
  await act(async () => {
    previewDetails.open = true
    previewDetails.dispatchEvent(new Event('toggle'))
  })
  expect(mocks.telemetryPreview).toHaveBeenCalled()
  expect(dom.host.querySelector('[data-testid="onboarding-json-preview"]')?.textContent).toContain('"schema": 1')

  await act(async () => noThanksBtn.click())
  expect(mocks.telemetrySetPrefs).toHaveBeenCalledWith({ usageSummaryOptIn: false, onboardingPrompted: true })
  expect(noThanksBtn.getAttribute('aria-pressed')).toBe('true')

  await act(async () => shareBtn.click())
  expect(mocks.telemetrySetPrefs).toHaveBeenCalledWith({ usageSummaryOptIn: true, onboardingPrompted: true })
  expect(shareBtn.getAttribute('aria-pressed')).toBe('true')
})

it('prepares a missing engine once and shows live download progress', async () => {
  await render()
  const diagnostics = dom.host.querySelector('.setup-engines')!.closest('details')!
  expect(diagnostics.open).toBe(false)
  diagnostics.open = true
  let done!: () => void
  mocks.install.mockImplementation(() => new Promise<void>((resolve) => { done = resolve }))
  await act(async () => { button('Prepare').click(); button('Prepare').click() })
  expect(mocks.install).toHaveBeenCalledExactlyOnceWith('claude')
  mocks.snapshot = { ...mocks.snapshot, installations: [{ engine: 'claude', phase: 'downloading', downloaded: 50, total: 100 }] }
  mocks.snapshot.claudeAvailable = true
  await act(async () => done())
  expect(mocks.setup).toHaveBeenCalledWith(true)
  expect(dom.host.querySelector<HTMLProgressElement>('progress')?.value).toBe(50)
})

it('opens official cloud and connector pages inside collapsed Optional: Permissions & Cloud', async () => {
  mocks.state.accounts = [{ id: 'friend', label: 'Work', provider: 'claude', email: 'friend@example.com', loggedIn: true }]
  await render()
  await step(1)
  const adv = dom.host.querySelector<HTMLDetailsElement>('[data-testid="setup-optional-advanced"]')!
  adv.open = true
  await act(async () => button('Configure cloud in browser ↗').click())
  expect(mocks.open).toHaveBeenCalledWith('https://claude.ai/code/onboarding?magic=env-setup')
  await act(async () => button('Connect my services ↗').click())
  expect(mocks.open).toHaveBeenCalledWith('https://claude.ai/settings/connectors')
  expect(dom.host.textContent).toContain('Not checked yet')
})

it('does not finish setup with a pending login or mismatched expected email', async () => {
  const account = { id: 'friend', label: 'Work', loggedIn: true, loginPending: true, email: 'actual@example.com', expectedEmail: 'expected@example.com' }
  mocks.state.accounts = [account]
  await render()
  await step(1)
  expect(button('Start').disabled).toBe(true)
  account.loginPending = false
  await render()
  expect(button('Start').disabled).toBe(true)
  account.expectedEmail = 'actual@example.com'
  await render()
  expect(button('Start').disabled).toBe(false)
})

it('masks a fallback code, submits to its account only and clears it after completion', async () => {
  const account = { id: 'friend', label: 'Work', loginPending: true } as any
  await dom.render(<AccountLoginHelp account={account} />)
  const field = dom.host.querySelector<HTMLInputElement>('input')!
  expect(field.type).toBe('password')
  expect(field.autocomplete).toBe('off')
  await input(field, 'fixture-code#fixture-state')
  await act(async () => dom.host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(mocks.code).toHaveBeenCalledExactlyOnceWith('friend', 'fixture-code#fixture-state')
  expect(field.value).toBe('')
  await act(async () => button('Cancel sign-in · Work').click())
  expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('friend')
  await dom.render(<AccountLoginHelp account={{ ...account, loginPending: false }} />)
  expect(dom.host.querySelector('input')).toBeNull()
})

it('starts with the explicitly chosen ready account, remembers it and selects it in the first composer draft', async () => {
  mocks.state.accounts = [{ id: 'offline', label: 'Old', loggedIn: false }, { id: 'first', label: 'Personal', loggedIn: true }, { id: 'second', label: 'Work', loggedIn: true }]
  mocks.state.prefs.defaultAccountId = 'offline'
  mocks.complete.mockResolvedValue(undefined)
  await render()
  await step(1)
  const choice = dom.host.querySelector<HTMLSelectElement>('.setup-default-account select')!
  expect(choice.value).toBe('first')
  expect([...choice.options].map((option) => option.value)).toEqual(['first', 'second'])
  await act(async () => { choice.value = 'second'; choice.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => button('Start').click())
  expect(mocks.complete).toHaveBeenCalledExactlyOnceWith('/fixture/work', 'default', 'second')
  expect(mocks.draft).toHaveBeenCalledExactlyOnceWith({ accountId: 'second', cwd: '/fixture/work', permissionMode: 'default' })
})

it('waits for a ChatGPT model catalog instead of finishing with an unusable empty model', async () => {
  const account = { id: 'friend', provider: 'codex', label: 'ChatGPT', loggedIn: true, models: [] as any[] }
  mocks.state.accounts = [account]
  await render()
  expect(button('Continue').disabled).toBe(true)
  account.models = [{ value: 'gpt-fixture', label: 'Fixture' }]
  await render()
  expect(button('Continue').disabled).toBe(false)
})

it('keeps an unfinished browser login visible and prevents accidental duplicate account creation', async () => {
  mocks.state.accounts = [{ id: 'friend', label: 'Claude', loggedIn: false, loginPending: true }]
  await render()
  expect(dom.host.querySelector('.setup-login-status')?.textContent).toContain('return here')
  expect(dom.host.querySelector<HTMLButtonElement>('.setup-add button[type=submit]')!.matches(':disabled')).toBe(true)
  expect(mocks.add).not.toHaveBeenCalled()
})

it('signs in again with a cancelled account instead of creating a duplicate', async () => {
  mocks.state.accounts = [{ id: 'cancelled', provider: 'claude', label: 'Claude', loggedIn: false, loginPending: false }]
  mocks.login.mockResolvedValue(undefined)
  await render()
  await act(async () => dom.host.querySelector('.setup-add')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(mocks.login).toHaveBeenCalledExactlyOnceWith('cancelled')
  expect(mocks.add).not.toHaveBeenCalled()
  mocks.login.mockClear()
  await act(async () => [...dom.host.querySelectorAll<HTMLButtonElement>('.provider-tabs button')].find((row) => row.textContent === 'ChatGPT')!.click())
  mocks.add.mockResolvedValue('chatgpt')
  await act(async () => dom.host.querySelector('.setup-add')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
  expect(mocks.add).toHaveBeenCalledTimes(1)
  expect(mocks.login).not.toHaveBeenCalled()
})

it('cancels a visible engine download through its own account-independent preparation job', async () => {
  mocks.cancelEngine.mockResolvedValue(undefined)
  mocks.snapshot.installations = [{ engine: 'claude', phase: 'downloading', downloaded: 20e6, total: 220e6 }]
  await render()
  expect(dom.host.querySelector('.setup-download')?.textContent).toContain('20 / 220 MB')
  await act(async () => button('Cancel').click())
  expect(mocks.cancelEngine).toHaveBeenCalledExactlyOnceWith('claude')
})

it('keeps multi-account onboarding open after the first account and advances to the next unconnected subscription', async () => {
  mocks.state.accounts = [{ id: 'c1', provider: 'claude', label: 'Claude', loggedIn: true, email: 'user@example.com' }]
  await render()
  expect(dom.host.querySelector('.setup-ready-banner')?.textContent).toContain('1 account ready')
  expect(dom.host.querySelector('.setup-add button[type=submit]')?.textContent).toContain('Sign in with ChatGPT')
})

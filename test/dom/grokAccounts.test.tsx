// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, expect, it, vi } from 'vitest'
import { AccountsPanel } from '../../src/renderer/src/components/AccountsPanel'
import { Composer } from '../../src/renderer/src/components/Composer'
import { PermissionCard } from '../../src/renderer/src/components/PermissionCard'
import { spendingWeek } from '../../src/shared/apiSpending'
import { useDomHost } from './helpers'

const DEFAULT_PREFS = {
  defaultModel: 'claude-opus-5-6',
  defaultEffort: 'xhigh',
  defaultMode: 'default',
  autoSwitch: false,
  guardConnectors: true,
  recentCwds: [],
  language: 'en'
}

const mocks = vi.hoisted(() => ({
  state: {} as any,
  add: vi.fn(),
  setGrokKey: vi.fn(),
  login: vi.fn(),
  cancelLogin: vi.fn(),
  openExternal: vi.fn(),
  refresh: vi.fn(),
  respond: vi.fn(),
  toast: vi.fn(),
  draft: vi.fn(),
  update: vi.fn()
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (selector: any) => selector(mocks.state),
  getState: () => mocks.state,
  api: {
    addAccount: mocks.add,
    setGrokKey: mocks.setGrokKey,
    setAbliterationKey: vi.fn(),
    setExperientialKey: vi.fn(),
    loginAccount: mocks.login,
    cancelAccountLogin: mocks.cancelLogin,
    checkAccount: vi.fn(),
    refreshUsage: mocks.refresh,
    openExternal: mocks.openExternal,
    importFiles: vi.fn()
  },
  respond: mocks.respond,
  toast: mocks.toast,
  openAccounts: vi.fn(),
  openSetup: vi.fn(),
  setNewDraft: mocks.draft,
  interrupt: vi.fn(),
  pickFolder: vi.fn(),
  sendMessage: vi.fn(),
  updateSession: mocks.update,
  setConversationFastMode: vi.fn()
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }),
  translate: (value: string) => value
}))
vi.mock('../../src/renderer/src/components/RemotePanel', () => ({ RemotePanel: () => null }))
vi.mock('../../src/renderer/src/components/AccountList', () => ({
  AccountList: ({ accounts, children }: any) => <div>{accounts.map((a: any) => <div key={a.id}>{children(a)}</div>)}</div>
}))
vi.mock('../../src/renderer/src/components/Menu', () => ({
  Picker: ({ title, options, onChange, value, disabled }: any) => (
    <select aria-label={title} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {options.flatMap((o: any) => [o, ...(o.children ?? [])]).map((o: any) => (
        <option key={o.value} value={o.value} disabled={o.disabled}>{typeof o.label === 'string' ? o.label : o.value}</option>
      ))}
    </select>
  )
}))

const dom = useDomHost()

beforeEach(() => {
  mocks.add.mockReset().mockResolvedValue('new-id')
  mocks.setGrokKey.mockReset().mockResolvedValue(undefined)
  mocks.login.mockReset().mockResolvedValue(undefined)
  mocks.cancelLogin.mockReset().mockResolvedValue(undefined)
  mocks.openExternal.mockReset().mockResolvedValue(undefined)
  mocks.refresh.mockReset().mockResolvedValue(undefined)
  mocks.respond.mockReset().mockResolvedValue(undefined)
  mocks.toast.mockReset()
  mocks.draft.mockReset()
  mocks.update.mockReset()
  mocks.state = {
    accounts: [],
    prefs: DEFAULT_PREFS,
    sessions: [],
    statuses: {},
    backgrounds: {},
    stopping: {},
    newDraft: { accountId: null, cwd: '/fixture', model: 'grok-4.6', effort: 'high', permissionMode: 'default' },
    claudeVersion: 'fixture',
    dataDir: '/fixture',
    commonRulesPath: '/fixture/RULES.md'
  }
})

const button = (text: string) => [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === text)!
async function typeInto(field: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

it('shows xAI · Grok (subscription) and xAI · Grok API in Add account from cold empty state', async () => {
  await act(async () => dom.root.render(<AccountsPanel />))
  // With zero accounts, Add account is open by default
  const grokSubBtn = button('xAI · Grok')
  const grokApiBtn = button('xAI · Grok API')
  expect(grokSubBtn).toBeDefined()
  expect(grokApiBtn).toBeDefined()

  // Subscription OAuth tab
  await act(async () => grokSubBtn.click())
  expect(dom.host.querySelector('.add-account input[type="password"]')).toBeNull()
  const signInBtn = button('Sign in with Grok')
  await act(async () => signInBtn.click())
  expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ provider: 'grok' }))

  // API key tab
  mocks.add.mockClear()
  await act(async () => grokApiBtn.click())
  const keyInput = dom.host.querySelector<HTMLInputElement>('.add-account input[type="password"]')!
  expect(keyInput).not.toBeNull()
  expect(keyInput.placeholder).toBe('xai-…')
  await typeInto(keyInput, 'xai-test-key-1234567890')
  await act(async () => button('Connect API key').click())
  expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({ provider: 'grok-api', apiKey: 'xai-test-key-1234567890' }))
  expect(keyInput.value).toBe('')
})

it('shows the device verification code and sign-in link while Grok OAuth login is pending, and API billing for Grok API', async () => {
  mocks.state.accounts = [
    {
      id: 'grok-1',
      provider: 'grok',
      label: 'SuperGrok',
      letter: 'X',
      color: '#4E5D6C',
      kind: 'profile',
      configDir: '/fixture/grok-profiles/grok-1',
      loggedIn: false,
      loginPending: true,
      loginCode: 'BVEC-D9TW',
      loginUrl: 'https://accounts.x.ai/oauth2/device?user_code=BVEC-D9TW'
    },
    {
      id: 'gr-11111111-1111-4111-8111-111111111111',
      provider: 'grok-api',
      label: 'xAI API',
      letter: 'X',
      color: '#64748B',
      kind: 'profile',
      configDir: '/fixture/grok-profiles/gr-11111111-1111-4111-8111-111111111111',
      loggedIn: true,
      subscriptionType: 'API',
      apiSpending: { weekStart: spendingWeek(), amountUsd: 1.25, unpricedTokens: 0, partial: false, estimated: true },
      defaultModel: 'grok-4.6',
      models: [{ value: 'grok-4.6', label: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }]
    }
  ]

  await act(async () => dom.root.render(<AccountsPanel />))
  const grokCard = dom.host.querySelector<HTMLElement>('[data-provider="grok"]')!
  expect(grokCard.textContent).toContain('BVEC-D9TW')
  const openBtn = [...grokCard.querySelectorAll('button')].find(b => b.textContent?.includes('Open sign-in page'))!
  await act(async () => openBtn.click())
  expect(mocks.openExternal).toHaveBeenCalledWith('https://accounts.x.ai/oauth2/device?user_code=BVEC-D9TW')

  const apiCard = dom.host.querySelector<HTMLElement>('[data-provider="grok-api"]')!
  expect(apiCard.textContent).toContain('Verified API key')
  expect(apiCard.textContent).toContain('$1.25')
  expect(apiCard.textContent).not.toContain('5 h')
  await act(async () => apiCard.querySelector<HTMLButtonElement>('.account-options-toggle')!.click())
  expect(apiCard.querySelector('input[type="password"]')).not.toBeNull()
})

it('exposes Grok models, efforts, and supported permission modes in Composer without Fast mode, and renders Grok ACP PermissionCard', async () => {
  mocks.state.accounts = [{
    id: 'grok-1',
    provider: 'grok',
    label: 'SuperGrok',
    letter: 'X',
    color: '#4E5D6C',
    kind: 'profile',
    configDir: '/fixture/grok-profiles/grok-1',
    loggedIn: true,
    defaultModel: 'grok-4.6',
    models: [{ value: 'grok-4.6', label: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }]
  }]
  mocks.state.newDraft = { accountId: 'grok-1', cwd: '/fixture', model: 'grok-4.6', effort: 'high', permissionMode: 'auto' }

  await act(async () => dom.root.render(<Composer sessionId={null} />))
  const modelSelect = dom.host.querySelector<HTMLSelectElement>('[aria-label="Grok models"]')!
  expect(modelSelect).not.toBeNull()
  expect([...modelSelect.options].map(o => o.value)).toEqual(['grok-4.6'])
  const permSelect = dom.host.querySelector<HTMLSelectElement>('[aria-label="Permissions"]')!
  expect([...permSelect.options].map(o => o.value)).toEqual(['default', 'auto', 'bypassPermissions'])
  expect(dom.host.querySelector('.fast-mode-toggle')).toBeNull()

  await act(async () => dom.root.render(
    <PermissionCard
      sessionId="s1"
      req={{
        requestId: 'r1',
        provider: 'grok',
        toolName: 'Grok',
        description: 'Post Slack message',
        input: { details: { channel: '#ops' } },
        options: [{ id: 'once', label: 'Allow once', kind: 'allow_once' }, { id: 'deny', label: 'Deny', kind: 'reject_once' }]
      }}
    />
  ))
  expect(dom.host.textContent).toContain('Grok request')
  expect(dom.host.textContent).toContain('Post Slack message')
})

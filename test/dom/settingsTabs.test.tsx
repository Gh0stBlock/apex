// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mockTelemetryPreview, mockTelemetryState, resetMockFns, useDomHost } from './helpers'
import { AccountsPanel } from '../../src/renderer/src/components/AccountsPanel'
import { AccountToolsView } from '../../src/renderer/src/components/AccountToolsView'
import { AgentChatPickers } from '../../src/renderer/src/components/AgentChatPickers'

const mocks = vi.hoisted(() => ({
  state: {} as any,
  prefs: vi.fn(),
  openExternal: vi.fn(),
  reveal: vi.fn(),
  setupState: vi.fn(),
  telemetryState: vi.fn(),
  telemetrySetPrefs: vi.fn(),
  telemetryPreview: vi.fn(),
  publicUpdateStatus: vi.fn(),
  checkPublicUpdates: vi.fn()
}))

vi.mock('../../src/renderer/src/store', () => ({
  getState: () => mocks.state,
  useApp: (selector: any) => selector(mocks.state),
  api: {
    refreshUsage: vi.fn(async () => undefined),
    openExternal: mocks.openExternal,
    setPrefs: mocks.prefs,
    reveal: mocks.reveal,
    setupState: mocks.setupState,
    telemetryState: mocks.telemetryState,
    telemetrySetPrefs: mocks.telemetrySetPrefs,
    telemetryPreview: mocks.telemetryPreview,
    publicUpdateStatus: mocks.publicUpdateStatus,
    checkPublicUpdates: mocks.checkPublicUpdates
  },
  toast: vi.fn(),
  openAccounts: vi.fn(),
  openSettings: vi.fn(),
  openSetup: vi.fn(),
  setModuleEnabled: vi.fn(async () => true)
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }),
  translate: (v: string) => v
}))
vi.mock('../../src/renderer/src/components/RemotePanel', () => ({ RemotePanel: () => null }))
vi.mock('../../src/renderer/src/components/Jarvis', () => ({ JarvisSettings: () => <div id="jarvis-settings" /> }))
vi.mock('../../src/renderer/src/components/Menu', () => ({
  Picker: ({ title, value, options, onChange }: any) => (
    <select aria-label={title} value={value} onChange={(e) => onChange(e.target.value)}>
      {options.flatMap((o: any) => [o, ...(o.children ?? [])]).map((o: any) => (
        <option key={o.value} value={o.value}>{typeof o.label === 'string' ? o.label : o.value}</option>
      ))}
    </select>
  )
}))

const dom = useDomHost()

beforeEach(() => {
  resetMockFns(mocks)
  mocks.prefs.mockResolvedValue({})
  mocks.setupState.mockResolvedValue({ claudeAvailable: true, codexAvailable: true, defaultCwd: '/work', checks: [], selections: [], accountTools: {} })
  mocks.telemetryState.mockResolvedValue(mockTelemetryState())
  mocks.telemetrySetPrefs.mockImplementation(async (patch: any) => mockTelemetryState({ prefs: patch }))
  mocks.telemetryPreview.mockResolvedValue(mockTelemetryPreview())
  mocks.publicUpdateStatus.mockResolvedValue({ repo: 'Gh0stBlock/apex', currentVersion: '0.5.133', available: false, checking: false })
  mocks.checkPublicUpdates.mockResolvedValue({ repo: 'Gh0stBlock/apex', currentVersion: '0.5.133', latestVersion: '0.6.0', releaseUrl: 'https://github.com/Gh0stBlock/apex/releases/tag/v0.6.0', available: true, checking: false, checkedAt: Date.now() })
  mocks.state = {
    accounts: [
      { id: 'c1', label: 'Claude Work', letter: 'C', color: '#D97757', provider: 'claude', kind: 'cli', configDir: null, loggedIn: true, email: 'a@example.com' },
      { id: 'g1', label: 'Google 1', letter: 'G', color: '#5D8AA8', provider: 'antigravity', kind: 'profile', configDir: '/g1', loggedIn: true, models: [{ value: 'gemini-pro', label: 'Gemini' }] },
      { id: 'g2', label: 'Google 2', letter: 'H', color: '#4B9485', provider: 'antigravity', kind: 'profile', configDir: '/g2', loggedIn: true, models: [{ value: 'gemini-pro', label: 'Gemini' }] }
    ],
    prefs: { defaultAccountId: 'c1', defaultMode: 'default', defaultEffort: 'high', defaultModel: 'default', autoSwitch: false, guardConnectors: true, language: 'en', modules: {} },
    claudeVersion: '2.1.0',
    dataDir: '/Users/dev/Library/Application Support/Apex',
    commonRulesPath: '/Users/dev/RULES.md',
    settingsTab: 'accounts'
  }
})

const tab = (id: string) => dom.host.querySelector<HTMLButtonElement>(`[data-settings-tab="${id}"]`)!

describe('Tabbed 6-tab Settings dialog', () => {
  it('navigates all 6 tabs, removes repeated Google permission pickers, and exposes Vault + unified General + Safety & Privacy + About', async () => {
    await dom.render(<AccountsPanel />)
    expect(dom.host.querySelectorAll('[role="tab"]')).toHaveLength(6)

    await act(async () => tab('vault').click())
    expect(dom.host.querySelector('[data-testid="password-vault-panel"]')).not.toBeNull()
    await act(async () => tab('accounts').click())

    // Accounts tab: Google cards no longer repeat the antigravityDefaultMode select!
    expect(dom.host.querySelectorAll('[data-provider="antigravity"] select')).toHaveLength(0)

    // General tab: unified permissions + public updates check button.
    await act(async () => tab('general').click())
    expect(dom.host.querySelector('.settings-language')).not.toBeNull()
    const claudePerm = dom.host.querySelector<HTMLSelectElement>('[data-testid="default-mode-select"]')!
    const googlePerm = dom.host.querySelector<HTMLSelectElement>('[data-testid="antigravity-mode-select"]')!
    await act(async () => { claudePerm.value = 'acceptEdits'; claudePerm.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(mocks.prefs).toHaveBeenCalledWith({ defaultMode: 'acceptEdits' })
    await act(async () => { googlePerm.value = 'bypassPermissions'; googlePerm.dispatchEvent(new Event('change', { bubbles: true })) })
    expect(mocks.prefs).toHaveBeenCalledWith({ antigravityDefaultMode: 'bypassPermissions' })

    // Staying available: on while nothing was ever chosen, one click turns it off.
    const available = [...dom.host.querySelectorAll('label')].find((label) => label.textContent?.includes('Keep the conversation available'))!.querySelector('input')!
    expect(available.checked).toBe(true)
    await act(async () => available.click())
    expect(mocks.prefs).toHaveBeenCalledWith({ stayAvailable: false })

    const checkNowBtn = [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Check now')!
    await act(async () => checkNowBtn.click())
    expect(mocks.checkPublicUpdates).toHaveBeenCalledTimes(1)
    expect(dom.host.textContent).toContain('v0.6.0')

    // Safety & Privacy tab: fixed "global instructions" copy + PrivacySettings switches + live JSON preview.
    await act(async () => tab('safety').click())
    expect(dom.host.textContent).toContain('global instructions')
    expect(dom.host.textContent).not.toContain('household instructions')
    expect(dom.host.querySelector('[data-testid="privacy-settings"]')).not.toBeNull()
    const usageSwitch = dom.host.querySelector<HTMLInputElement>('[data-testid="toggle-usage-summary"]')!
    expect(usageSwitch.checked).toBe(false)
    await act(async () => usageSwitch.click())
    expect(mocks.telemetrySetPrefs).toHaveBeenCalledWith({ usageSummaryOptIn: true })

    const previewDetails = dom.host.querySelector<HTMLDetailsElement>('[data-testid="privacy-json-preview"]')!
    await act(async () => {
      previewDetails.open = true
      previewDetails.dispatchEvent(new Event('toggle'))
    })
    expect(mocks.telemetryPreview).toHaveBeenCalled()
    expect(dom.host.querySelector('[data-testid="privacy-tier1-preview"]')?.textContent).toContain('"schema": 1')

    // Modules tab & About tab.
    await act(async () => tab('modules').click())
    expect(dom.host.querySelector('#optional-modules')).not.toBeNull()

    await act(async () => tab('about').click())
    expect(dom.host.querySelector('[data-testid="about-settings"]')?.textContent).toContain('FSL-1.1-ALv2')
    expect(dom.host.querySelector('[data-testid="about-settings"]')?.textContent).toContain('2.1.0')
  })

  it('respects prefs.defaultAccountId in AgentChatPickers instead of silently forcing antigravity', async () => {
    const onChange = vi.fn()
    // Put Google first in the array, but set defaultAccountId to Claude ('c1').
    mocks.state.accounts = [mocks.state.accounts[1], mocks.state.accounts[0]]
    mocks.state.prefs.defaultAccountId = 'c1'
    await dom.render(<AgentChatPickers onChange={onChange} />)
    const accountSelect = dom.host.querySelector<HTMLSelectElement>('select[aria-label="Account"]')!
    expect(accountSelect.value).toBe('auto:claude')
  })

  it.each([['abliteration', 'Abliteration models'], ['experiential', 'Experiential models']])('names the models of an %s account as theirs in Agent Chat, as in the composer', async (provider, title) => {
    mocks.state.accounts = [{ ...mocks.state.accounts[0], id: 'api', label: 'API', provider, models: [{ value: 'm1', label: 'Model 1' }] }]
    const onChange = vi.fn()
    await dom.render(<AgentChatPickers session={{ id: 's', accountId: 'api', provider, model: 'm1', effort: 'high' } as never} onChange={onChange} />)
    const titles = [...dom.host.querySelectorAll('select')].map(select => select.getAttribute('aria-label'))
    expect(titles).toContain(title); expect(titles).not.toContain('Claude models')
  })

  it('notifies only what matters by default and can go back to every finished turn', async () => {
    mocks.state.settingsTab = 'general'
    await dom.render(<AccountsPanel />)
    const toggle = () => [...dom.host.querySelectorAll('label')].find((el) => el.textContent?.startsWith('Only what matters'))!.querySelector('input')!
    expect(toggle().checked).toBe(true)
    await act(async () => toggle().click())
    expect(mocks.prefs).toHaveBeenLastCalledWith({ notifications: 'all' })
    mocks.state.prefs.notifications = 'all'
    await dom.render(<AccountsPanel key="again" />)
    expect(toggle().checked).toBe(false)
    await act(async () => toggle().click())
    expect(mocks.prefs).toHaveBeenLastCalledWith({ notifications: 'important' })
  })

  it('renders connected tools as quiet chips without decorative status dots', async () => {
    await act(async () =>
      dom.root.render(
        <AccountToolsView
          mode="drawer"
          account={mocks.state.accounts[0]}
          localInfo={{ localTools: ['Notion', 'Paydesk', 'Sentry', 'Slack'] }}
          onInspect={() => undefined}
        />
      )
    )
    const pills = [...dom.host.querySelectorAll('.tool-pill')].map((el) => el.textContent)
    expect(pills).toEqual(['Cloud', 'Notion', 'Paydesk', 'Sentry', 'Slack'])
    expect(dom.host.querySelectorAll('.tool-pill-dot')).toHaveLength(0)
  })
})

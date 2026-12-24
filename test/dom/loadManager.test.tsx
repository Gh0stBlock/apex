// @vitest-environment jsdom
import { act } from 'react'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { click, setField, useDomHost } from './helpers'
import { emptyLoadView, LOAD_MAX_CONVERSATIONS, type LoadJob, type LoadReason, type LoadView } from '../../src/shared/loadManager'
import { DEFAULT_MODULES } from '../../src/shared/modules'

const leave = (field: HTMLElement) => act(async () => { field.dispatchEvent(new FocusEvent('focusout', { bubbles: true })) })

const mocks = vi.hoisted(() => ({
  language: 'en' as 'en' | 'fr',
  state: {} as any,
  openActivity: vi.fn(),
  openSettings: vi.fn(),
  select: vi.fn(),
  refreshLoadManager: vi.fn(),
  saveLoadManagerSettings: vi.fn(),
  loadManager: vi.fn(),
  loadManagerSettings: vi.fn(),
  loadManagerChooseConnector: vi.fn(),
  loadManagerAllowProject: vi.fn(),
  cloudOverview: vi.fn().mockResolvedValue([]),
  pendingRequests: vi.fn().mockResolvedValue([]),
  setModuleEnabled: vi.fn().mockResolvedValue(true)
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (selector: (s: any) => unknown) => selector(mocks.state),
  openActivity: mocks.openActivity,
  openSettings: mocks.openSettings,
  select: mocks.select,
  refreshLoadManager: mocks.refreshLoadManager,
  saveLoadManagerSettings: mocks.saveLoadManagerSettings,
  setModuleEnabled: mocks.setModuleEnabled,
  interrupt: vi.fn(),
  respond: vi.fn(),
  toast: vi.fn(),
  api: {
    loadManager: mocks.loadManager,
    loadManagerSettings: mocks.loadManagerSettings,
    loadManagerChooseConnector: mocks.loadManagerChooseConnector,
    loadManagerAllowProject: mocks.loadManagerAllowProject,
    cloudOverview: mocks.cloudOverview,
    cloudTasks: vi.fn(),
    pendingRequests: mocks.pendingRequests,
    onEvent: () => () => {},
    openTestWalletPortfolio: vi.fn(async () => {}),
    copyTestWalletAddress: vi.fn(async () => {}),
    githubBridgeConfigure: vi.fn(),
    githubBridgeQuickCreate: vi.fn()
  }
}))

vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({
    language: mocks.language,
    t: (fr: string, en?: string) => (mocks.language === 'en' ? en ?? fr : fr)
  })
}))
vi.mock('../../src/renderer/src/components/Badge', () => ({ Badge: () => null }))
vi.mock('../../src/renderer/src/components/AgentActivity', () => ({ AgentActivity: () => null }))
vi.mock('../../src/renderer/src/components/LocalStopButton', () => ({ LocalStopButton: () => null }))
vi.mock('../../src/renderer/src/components/Jarvis', () => ({ JarvisSettings: () => null }))
vi.mock('../../src/renderer/src/components/RemotePanel', () => ({ RemotePanel: () => null }))

// Loaded with the file: on a slow machine, reading this many modules alone takes longer than a test is given.
import { ActivityPanel } from '../../src/renderer/src/components/ActivityPanel'
import { ModulesPanel } from '../../src/renderer/src/components/ModulesPanel'

const NOW = Date.UTC(2026, 11, 24, 5, 0)
const dom = useDomHost({ stubDialog: true, afterUnmount: () => vi.useRealTimers() })

function makeView(patch: Partial<LoadView> = {}): LoadView {
  const base = emptyLoadView(10, undefined, 'on')
  return {
    ...base,
    mac: {
      ...base.mac,
      busy: 6.2,
      measuredAt: NOW - 2000,
      freeDiskBytes: 34_000_000_000,
      memory: 'normal',
      heat: 'nominal'
    },
    connector: { state: 'ok', name: 'Office pool' },
    conversations: { active: 9, waiting: 3, limit: 9, max: 24, reason: 'mac-busy' },
    ...patch
  }
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  mocks.language = 'en'
  mocks.openActivity.mockReset()
  mocks.openSettings.mockReset()
  mocks.select.mockReset()
  mocks.refreshLoadManager.mockReset().mockImplementation(() => mocks.loadManager())
  mocks.saveLoadManagerSettings.mockReset().mockImplementation((patch: any) => mocks.loadManagerSettings(patch))
  mocks.loadManager.mockReset().mockResolvedValue(makeView())
  mocks.loadManagerSettings.mockReset().mockImplementation(async (patch: any) => ({ ...(mocks.state.prefs.loadManager ?? {}), ...patch }))
  mocks.loadManagerChooseConnector.mockReset().mockResolvedValue(null)
  mocks.loadManagerAllowProject.mockReset().mockResolvedValue(true)
  mocks.state = {
    prefs: { language: 'en', modules: { ...DEFAULT_MODULES, loadManager: true }, loadManager: {} },
    loadManager: null,
    sessions: [
      { id: 'c-1', title: 'Fix order routing', accountId: 'a1', cwd: '/work/app', pinned: false, archived: false, source: 'relais', hasTranscript: true, status: 'running', heldElsewhere: false, lastActivityAt: NOW },
      { id: 'c-2', title: 'Audit contracts', accountId: 'a1', cwd: '/work/sc', pinned: false, archived: false, source: 'relais', hasTranscript: true, status: 'running', heldElsewhere: false, lastActivityAt: NOW }
    ],
    statuses: {},
    backgrounds: {},
    attentionErrors: {},
    accounts: [],
    githubBridge: { bridges: [], totalUnread: 0, activeCount: 0 }
  }
})

describe('LoadManagerView states', () => {
  it('handles module off and links directly to Settings > Modules', async () => {
    mocks.state.prefs.modules.loadManager = false
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    await dom.render(<LoadManagerView />)
    expect(dom.host.querySelector('[data-load-state="off"]')).not.toBeNull()
    expect(dom.host.textContent).toContain('Load Manager is off')
    const btn = dom.host.querySelector<HTMLButtonElement>('button')!
    await click(btn)
    expect(mocks.openSettings).toHaveBeenCalledWith('modules', 'loadManager')
  })

  it('handles the cold unread state before the first answer and when reading fails, without showing zero', async () => {
    mocks.loadManager.mockReturnValue(new Promise(() => {}))
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    await dom.render(<LoadManagerView />)
    expect(dom.host.querySelector('[data-load-state="unread"]')).not.toBeNull()
    expect(dom.host.textContent).toContain('Not read yet')
    expect(dom.host.textContent).not.toMatch(/0 of \d+ cores/)

    // Failed initial read shows error and lets the user retry.
    mocks.loadManager.mockRejectedValueOnce(new Error('IPC unavailable'))
    await dom.remount()
    await dom.render(<LoadManagerView />)
    expect(dom.host.querySelector('[role="alert"]')?.textContent).toContain('Not read yet: IPC unavailable')
    const retry = dom.host.querySelector<HTMLButtonElement>('button')!
    mocks.loadManager.mockResolvedValueOnce(makeView())
    await click(retry)
    expect(mocks.refreshLoadManager).toHaveBeenCalledTimes(3)
  })

  it('shows starting and unknown readings with "not read yet" and never zero', async () => {
    const view = emptyLoadView(10, undefined, 'starting')
    mocks.state.loadManager = view
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    await dom.render(<LoadManagerView view={view} />)
    const summary = dom.host.querySelector('[data-load-summary="mac"]')?.textContent ?? ''
    expect(summary).toContain('not read yet')
    expect(summary).toContain('2 kept free')
    expect(summary).toContain('disk not read yet')
    expect(summary).not.toContain('0 of 10')
    expect(summary).not.toContain('0 GB')
    expect(dom.host.querySelector('[data-load-banner="starting"]')?.textContent).toContain('Starting Load Manager')
  })

  it('renders nothing running and nothing configured with SPEC text', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const unconfigured = makeView({ connector: { state: 'none' }, machines: [], jobs: [] })
    await dom.render(<LoadManagerView view={unconfigured} />)
    expect(dom.host.querySelector('[data-load-banner="unconfigured"]')?.textContent).toContain('Everything runs on this Mac, in turn. Add a machine to go faster.')
    expect(dom.host.textContent).toContain('Nothing running.')

    const clean = makeView({ connector: { state: 'ok', name: 'Pool' }, machines: [], jobs: [] })
    await dom.render(<LoadManagerView view={clean} />)
    expect(dom.host.querySelector('[data-load-banner="unconfigured"]')).toBeNull()
    expect(dom.host.textContent).toContain('Nothing running.')
  })

  it('never calls this Mac free while something else fills it', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const quiet = makeView({ jobs: [] }), label = () => dom.host.querySelector('[data-place="mac"] .lm-section-meta')?.textContent
    await dom.render(<LoadManagerView view={{ ...quiet, mac: { ...quiet.mac, busy: 1 } }} />)
    expect(label()).toBe('Free')
    await dom.render(<LoadManagerView view={{ ...quiet, mac: { ...quiet.mac, busy: quiet.mac.cores - quiet.mac.margin } }} />)
    expect(label()).toBe('Busy with something else')
    await dom.render(<LoadManagerView view={{ ...quiet, mac: { ...quiet.mac, busy: 1, memory: 'critical' } }} />)
    expect(label()).toBe('Busy with something else')
    const waiting: LoadJob = { id: 'b', kind: 'web-build', project: 'app', state: 'waiting', places: 2, since: NOW, reason: 'mac-taken' }
    await dom.render(<LoadManagerView view={{ ...quiet, jobs: [waiting], mac: { ...quiet.mac, busy: quiet.mac.cores - quiet.mac.margin - 0.1 } }} />)
    expect(label()).toBe('Busy with something else')
  })

  it('renders running jobs per place, outside work, conversations, last 10 finished and FR formatting', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const finished = Array.from({ length: 14 }, (_, i) => ({
      id: `f-${i}`,
      kind: 'tests' as const,
      project: `/hidden/path/proj-${i}`,
      conversationId: 'c-1',
      place: (i === 2 ? 'machine:m1' : 'mac') as 'mac' | 'machine:m1',
      startedAt: NOW - (i + 2) * 60_000,
      finishedAt: NOW - (i + 1) * 60_000,
      end: (i === 1 ? 'seen' : i === 2 ? 'unknown' : i === 3 ? 'unseen' : 'seen') as 'seen' | 'unseen' | 'unknown',
      exit: i === 1 ? 2 : i === 2 || i === 3 ? null : 0,
      waitedMs: i === 0 ? 5000 : 0
    }))
    const view = makeView({
      machines: [{ id: 'm1', name: 'Machine 1', state: 'ready', places: 8, free: 4, perHour: 0.26 }],
      jobs: [
        { id: 'j1', kind: 'web-build', project: '/Users/dev/webapp', conversationId: 'c-1', state: 'running', place: 'mac', places: 3, since: NOW - 120_000 },
        { id: 'j2', kind: 'tests', project: 'webapp', conversationId: 'c-2', state: 'running', place: 'machine:m1', places: 4, since: NOW - 180_000, again: true }
      ],
      outside: [
        { name: 'render script', cores: 3.2, conversationId: 'c-1', system: false, slowed: true },
        { name: 'Photos', cores: 1.5, system: true }
      ],
      finished
    })
    const onOpen = vi.fn()
    await dom.render(<LoadManagerView view={view} onOpenConversation={onOpen} />)

    expect(dom.host.querySelector('[data-load-summary="mac"]')?.textContent).toBe('6.2 of 10 cores in use · 2 kept free · 34 GB free')
    expect(dom.host.querySelector('[data-place="mac"]')?.textContent).toContain('Web build')
    expect(dom.host.querySelector('[data-place="mac"]')?.textContent).not.toContain('/Users/dev/')
    expect(dom.host.querySelector('[data-place="machine:m1"]')?.textContent).toContain('Machine lost, run again on Machine 1.')
    expect(dom.host.querySelector('[data-section="outside"]')?.textContent).toContain('Slowed to keep some room')
    expect(dom.host.querySelector('[data-section="conversations"]')?.textContent).toBe('Delegated conversations: 9 active, 3 waiting because this Mac is busy')

    // Finished capped at last 10, newest first, distinguishing seen/unseen/unknown ends with no raw paths.
    const finRows = dom.host.querySelectorAll('[data-section="finished"] li')
    expect(finRows).toHaveLength(10)
    expect(finRows[0].textContent).toContain('proj-0')
    expect(finRows[0].textContent).not.toContain('/hidden/path')
    expect(finRows[0].textContent).toContain('OK')
    expect(finRows[1].textContent).toContain('Failed (2)')
    expect(finRows[2].textContent).toContain('Machine lost: end unknown, not run again.')
    expect(finRows[3].textContent).toContain('Finished')
    expect(finRows[3].textContent?.toLowerCase()).not.toContain('unknown')
    expect(finRows[3].textContent?.toLowerCase()).not.toContain('failed')
    // Cleaner absent: cleaning section is not shown at all.
    expect(dom.host.querySelector('[data-section="cleaned"]')).toBeNull()

    // Clicking a conversation link opens that conversation.
    const link = dom.host.querySelector<HTMLButtonElement>('[data-place="mac"] .lm-conv-link')!
    expect(link.textContent).toBe('Fix order routing')
    await click(link)
    expect(onOpen).toHaveBeenCalledWith('c-1')

    // French copy uses comma decimals and French wording.
    mocks.language = 'fr'
    await dom.render(<LoadManagerView view={view} onOpenConversation={onOpen} />)
    expect(dom.host.querySelector('[data-load-summary="mac"]')?.textContent).toBe('6,2 cœurs sur 10 · marge 2 · 34 Go libres')
    expect(dom.host.querySelector('[data-section="conversations"]')?.textContent).toBe('Conversations déléguées : 9 actives, 3 en attente car ce Mac est occupé')
  })

  it('renders a plain sentence for every LoadReason, never shows raw codes, and allows permitting a project', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const reasons: LoadReason[] = [
      'mac-busy', 'mac-taken', 'memory', 'heat', 'disk',
      'behind-others', 'machines-full', 'project-not-allowed',
      'kind-stays-here', 'has-secret', 'started-in-margin'
    ]
    const jobs: LoadJob[] = reasons.map((reason, idx) => ({
      id: `w-${idx}`,
      kind: 'tests',
      project: `proj-${idx}`,
      state: 'waiting',
      places: 2,
      since: NOW - (idx + 1) * 60_000,
      ahead: idx,
      reason,
      cause: reason === 'mac-taken' ? 'macOS (photos)' : undefined
    }))
    const view = makeView({ jobs })
    await dom.render(<LoadManagerView view={view} />)

    const text = dom.host.querySelector('[data-section="waiting"]')?.textContent ?? ''
    expect(text).toContain('This Mac is busy.')
    expect(text).toContain('macOS (photos) is using this Mac. Nothing new starts here.')
    expect(text).toContain('Not enough free memory on this Mac.')
    expect(text).toContain('This Mac is too hot to start another command.')
    expect(text).toContain('Not enough free disk space on this Mac.')
    expect(text).toContain('Older commands go first, 5 ahead.')
    expect(text).toContain('Every machine and this Mac are full.')
    expect(text).toContain('Stays on this Mac: project not allowed.')
    expect(text).toContain('Stays on this Mac: this kind of command stays local.')
    expect(text).toContain('Stays on this Mac: this command uses a private variable.')
    expect(text).toContain('Started alone after waiting 10 min.')

    // Never expose internal reason codes on screen.
    for (const code of ['mac-busy', 'mac-taken', 'behind-others', 'machines-full', 'project-not-allowed', 'kind-stays-here', 'has-secret', 'started-in-margin']) {
      expect(text).not.toContain(code)
    }

    // Allow names the command of its own row, with or without a conversation.
    const allowBtn = [...dom.host.querySelectorAll<HTMLButtonElement>('[data-section="waiting"] button')].find(b => b.textContent === 'Allow…')!
    await click(allowBtn)
    expect(mocks.loadManagerAllowProject).toHaveBeenCalledWith('w-7')
  })

  it('shows everything full, idle job, unknown end, silent machine, connector failed and dispatcher stopped', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const view = makeView({
      status: 'stopped',
      mac: { cores: 10, margin: 2, busy: 8.5, measuredAt: NOW, freeDiskBytes: 13_000_000_000, memory: 'normal', heat: 'nominal' },
      connector: { state: 'failed', name: 'Office pool', error: 'Connection timed out' },
      machines: [
        { id: 'm1', name: 'Machine 1', state: 'ready', places: 8, free: 0 },
        { id: 'm2', name: 'Machine 2', state: 'silent', places: 8, free: 0, perHour: 0.26 }
      ],
      jobs: [
        { id: 'idle-1', kind: 'tests', project: 'web', state: 'idle', place: 'mac', places: 2, since: NOW - 5 * 60_000 },
        { id: 'unk-1', kind: 'solidity', project: 'contracts', state: 'unknown-end', place: 'machine:gone-9', places: 2, since: NOW - 90_000 },
        { id: 'wait-1', kind: 'lint', project: 'web', state: 'waiting', places: 2, since: NOW - 4 * 60_000, reason: 'machines-full' }
      ],
      spending: { unit: 'units', left: 500, perHour: 0.52 }
    })
    await dom.render(<LoadManagerView view={view} />)

    expect(dom.host.querySelector('[data-load-banner="stopped"]')?.textContent).toContain('Queue stopped. Commands run on this Mac.')
    expect(dom.host.querySelector('[data-load-banner="connector-failed"]')?.textContent).toContain('Connector Office pool failed. Connection timed out')
    expect(dom.host.querySelector('[data-load-banner="full"]')?.textContent).toContain('Everything is full. The oldest has waited 4 min.')
    expect(dom.host.querySelector('[data-load-banner="disk"]')?.textContent).toContain('13 GB left on this Mac. Builds run one at a time.')
    expect(dom.host.querySelector('[data-load-spending]')?.textContent).toBe('0.52 units/h · 500 units left')
    expect(dom.host.textContent).not.toMatch(/limit is reached|turn.* on/i)
    expect(dom.host.querySelector('[data-job-state="idle"]')?.textContent).toContain('Running, but idle for 5 min.')
    expect(dom.host.querySelector('[data-job-state="unknown-end"]')?.textContent).toContain('Machine lost: end unknown, not run again.')
    expect(dom.host.querySelector('[data-machine-state="silent"]')?.textContent).toContain('Machine 2 is not answering. Still billed: 0.26 an hour.')
  })

  it('handles long names without leaking paths and scrolls 40 jobs cleanly without hiding lower sections', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')
    const longProject = 'extremely-long-project-folder-name-' + 'x'.repeat(90)
    const longMachine = 'Very long remote build server description ' + 'z'.repeat(80)
    const jobs: LoadJob[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `run-${i}`, kind: 'tests' as const, project: i === 0 ? `/very/deep/path/${longProject}` : `proj-${i}`,
        conversationId: 'c-1', state: 'running' as const, place: (i % 2 === 0 ? 'mac' : 'machine:m1') as 'mac' | 'machine:m1',
        places: 1, since: NOW - (i + 1) * 10_000
      })),
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `wait-${i}`, kind: 'typecheck' as const, project: `queued-${i}`,
        state: 'waiting' as const, places: 2, since: NOW - (i + 1) * 15_000, reason: 'behind-others' as const, ahead: i + 1
      }))
    ]
    const view = makeView({
      machines: [{ id: 'm1', name: longMachine, state: 'ready', places: 16, free: 6 }],
      jobs
    })
    await dom.render(<LoadManagerView view={view} />)

    expect(dom.host.querySelectorAll('[data-place="mac"] li')).toHaveLength(10)
    expect(dom.host.querySelectorAll('[data-place="machine:m1"] li')).toHaveLength(10)
    expect(dom.host.querySelectorAll('[data-section="waiting"] li')).toHaveLength(20)
    expect(dom.host.querySelector('[data-section="waiting"] ul')?.className).toContain('lm-list-scroll')
    expect(dom.host.querySelector('[data-place="mac"]')?.textContent).toContain(longProject)
    expect(dom.host.querySelector('[data-place="mac"]')?.textContent).not.toContain('/very/deep/path/')
    expect(dom.host.querySelector('[data-section="conversations"]')).not.toBeNull()
  })

  it('handles cleaner absent, never, failed with time, and ok with build-files', async () => {
    const { LoadManagerView } = await import('../../src/renderer/src/components/LoadManagerView')

    // Absent: hidden even if cleaned array has entries.
    await dom.render(<LoadManagerView view={makeView({ cleaner: undefined, cleaned: [{ at: NOW - 60_000, what: 'build-files', name: 'old cache' }] })} />)
    expect(dom.host.querySelector('[data-section="cleaned"]')).toBeNull()

    // Never run yet.
    await dom.render(<LoadManagerView view={makeView({ cleaner: { state: 'never', at: null }, cleaned: [] })} />)
    expect(dom.host.querySelector('[data-cleaner-state="never"]')?.textContent).toContain('Not run yet.')

    // Failed with time.
    const failAt = Date.UTC(2026, 11, 24, 4, 30)
    await dom.render(<LoadManagerView view={makeView({ cleaner: { state: 'failed', at: failAt }, cleaned: [] })} />)
    const failedSection = dom.host.querySelector('[data-cleaner-state="failed"]')?.textContent ?? ''
    expect(failedSection).toContain('Cleaning failed at')
    expect(failedSection).toMatch(/\d{2}:\d{2}/)

    // Ok with build-files entry.
    await dom.render(<LoadManagerView view={makeView({
      cleaner: { state: 'ok', at: NOW - 120_000 },
      cleaned: [{ at: NOW - 120_000, what: 'build-files', name: 'old .next cache', detail: '1.2 GB' }]
    })} />)
    const okSection = dom.host.querySelector('[data-cleaner-state="ok"]')?.textContent ?? ''
    expect(okSection).toContain('Build files')
    expect(okSection).toContain('old .next cache')
    expect(okSection).toContain('1.2 GB')
    expect(okSection).not.toContain('build-files')
  })
})

describe('LoadManagerSettings and panel wiring', () => {
  it('shows defaults and applies margin, max conversations, connector and allowed projects immediately', async () => {
    mocks.state.loadManager = makeView()
    mocks.state.prefs.loadManager = {
      allowedProjects: [{ folder: '/work/my-app', origin: 'https://github.com/acme/my-app.git' }]
    }
    const { LoadManagerSettings } = await import('../../src/renderer/src/components/LoadManagerSettings')
    await dom.render(<LoadManagerSettings embedded />)

    expect(dom.host.textContent).toContain('Default: 2 of 10 cores (one fifth).')
    expect(dom.host.textContent).toContain(`Default: ${LOAD_MAX_CONVERSATIONS}.`)
    expect(dom.host.textContent).toContain('Default: none (everything runs on this Mac, in turn).')
    expect(dom.host.textContent).toContain('Default: none (every project stays on this Mac).')

    // A number is saved when its field is left, without a Save button and never half typed.
    const marginInput = dom.host.querySelector<HTMLInputElement>('#lm-margin')!
    await setField(marginInput, '3')
    expect(mocks.loadManagerSettings).not.toHaveBeenCalled()
    await leave(marginInput)
    expect(mocks.loadManagerSettings).toHaveBeenCalledWith({ margin: 3 })

    const convInput = dom.host.querySelector<HTMLInputElement>('#lm-max-conv')!
    await setField(convInput, '64')
    await leave(convInput)
    expect(mocks.loadManagerSettings).toHaveBeenCalledTimes(1)
    expect(convInput.value).toBe(String(LOAD_MAX_CONVERSATIONS))
    await setField(convInput, '12')
    await leave(convInput)
    expect(mocks.loadManagerSettings).toHaveBeenCalledWith({ maxConversations: 12 })

    // Choosing a connector opens the native dialog and saves the chosen program.
    mocks.loadManagerChooseConnector.mockResolvedValueOnce('/usr/local/bin/my-connector')
    const chooseBtn = [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Choose…')!
    await click(chooseBtn)
    expect(mocks.loadManagerChooseConnector).toHaveBeenCalledTimes(1)

    // Removing an allowed project updates allowedProjects and displays basename only.
    const projectItem = dom.host.querySelector('[data-load-projects="allowed"] li')!
    expect(projectItem.textContent).toContain('my-app')
    expect(projectItem.textContent).not.toContain('/work/')
    await click(projectItem.querySelector('button')!)
    expect(mocks.loadManagerSettings).toHaveBeenCalledWith({ allowedProjects: [] })

    // When a connector is configured, its basename shows and Remove clears it.
    mocks.state.prefs.loadManager = { connector: '/opt/tools/remote-bridge' }
    await dom.render(<LoadManagerSettings embedded />)
    expect(dom.host.querySelector('.lm-connector-name')?.textContent).toBe('remote-bridge')
    expect(dom.host.textContent).toContain('Apex uses machines that already run. It never starts one.')
    const removeConnector = [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Remove')!
    await click(removeConnector)
    expect(mocks.loadManagerSettings).toHaveBeenCalledWith({ connector: undefined })
  })

  it('wires the Load Manager filter in ActivityPanel and the module card in ModulesPanel', async () => {
    mocks.state.loadManager = makeView({
      jobs: [{ id: 'j1', kind: 'tests', project: 'app', state: 'running', place: 'mac', places: 2, since: NOW - 60_000 }]
    })
    await dom.render(<ActivityPanel />)
    const chip = [...dom.host.querySelectorAll<HTMLButtonElement>('.activity-filter-chip')].find(b => b.textContent?.includes('Load Manager'))!
    expect(chip.textContent).toContain('(1)')
    await click(chip)
    expect(dom.host.querySelector('[data-load-summary="mac"]')?.textContent).toContain('6.2 of 10 cores in use')

    await dom.render(<ModulesPanel context="setup" />)
    expect(dom.host.querySelector('[data-module="loadManager"]')).toBeNull()

    await dom.render(<ModulesPanel context="settings" />)
    expect(dom.host.querySelector('[data-module="loadManager"] #loadManager-settings')).not.toBeNull()
  })
})

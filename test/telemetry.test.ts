import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TelemetryManager } from '../src/main/telemetry'
import {
  buildTier0Query,
  buildTier1Payload,
  engineTelemetryEnv,
  sanitizeTelemetryModules,
  TIER0_ALLOWED_KEYS,
  TIER0_BASE_KEYS,
  TIER1_ALLOWED_KEYS,
  type TelemetrySignals
} from '../src/shared/telemetry'

const dirs: string[] = []
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'apex-telemetry-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const sampleSignals = (): TelemetrySignals => ({
  version: '0.6.0',
  osMajor: '26',
  arch: 'arm64',
  channel: 'stable',
  lang: 'en',
  providers: ['claude', 'codex'],
  accountCount: 2,
  models: ['claude-opus-5-5', 'gpt-5-codex', 'mystery-model'],
  modules: ['remote', 'githubBridge', 'apexChats', 'custom-private-mod'],
  iphone: 'paired',
  agentChatPeopleCount: 3,
  cloudCount: 1,
  autoSwitch: true,
  permDefault: 'acceptEdits',
  activeConversationsToday: 12,
  onboarding: 'done',
  crashes: { renderer: 0, main: 0, engineExit: 1, bridge: 0 }
})

describe('Ethical telemetry exact payload key snapshot & zero-PII contract', () => {
  it('pins the EXACT allowed key sets for Tier 0 and Tier 1 (changes require PRIVACY.md review)', () => {
    expect([...TIER0_ALLOWED_KEYS]).toEqual(['v', 'arch', 'os', 'ch', 'd', 'w', 'm', 'c'])
    expect([...TIER1_ALLOWED_KEYS]).toEqual([
      'schema',
      'v',
      'os',
      'arch',
      'lang',
      'c',
      'd',
      'w',
      'm',
      'providers',
      'accounts',
      'models',
      'modules',
      'iphone',
      'agentChatPeople',
      'cloud',
      'autoSwitch',
      'permDefault',
      'activity',
      'onboarding',
      'crashes'
    ])

    const tier0WithCounts = buildTier0Query(sampleSignals(), { d: 1, w: 0, m: 0, c: '2026-12' }, true)
    expect(Object.keys(tier0WithCounts).sort()).toEqual([...TIER0_ALLOWED_KEYS].sort())

    const tier0NoCounts = buildTier0Query(sampleSignals(), { d: 1, w: 0, m: 0, c: '2026-12' }, false)
    expect(Object.keys(tier0NoCounts).sort()).toEqual([...TIER0_BASE_KEYS].sort())

    const tier1 = buildTier1Payload(sampleSignals(), { d: 1, w: 0, m: 0, c: '2026-12' })
    expect(Object.keys(tier1).sort()).toEqual([...TIER1_ALLOWED_KEYS].sort())
    expect(Object.keys(tier1.crashes).sort()).toEqual(['bridge', 'engineExit', 'main', 'renderer'])

    // Strictly excludes developer-only apexChats and any fork/unknown module names.
    expect(tier1.modules).toEqual(['githubBridge', 'remote'])
    expect(sanitizeTelemetryModules(['apexChats', 'delivery', 'unknown'])).toEqual(['delivery'])

    // Unknown models collapse to "other".
    expect(tier1.models).toEqual(['claude-opus', 'gpt-5', 'other'])

    // Verify zero forbidden/identifying keys anywhere in serialized payload.
    const serialized = JSON.stringify({ tier0WithCounts, tier1 })
    for (const forbidden of ['installId', 'deviceId', 'accountId', 'email', 'cwd', 'path', 'prompt', 'apexChats', 'custom-private-mod']) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it('enforces triple gate: OFFICIAL_BUILD=false (forks/dev) sends zero network requests', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    const manager = new TelemetryManager({
      dataDir: makeDir(),
      officialBuild: false,
      endpoint: 'https://t.apex.app',
      getSignals: () => sampleSignals(),
      fetchImpl: fetchMock as unknown as typeof fetch
    })
    manager.setPrefs({ usageSummaryOptIn: true })
    const res = await manager.sendDailyIfDue()
    expect(res).toEqual({ tier0Sent: false, tier1Sent: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('respects DO_NOT_TRACK=1 and APEX_TELEMETRY=0 environment overrides', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ latestVersion: '0.6.0' }), { status: 200 }))
    const dntManager = new TelemetryManager({
      dataDir: makeDir(),
      officialBuild: true,
      endpoint: 'https://t.apex.app',
      env: { DO_NOT_TRACK: '1' },
      getSignals: () => sampleSignals(),
      fetchImpl: fetchMock as unknown as typeof fetch
    })
    dntManager.setPrefs({ usageSummaryOptIn: true })
    expect(dntManager.getState().dntEnabled).toBe(true)
    expect(await dntManager.sendDailyIfDue()).toEqual({ tier0Sent: false, tier1Sent: false })
    expect(fetchMock).not.toHaveBeenCalled()

    // APEX_TELEMETRY=0: update check still works without counting flags; Tier 1 stays blocked.
    const apexOffManager = new TelemetryManager({
      dataDir: makeDir(),
      officialBuild: true,
      endpoint: 'https://t.apex.app',
      env: { APEX_TELEMETRY: '0' },
      getSignals: () => sampleSignals(),
      fetchImpl: fetchMock as unknown as typeof fetch
    })
    apexOffManager.setPrefs({ usageSummaryOptIn: true })
    const res = await apexOffManager.sendDailyIfDue()
    expect(res).toEqual({ tier0Sent: true, tier1Sent: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const calledUrl = String((fetchMock.mock.calls as unknown as [string][])[0][0])
    expect(calledUrl).not.toContain('d=')
    expect(calledUrl).not.toContain('w=')
    expect(calledUrl).not.toContain('m=')
    expect(calledUrl).not.toContain('c=')
  })

  it('sends byte-identical preview payloads, tracks Brave-style d/w/m/c flags, and caps local log at 10', async () => {
    const dir = makeDir()
    const requests: { url: string; method?: string; body?: string; ua?: string; credentials?: string }[] = []
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url: String(url),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        ua: (init?.headers as Record<string, string>)?.['User-Agent'],
        credentials: init?.credentials
      })
      return new Response(null, { status: 204 })
    })

    let currentDate = new Date('2026-12-10T10:00:00Z')
    const manager = new TelemetryManager({
      dataDir: dir,
      officialBuild: true,
      endpoint: 'https://t.apex.app',
      env: {},
      now: () => currentDate,
      getSignals: () => sampleSignals(),
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    // Default: usageSummaryOptIn is false -> only Tier 0 sent.
    expect(manager.getState().prefs.usageSummaryOptIn).toBe(false)
    const previewBefore = manager.preview()
    expect(await manager.sendDailyIfDue()).toEqual({ tier0Sent: true, tier1Sent: false })
    expect(requests[0].url).toBe(previewBefore.tier0Url)
    expect(requests[0].ua).toBe('Apex')
    expect(requests[0].credentials).toBe('omit')

    // Second call on same UTC day does not resend Tier 0.
    expect(await manager.sendDailyIfDue()).toEqual({ tier0Sent: false, tier1Sent: false })

    // Opt in to Tier 1: preview matches exact POST JSON body.
    manager.setPrefs({ usageSummaryOptIn: true })
    const previewTier1 = manager.preview()
    expect(await manager.sendDailyIfDue()).toEqual({ tier0Sent: false, tier1Sent: true })
    expect(requests[1].body).toBe(JSON.stringify(previewTier1.tier1Payload))

    // Advance 12 days to verify ring buffer stays capped at 10 entries.
    for (let i = 1; i <= 12; i++) {
      currentDate = new Date(Date.UTC(2026, 11, 10 + i, 12, 0, 0))
      await manager.sendDailyIfDue()
    }
    expect(manager.getState().log).toHaveLength(10)
    const persistedLog = JSON.parse(readFileSync(join(dir, 'telemetry-log.json'), 'utf8'))
    expect(persistedLog).toHaveLength(10)
  })

  it('produces documented engine opt-out env vars only when silenceEngineTelemetry is enabled', () => {
    expect(engineTelemetryEnv({ silenceEngineTelemetry: false })).toEqual({})
    expect(engineTelemetryEnv({ silenceEngineTelemetry: true })).toEqual({
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1'
    })
  })

  it('writes telemetry state atomically without following a pre-existing .tmp symlink and cancels response bodies', async () => {
    const dir = makeDir()
    const canary = join(dir, 'canary.txt')
    writeFileSync(canary, 'untouched')
    symlinkSync(canary, join(dir, 'telemetry-state.json.tmp'))
    const cancel = vi.fn(async () => undefined)
    const fetchMock = vi.fn(async () => ({ ok: true, body: { cancel } }) as unknown as Response)
    const manager = new TelemetryManager({
      dataDir: dir,
      officialBuild: true,
      endpoint: 'https://t.apex.app',
      env: {},
      getSignals: () => sampleSignals(),
      fetchImpl: fetchMock as unknown as typeof fetch
    })
    manager.setPrefs({ usageSummaryOptIn: false })
    expect(readFileSync(canary, 'utf8')).toBe('untouched')
    const sent = await manager.sendDailyIfDue()
    expect(sent).toEqual({ tier0Sent: true, tier1Sent: false })
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

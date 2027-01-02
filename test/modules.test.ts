import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  APEX_MODULES,
  DEFAULT_MODULES,
  isModuleEnabled,
  isPrefModuleId,
  PREF_MODULE_IDS,
  sanitizeModules,
  withModuleEnabled
} from '../src/shared/modules'
import { DEFAULT_PREFS, Store } from '../src/main/store'
import { GitHubBridge, type GitHubBridgeTransport } from '../src/main/githubBridge'
import { BrowserMcp } from '../src/main/browserMcp'
import { setGitHubBridgeInstructions, setTestWalletInstructions, sharedInstructions } from '../src/main/instructions'

const dirs: string[] = []
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'apex-modules-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  setTestWalletInstructions(undefined)
  setGitHubBridgeInstructions(undefined)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('optional modules registry and store migration', () => {
  it('registers every optional module with FR/EN copy and keeps every module off on fresh installs', () => {
    const ids = APEX_MODULES.map(mod => mod.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of PREF_MODULE_IDS) {
      expect(isPrefModuleId(id)).toBe(true)
      expect(DEFAULT_MODULES[id]).toBe(false)
      const def = APEX_MODULES.find(mod => mod.id === id)
      expect(def).toBeDefined()
      expect(def!.name.fr.length).toBeGreaterThan(2)
      expect(def!.name.en.length).toBeGreaterThan(2)
      expect(def!.tagline.fr.length).toBeGreaterThan(10)
      expect(def!.tagline.en.length).toBeGreaterThan(10)
    }
    expect(isPrefModuleId('remote')).toBe(false)
    expect(isPrefModuleId('unknown')).toBe(false)

    const store = new Store(makeDir())
    expect(store.state.prefs.modules).toEqual(DEFAULT_MODULES)
    expect(store.state.prefs).not.toHaveProperty('deliveryEnabled')
    for (const id of PREF_MODULE_IDS) {
      expect(isModuleEnabled(store.state.prefs, id)).toBe(false)
    }
  })

  it('preserves existing modules during legacy migration without enabling unused ones', () => {
    const dir = makeDir()
    writeFileSync(join(dir, 'test-wallet.vault.json'), JSON.stringify({ version: 1 }))
    writeFileSync(join(dir, 'github-bridges.json'), JSON.stringify({ version: 1, bridges: [] }))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({
      version: 1,
      prefsVersion: 2,
      accounts: [{ id: 'acc-1' }],
      sessions: { 's-mac': { apexChat: 'mac', title: 'Apex Mac' } },
      prefs: {
        ...DEFAULT_PREFS,
        setupCompleted: true,
        deliveryEnabled: true,
        modules: undefined,
        jarvis: { enabled: false, followUpSeconds: 8, ack: 'ok', announce: { done: true, waiting: true, error: true, limit: true, merged: true }, autoOpen: 'never', countdownSeconds: 3, pauseDuringCalls: false, listenContinuously: true, engine: 'parakeet' }
      }
    }))

    const store = new Store(dir)
    expect(store.state.prefs.modules).toEqual({
      delivery: true,
      githubBridge: true,
      testWallet: true,
      jarvis: true,
      design: true,
      loadManager: false,
      apexChats: true,
      jarvisAccess: false
    })

    // A completed legacy profile without wallet, bridges, jarvis or apexChats stays clean for those modules.
    const minimalDir = makeDir()
    writeFileSync(join(minimalDir, 'state.json'), JSON.stringify({
      version: 1,
      prefsVersion: 2,
      accounts: [{ id: 'acc-1' }],
      sessions: {},
      prefs: { ...DEFAULT_PREFS, setupCompleted: true, deliveryEnabled: false, modules: undefined }
    }))
    const minimal = new Store(minimalDir)
    expect(minimal.state.prefs.modules).toEqual({
      delivery: false,
      githubBridge: false,
      testWallet: false,
      jarvis: false,
      design: true,
      loadManager: false,
      apexChats: false,
      jarvisAccess: false
    })
  })

  it('toggles modules.delivery as the only Delivery choice and drops invalid values', () => {
    const dir = makeDir()
    const store = new Store(dir)

    store.patchPrefs(withModuleEnabled(store.state.prefs, 'delivery', true))
    expect(store.state.prefs.modules?.delivery).toBe(true)
    expect(isModuleEnabled(store.state.prefs, 'delivery')).toBe(true)

    store.patchPrefs(withModuleEnabled(store.state.prefs, 'delivery', false))
    expect(store.state.prefs.modules?.delivery).toBe(false)
    expect(store.state.prefs).not.toHaveProperty('deliveryEnabled')
    expect(isModuleEnabled({ deliveryEnabled: true } as never, 'delivery')).toBe(false)

    store.patchPrefs(withModuleEnabled(store.state.prefs, 'testWallet', true))
    store.flush()
    const reopened = new Store(dir)
    expect(isModuleEnabled(reopened.state.prefs, 'testWallet')).toBe(true)
    expect(isModuleEnabled(reopened.state.prefs, 'githubBridge')).toBe(false)

    expect(sanitizeModules({ delivery: 'yes', testWallet: true, extra: true })).toEqual({
      ...DEFAULT_MODULES,
      testWallet: true
    })
  })

  it('adds and clears test wallet instructions cleanly when toggled', () => {
    setTestWalletInstructions(undefined)
    expect(sharedInstructions(false)).not.toContain('0x1234567890abcdef1234567890abcdef12345678')

    setTestWalletInstructions({
      address: '0x1234567890abcdef1234567890abcdef12345678',
      portfolioUrl: 'https://debank.com/profile/0x1234567890abcdef1234567890abcdef12345678'
    })
    expect(sharedInstructions(false)).toContain('0x1234567890abcdef1234567890abcdef12345678')

    setTestWalletInstructions(undefined)
    expect(sharedInstructions(false)).not.toContain('0x1234567890abcdef1234567890abcdef12345678')
  })

  it('gates GitHubBridge polling, snapshots and mutations behind the module flag without deleting saved bridges', async () => {
    const dir = makeDir()
    let enabled = true
    const snapshots: unknown[] = []
    const transport: GitHubBridgeTransport = {
      getViewer: vi.fn(async () => 'alice'),
      getThread: vi.fn(async () => ({ title: 'Sync work', url: 'https://github.com/acme/repo/issues/1' })),
      listThreads: vi.fn(async () => []),
      createThread: vi.fn(async () => ({
        ref: { owner: 'acme', repo: 'repo', repository: 'acme/repo', number: 1, kind: 'issue' as const, url: 'https://github.com/acme/repo/issues/1' },
        title: 'Sync work'
      })),
      listComments: vi.fn(async () => ({ notModified: false, comments: [] })),
      postComment: vi.fn(async () => ({ id: 10, author: 'alice', body: 'hi', createdAt: 1000, url: 'https://github.com/acme/repo/issues/1#issuecomment-10' }))
    }

    const bridge = new GitHubBridge({
      dir,
      enabled: () => enabled,
      summary: () => ({ id: 's1', title: 'Work', cwd: dir, accountId: 'acc', pinned: false, archived: false, lastActivityAt: 1, source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false }),
      isApiSession: () => false,
      hasPending: () => false,
      sendToSession: vi.fn(async () => {}),
      readLatestAssistantText: vi.fn(async () => undefined),
      emit: snap => snapshots.push(snap),
      transport,
      pollMs: 60_000
    })

    await bridge.create({ url: 'acme/repo#1', sessionId: 's1' })
    expect(bridge.snapshot().bridges).toHaveLength(1)

    enabled = false
    bridge.stop()
    expect(bridge.snapshot().bridges).toHaveLength(0)
    await expect(bridge.refresh()).rejects.toThrow('Agent Chat')
    await expect(bridge.listThreads('acme/repo')).rejects.toThrow('Agent Chat')
    const callsBefore = vi.mocked(transport.listComments).mock.calls.length
    await bridge.pollAll()
    expect(vi.mocked(transport.listComments)).toHaveBeenCalledTimes(callsBefore)

    // Re-enabling restores the saved bridge cleanly and resumes polling.
    enabled = true
    bridge.start()
    expect(bridge.snapshot().bridges).toHaveLength(1)
    bridge.dispose()
  })

  it('adds/clears Agent Chat instructions and gates team_agent_* MCP tools dynamically', async () => {
    setGitHubBridgeInstructions(undefined)
    expect(sharedInstructions(false)).not.toContain('team_agent_send')

    setGitHubBridgeInstructions({
      roomUrl: 'https://github.com/acme/agent-threads/issues/1',
      roomRef: 'acme/agent-threads#1',
      agentLabel: 'Agent Alice'
    })
    const withBridge = sharedInstructions(false)
    expect(withBridge).toContain('Agent Chat')
    expect(withBridge).toContain('team_agent_send')
    expect(withBridge).toContain('team_agent_plug')
    expect(withBridge).toContain('team_agent_attention')
    expect(withBridge).toContain('acme/agent-threads#1')
    expect(withBridge).toContain('Agent Alice')

    setGitHubBridgeInstructions(undefined)
    expect(sharedInstructions(false)).not.toContain('team_agent_send')

    let bridgeEnabled = false
    const mcp = new BrowserMcp(
      async () => ({ content: [{ type: 'text', text: 'ok' }] }),
      undefined,
      makeDir(),
      () => false,
      undefined,
      () => bridgeEnabled
    )
    try {
      const { url, token } = await mcp.connection({ conversationId: 'conv-1' })
      const listTools = async () => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        }).then(r => r.json()) as { result: { tools: { name: string }[] } }
        return res.result.tools.map(tool => tool.name)
      }

      const disabledTools = await listTools()
      for (const name of ['team_agent_send', 'team_agent_plug', 'team_agent_attention']) expect(disabledTools).not.toContain(name)
      bridgeEnabled = true
      const enabledTools = await listTools()
      expect(enabledTools).toContain('team_agent_list')
      expect(enabledTools).toContain('team_agent_send')
      expect(enabledTools).toContain('team_agent_read')
      expect(enabledTools).toContain('team_agent_plug')
      expect(enabledTools).toContain('team_agent_attention')
    } finally {
      mcp.close()
    }
  })
})

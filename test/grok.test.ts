import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpError, type AcpConnection, type AcpHandlers } from '../src/main/antigravityRpc'
import { ApiKeyVault, type ApiKeyStorage } from '../src/main/apiKeyVault'
import { ConversationMailbox } from '../src/main/conversationMailbox'
import { childEnv, codexEnv, grokEnv } from '../src/main/env'
import { Grok, grokWorkspace } from '../src/main/grok'
import { GrokApiAccounts } from '../src/main/grokApiAccounts'
import { ensureGrokProfile, grokArgs, grokProfileDir, scrubSecret } from '../src/main/grokRpc'
import { ConversationJournal } from '../src/main/journal'
import { Store } from '../src/main/store'
import { providerMode } from '../src/shared/accountModels'
import { grokLoginUrl, grokTokens, parseGrokAcpModels, parseGrokApiModels } from '../src/shared/grok'
import { RUNTIME_ARTIFACTS } from '../src/shared/managedRuntimes'
import { isApiAccount, type RelaisEvent } from '../src/shared/types'

const dirs: string[] = []
function tempDir(prefix = 'apex-grok-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const fakeStorage: ApiKeyStorage = {
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from(`enc:${value}`, 'utf8'),
  decryptString: buf => {
    const text = buf.toString('utf8')
    if (!text.startsWith('enc:')) throw new Error('corrupt')
    return text.slice(4)
  }
}

const SAMPLE_MODELS = {
  currentModelId: 'grok-4.6',
  availableModels: [
    {
      modelId: 'grok-4.6',
      name: 'Grok 4.6',
      description: 'Frontier coding model',
      _meta: {
        totalContextTokens: 500000,
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        reasoningEfforts: [
          { id: 'xhigh', value: 'xhigh', label: 'Extra High', default: false },
          { id: 'high', value: 'high', label: 'High', default: true },
          { id: 'medium', value: 'medium', label: 'Medium', default: false },
          { id: 'low', value: 'low', label: 'Low', default: false }
        ]
      }
    },
    {
      modelId: 'grok-4.5',
      name: 'Grok 4.5',
      _meta: {
        totalContextTokens: 500000,
        supportsReasoningEffort: true,
        reasoningEffort: 'high',
        reasoningEfforts: [
          { id: 'high', value: 'high', label: 'High', default: true },
          { id: 'low', value: 'low', label: 'Low', default: false }
        ]
      }
    }
  ]
}

interface MockRpcScript {
  onRequest: (method: string, params: any, handlers: AcpHandlers) => Promise<unknown> | unknown
  onNotify?: (method: string, params: any) => void
}

function makeHarness(script: MockRpcScript, opts?: { guardConnectors?: boolean }) {
  const dir = tempDir()
  const cwd = join(dir, 'work')
  mkdirSync(cwd, { recursive: true })
  const store = new Store(dir)
  const journal = new ConversationJournal(join(dir, 'conversations'))
  const mailbox = new ConversationMailbox(new ConversationJournal(join(dir, 'correspondence')), journal)
  const events: RelaisEvent[] = []
  const calls: { method: string; params: any }[] = []
  const notifications: { method: string; params: any }[] = []
  let connectCount = 0
  let lastConnectOptions: any

  const grok = new Grok({
    store,
    journal,
    mailbox,
    version: '0.5.185',
    emit: e => events.push(e),
    changed: () => {},
    accountsChanged: () => {},
    guardConnectors: () => opts?.guardConnectors ?? true,
    authPollMs: 10,
    workspaceConfig: async id => grokWorkspace(id, { url: 'http://127.0.0.1:4321/mcp', token: 'tok-1' }, 'Apex rules.'),
    connect: async (_cwd, handlers, mode, accountId, options) => {
      connectCount++
      lastConnectOptions = { mode, accountId, ...options }
      let closed = false
      const rpc: AcpConnection = {
        pid: 42000 + connectCount,
        request: async <T>(method: string, params: object): Promise<T> => {
          if (closed) throw new Error('closed')
          calls.push({ method, params })
          return (await script.onRequest(method, params, handlers)) as T
        },
        notify: (method, params) => {
          notifications.push({ method, params })
          script.onNotify?.(method, params)
        },
        close: () => {
          if (closed) return
          closed = true
          handlers.close?.()
        }
      }
      return rpc
    }
  })
  return { dir, cwd, store, journal, grok, events, calls, notifications, getConnectCount: () => connectCount, getLastConnect: () => lastConnectOptions }
}

describe('Grok provider support', () => {
  it('pins an official Grok binary release at least 14 days old with valid checksums and URLs', () => {
    for (const arch of ['arm64', 'x64'] as const) {
      const spec = RUNTIME_ARTIFACTS.grok[arch]
      expect(spec.version).toBe('1.0.117')
      expect(Date.now() - Date.parse(spec.publishedAt)).toBeGreaterThanOrEqual(14 * 86_400_000)
      expect(spec.url).toMatch(/^https:\/\/storage\.googleapis\.com\/grok-build-public-artifacts\/cli\/grok-1\.0\.117-macos-/)
      expect(spec.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(spec.bytes).toBeGreaterThan(100_000_000)
    }
  })

  it('handles cold unauthenticated state without invoking interactive login', async () => {
    const h = makeHarness({
      onRequest: method => {
        if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'grok.com', name: 'Grok' }], _meta: { modelState: SAMPLE_MODELS } }
        if (method === '_x.ai/auth/info') return { methodId: null, email: null }
        throw new AcpError(-32601, 'unexpected')
      }
    })
    const account = h.grok.add({ label: 'SuperGrok', letter: 'X', color: '#4E5D6C' })
    expect(account.provider).toBe('grok')
    expect(isApiAccount(account)).toBe(false)
    await expect(h.grok.refresh(account.id)).rejects.toThrow('Connecte ton compte Grok')
    expect(h.calls.some(c => c.method === 'authenticate')).toBe(false)
    expect(h.getLastConnect().noBrowser).toBe(true)
    expect(h.store.account(account.id)?.loggedIn).toBe(false)
  })

  it('runs OAuth device-code sign-in, surfaces verification code while pending, and rejects duplicate emails', async () => {
    let resolveAuth!: () => void
    let authCalls = 0
    const h = makeHarness({
      onRequest: async method => {
        if (method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'grok.com', name: 'Grok' }], _meta: { modelState: SAMPLE_MODELS } }
        if (method === 'authenticate') {
          authCalls++
          if (authCalls === 1) return new Promise<object>(r => { resolveAuth = () => r({}) })
          return {}
        }
        if (method === '_x.ai/auth/get_url') {
          return { auth_url: 'https://accounts.x.ai/oauth2/device?user_code=ABCD-1234', short_code: null, mode: 'device' }
        }
        if (method === '_x.ai/auth/info') return { methodId: 'grok.com', email: 'user@example.com', teamName: 'Personal' }
        if (method === '_x.ai/models/list') return { result: SAMPLE_MODELS }
        if (method === '_x.ai/auth/logout') return { ok: true }
        return {}
      }
    })
    const first = h.grok.add({ label: 'Grok Main', letter: 'G', color: '#4E5D6C' })
    const loginPromise = h.grok.login(first.id)
    // Wait until _x.ai/auth/get_url poll publishes the non-secret verification code
    for (let i = 0; i < 30 && !h.store.account(first.id)?.loginCode; i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    expect(h.store.account(first.id)?.loginPending).toBe(true)
    expect(h.store.account(first.id)?.loginCode).toBe('ABCD-1234')
    expect(h.store.account(first.id)?.loginUrl).toBe('https://accounts.x.ai/oauth2/device?user_code=ABCD-1234')

    resolveAuth()
    await loginPromise
    const signed = h.store.account(first.id)!
    expect(signed.loggedIn).toBe(true)
    expect(signed.loginPending).toBe(false)
    expect(signed.loginCode).toBeUndefined()
    expect(signed.email).toBe('user@example.com')
    expect(signed.defaultModel).toBe('grok-4.6')
    expect(signed.models?.map(m => m.value)).toEqual(['grok-4.6', 'grok-4.5'])

    // Duplicate Grok account with the same email is rejected and logged out cleanly
    const second = h.grok.add({ label: 'Grok Two', letter: 'X', color: '#4E5D6C' })
    await expect(h.grok.login(second.id)).rejects.toThrow('déjà connecté')
    expect(h.calls.some(c => c.method === '_x.ai/auth/logout')).toBe(true)
    expect(h.store.account(second.id)?.loggedIn).toBe(false)
  })

  it('streams replies, thoughts, tools (redacting vault passwords), plans, usage, and enforces connector guard in bypass mode', async () => {
    const permissionReplies: any[] = []
    let heldPermissionPromise: Promise<unknown> | undefined
    const h = makeHarness({
      onRequest: async (method, params, handlers) => {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, close: {} },
              promptCapabilities: { image: true, embeddedContext: true }
            },
            authMethods: [{ id: 'grok.com' }],
            _meta: { modelState: SAMPLE_MODELS }
          }
        }
        if (method === 'session/new') {
          expect(params.mcpServers[0].name).toBe('relais_browser')
          expect(params._meta.rules).toContain('relais_browser')
          // With guardConnectors on, yoloMode MUST stay false even in bypassPermissions
          expect(params._meta.yoloMode).toBe(false)
          return {
            sessionId: 'grok-sess-1',
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'grok-4.6', options: [{ value: 'grok-4.6', name: 'Grok 4.6' }, { value: 'grok-4.5', name: 'Grok 4.5' }] },
              { id: 'reasoning_effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'xhigh', name: 'Extra High' }, { value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] }
            ]
          }
        }
        if (method === 'session/set_config_option') {
          // Verify plain string value matching real grok 1.0.117 wire format
          expect(typeof params.value).toBe('string')
          return {
            configOptions: [
              { id: 'model', category: 'model', currentValue: params.configId === 'model' ? params.value : 'grok-4.6', options: [{ value: 'grok-4.6', name: 'Grok 4.6' }, { value: 'grok-4.5', name: 'Grok 4.5' }] },
              { id: 'reasoning_effort', category: 'thought_level', currentValue: params.configId === 'reasoning_effort' ? params.value : 'high', options: [{ value: 'xhigh', name: 'Extra High' }, { value: 'high', name: 'High' }, { value: 'low', name: 'Low' }] }
            ]
          }
        }
        if (method === 'session/prompt') {
          handlers.update?.({ sessionId: 'grok-sess-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning…' } } })
          handlers.update?.({ sessionId: 'grok-sess-1', update: { sessionUpdate: 'plan', entries: [{ content: 'Check files', status: 'completed' }, { content: 'Reply', status: 'in_progress' }] } })
          handlers.update?.({
            sessionId: 'grok-sess-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-1',
              title: 'Save login',
              status: 'completed',
              rawInput: { site: 'example.com', vault_password: 'super-secret-password' }
            }
          })
          // 1. Unguarded tool in bypassPermissions -> auto-allowed with allow_once
          const autoReply = await handlers.permission?.({
            sessionId: 'grok-sess-1',
            toolCall: { name: 'run_terminal_command', title: 'Run tests' },
            options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }]
          })
          permissionReplies.push(autoReply)

          // 2. Guarded connector action in bypassPermissions -> MUST wait for user approval
          heldPermissionPromise = handlers.permission?.({
            sessionId: 'grok-sess-1',
            toolCall: { name: 'mcp__slack__send_message', title: 'Post Slack message', rawInput: { channel: '#general' } },
            options: [{ optionId: 'send-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'deny-send', name: 'Reject', kind: 'reject_once' }]
          })
          const guardedReply = await heldPermissionPromise
          permissionReplies.push(guardedReply)

          handlers.update?.({ sessionId: 'grok-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All done!' } } })
          return { stopReason: 'end_turn', model: 'grok-4.6', usage: { inputTokens: 1000, outputTokens: 200, cachedReadTokens: 300, totalTokens: 1200 } }
        }
        return {}
      }
    }, { guardConnectors: true })

    const account = h.grok.add({ label: 'SuperGrok', letter: 'G', color: '#4E5D6C' })
    h.store.patchAccount(account.id, {
      loggedIn: true,
      defaultModel: 'grok-4.6',
      models: [{ value: 'grok-4.6', label: 'Grok 4.6', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }]
    })

    const startPromise = h.grok.startSession(
      { cwd: h.cwd, accountId: account.id, model: 'grok-4.6', effort: 'xhigh', permissionMode: 'bypassPermissions' },
      'Run checks',
      [],
      []
    )
    const id = await startPromise

    // Wait for guarded connector permission card to appear
    for (let i = 0; i < 40 && !h.grok.hasPendingRequests(id); i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    const pending = h.grok.pendingRequests(id)
    expect(pending).toHaveLength(1)
    expect(pending[0].provider).toBe('grok')
    expect(pending[0].description).toBe('Post Slack message')
    // Auto-allowed unguarded command already resolved
    expect(permissionReplies[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })

    // User approves guarded connector action
    h.grok.respond(id, pending[0].requestId, { behavior: 'allow', updatedInput: { optionId: 'send-once' } })
    for (let i = 0; i < 40 && h.grok.busyIds().length > 0; i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    expect(permissionReplies[1]).toEqual({ outcome: { outcome: 'selected', optionId: 'send-once' } })

    const snap = await h.grok.snapshot(id)
    expect(snap.status).toBe('idle')
    expect(snap.items.some(item => item.kind === 'text' && item.text === 'All done!')).toBe(true)
    expect(snap.items.some(item => item.kind === 'thinking' && item.text === 'Planning…')).toBe(true)
    expect(snap.items.some(item => item.kind === 'plan')).toBe(true)
    // Vault password was redacted from tool input
    expect(JSON.stringify(snap.items)).not.toContain('super-secret-password')
    // Session id persisted for resume
    expect(h.store.session(id).grokSessionId).toBe('grok-sess-1')
    // Reasoning effort was configured via string value
    expect(h.calls.some(c => c.method === 'session/set_config_option' && c.params.configId === 'reasoning_effort' && c.params.value === 'xhigh')).toBe(true)
    await h.grok.shutdown()
  })

  it('validates xAI API keys, stores them encrypted in Keychain vault, isolates GROK_HOME, and sets isApiAccount=true', async () => {
    const dir = tempDir('apex-grok-api-')
    const store = new Store(dir)
    const vault = new ApiKeyVault(dir, fakeStorage, 'grok')
    const fetcher = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === 'https://api.x.ai/v1/api-key') {
        return new Response(JSON.stringify({ api_key_id: 'k1', name: 'Prod', api_key_blocked: false, api_key_disabled: false, team_blocked: false }))
      }
      if (url === 'https://api.x.ai/v1/models') {
        return new Response(JSON.stringify({ data: [{ id: 'grok-4.6' }, { id: 'grok-4.5' }, { id: 'grok-2-image-1212' }] }))
      }
      return new Response(null, { status: 404 })
    })
    const service = new GrokApiAccounts({ store, vault, changed: () => {}, fetch: fetcher })

    await expect(service.create({ label: 'Bad', letter: 'X', color: '#64748B', apiKey: 'sk-not-xai' })).rejects.toThrow('xai-')

    const account = await service.create({ label: 'xAI Prod', letter: 'X', color: '#64748B', apiKey: 'xai-fixture-secret-key-9999' })
    expect(account.provider).toBe('grok-api')
    expect(isApiAccount(account)).toBe(true)
    expect(account.models?.map(m => m.value)).toEqual(['grok-4.6', 'grok-4.5'])
    expect(service.credential(account.id)).toBe('xai-fixture-secret-key-9999')
    // Vault file is encrypted (never raw plaintext key) and 0600
    expect(statSync(vault.file).mode & 0o777).toBe(0o600)
    // State never contains the API key
    store.flush()
    expect(readFileSync(store.file, 'utf8')).not.toContain('xai-fixture-secret-key-9999')
    // Isolated GROK_HOME pins preferred_method = "api_key"
    const configToml = readFileSync(join(grokProfileDir(dir, account.id), 'config.toml'), 'utf8')
    expect(configToml).toContain('preferred_method = "api_key"')

    // Blocked key is rejected without overwriting stored key
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ api_key_blocked: true, api_key_disabled: false, team_blocked: false })))
    await expect(service.setKey(account.id, 'xai-blocked-key-000000')).rejects.toThrow('désactivée ou bloquée')
    expect(service.credential(account.id)).toBe('xai-fixture-secret-key-9999')

    // Removal cleans up key and isolated profile dir
    const profilePath = grokProfileDir(dir, account.id)
    service.remove(account.id)
    expect(existsSync(profilePath)).toBe(false)
    expect(() => vault.get(account.id)).toThrow()
  })

  it('isolates Grok env vars across providers and scrubs secrets', async () => {
    const prev = { XAI_API_KEY: process.env.XAI_API_KEY, GROK_HOME: process.env.GROK_HOME, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, OPENAI_API_KEY: process.env.OPENAI_API_KEY }
    process.env.XAI_API_KEY = 'xai-ambient-leak'
    process.env.GROK_HOME = '/tmp/ambient-grok'
    process.env.ANTHROPIC_API_KEY = 'sk-ant-ambient'
    process.env.OPENAI_API_KEY = 'sk-openai-ambient'
    try {
      const oauthEnv = await grokEnv('/tmp/isolated-oauth')
      expect(oauthEnv.GROK_HOME).toBe('/tmp/isolated-oauth')
      expect(oauthEnv.GROK_DISABLE_AUTOUPDATER).toBe('1')
      expect(oauthEnv.GROK_DISABLE_API_KEY_AUTH).toBe('1')
      expect(oauthEnv.XAI_API_KEY).toBeUndefined()
      expect(oauthEnv.ANTHROPIC_API_KEY).toBeUndefined()
      expect(oauthEnv.OPENAI_API_KEY).toBeUndefined()

      const apiEnv = await grokEnv('/tmp/isolated-api', { apiKey: 'xai-explicit-key' })
      expect(apiEnv.XAI_API_KEY).toBe('xai-explicit-key')
      expect(apiEnv.GROK_DISABLE_API_KEY_AUTH).toBeUndefined()
      expect(apiEnv.ANTHROPIC_API_KEY).toBeUndefined()

      const claude = await childEnv(null)
      expect(claude.XAI_API_KEY).toBeUndefined()
      expect(claude.GROK_HOME).toBeUndefined()

      const codex = await codexEnv(null)
      expect(codex.XAI_API_KEY).toBeUndefined()
      expect(codex.GROK_HOME).toBeUndefined()
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }

    expect(scrubSecret('Request failed with xai-secret-12345 in header', 'xai-secret-12345')).toBe('Request failed with [REDACTED] in header')
    expect(grokArgs('bypassPermissions', true)).toEqual(['agent', '--no-leader', 'stdio'])
    expect(grokArgs('bypassPermissions', false)).toEqual(['agent', '--no-leader', '--always-approve', 'stdio'])

    // Profile config removes auth.json for apiKeyMode and strips preferred_method for OAuth mode
    const dir = tempDir('apex-grok-prof-')
    const apiDir = ensureGrokProfile(dir, 'gr-11111111-1111-4111-8111-111111111111', true)
    writeFileSync(join(apiDir, 'auth.json'), '{}')
    ensureGrokProfile(dir, 'gr-11111111-1111-4111-8111-111111111111', true)
    expect(existsSync(join(apiDir, 'auth.json'))).toBe(false)
    expect(readFileSync(join(apiDir, 'config.toml'), 'utf8')).toContain('preferred_method = "api_key"')
  })

  it('validates login URLs, models, modes, and token usage cleanly', () => {
    expect(grokLoginUrl({ auth_url: 'https://accounts.x.ai/oauth2/device?user_code=bv9c-d9tw', mode: 'device' })).toEqual({
      url: 'https://accounts.x.ai/oauth2/device?user_code=bv9c-d9tw',
      code: 'BV9C-D9TW',
      mode: 'device'
    })
    // Untrusted origin is rejected
    expect(grokLoginUrl({ auth_url: 'https://evil.example/oauth2/device?user_code=AAAA-BBBB' })).toEqual({ url: undefined, code: undefined, mode: undefined })
    expect(parseGrokAcpModels(SAMPLE_MODELS).models.map(m => m.value)).toEqual(['grok-4.6', 'grok-4.5'])
    expect(parseGrokApiModels({ data: [{ id: 'grok-4.5' }, { id: 'grok-4.6' }, { id: 'grok-2-vision-image' }] }).map(m => m.value)).toEqual(['grok-4.6', 'grok-4.5'])
    expect(providerMode('grok', 'auto')).toBe('auto')
    expect(providerMode('grok', 'bypassPermissions')).toBe('bypassPermissions')
    expect(providerMode('grok', 'acceptEdits')).toBe('default')
    expect(providerMode('grok-api', 'plan')).toBe('default')
    expect(grokTokens({ inputTokens: 1000, outputTokens: 250, cachedReadTokens: 200, totalTokens: 1250 }, 'grok-4.6')).toMatchObject({
      input: 800,
      output: 250,
      cacheRead: 200,
      total: 1250,
      byModel: { 'grok-4.6': { input: 800, output: 250, cacheRead: 200, cacheWrite: 0, total: 1250 } }
    })
  })
})

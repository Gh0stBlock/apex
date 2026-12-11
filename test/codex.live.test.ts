// Explicit opt-in only: uses the user's existing official logins for a short end-to-end relay.
// No login token is read or copied. Tests use an isolated Relais state and archive their Codex threads.
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Accounts } from '../src/main/accounts'
import { Catalog } from '../src/main/catalog'
import { CodexAccounts } from '../src/main/codexAccounts'
import { CodexSessions } from '../src/main/codexSessions'
import { Engines } from '../src/main/engines'
import { ConversationJournal } from '../src/main/journal'
import { SessionManager } from '../src/main/sessions'
import { Store } from '../src/main/store'
import { usageLimited, type RelaisEvent } from '../src/shared/types'

describe.skipIf(process.env.RELAIS_LIVE_SMOKE !== '1')('Official Codex / Claude live smoke', () => {
  it('uses the official ChatGPT login, reads models and changes OpenAI model in one conversation', async () => {
    const dir = mkdtempSync(join((process.env.TMPDIR ?? '/tmp'), 'relais-codex-live-'))
    const store = new Store(dir)
    const accounts = new CodexAccounts({ store, changed: () => undefined, openLogin: async () => undefined })
    const events: RelaisEvent[] = []
    const sessions = new CodexSessions({ store, accounts, changed: () => undefined, emit: (e) => events.push(e), notify: () => undefined })
    let threadId: string | undefined
    const wait = async (after: number) => {
      for (let i = 0; i < 900; i++) {
        const done = events.slice(after).find((e) => e.type === 'session' && e.event.type === 'turn-done')
        if (done?.type === 'session' && done.event.type === 'turn-done') { expect(done.event.isError).toBe(false); return }
        await new Promise((r) => setTimeout(r, 100))
      }
      throw new Error('Codex response timeout')
    }
    try {
      await accounts.bootstrap()
      const a = store.account('codex-cli')!
      expect(a.loggedIn).toBe(true)
      expect(a.models!.length).toBeGreaterThan(1)
      const fresh = accounts.create({ label: 'OAuth smoke', color: '#000', letter: 'T' })
      await accounts.login(fresh.id)
      await accounts.cancelLogin(fresh.id)
      expect(store.account(fresh.id)?.loginPending).toBe(false)
      const primary = a.models!.find((m) => m.value === a.defaultModel)!
      const next = a.models!.find((m) => /luna/.test(m.value) && m.value !== primary.value) ?? a.models!.find((m) => m.value !== primary.value)!
      let start = events.length
      const id = await sessions.startSession({ cwd: dir, accountId: a.id, model: primary.value, effort: primary.efforts![0], permissionMode: 'bypassPermissions' }, 'Remember the code RELAIS-731. Reply only with this code. No tools.', [])
      threadId = store.session(id).threadId
      await wait(start)
      await sessions.update(id, { model: next.value, effort: next.efforts![0] })
      start = events.length
      await sessions.send(id, 'What was the code? Reply with it only. No tools.')
      await wait(start)
      const snapshot = await sessions.snapshot(id)
      expect(snapshot.items.filter((i) => i.kind === 'user')).toHaveLength(2)
      expect(snapshot.items.filter((i) => i.kind === 'text').at(-1)).toMatchObject({ text: expect.stringContaining('RELAIS-731') })
      expect(store.session(id).threadId).toBe(threadId)
      console.log('LIVE OK: official ChatGPT OAuth start/cancel, models/quotas, streaming, two OpenAI models in the same thread, history preserved')
    } finally {
      if (threadId) await (await accounts.server('codex-cli')).call('thread/archive', { threadId }).catch(() => undefined)
      await sessions.shutdown()
      store.flush()
    }
  }, 180000)

  it.skipIf(process.env.RELAIS_LIVE_RELAY !== '1')('relays Codex → Claude → Codex (requires a Claude account with available quota)', async (context) => {
    const parent = (process.env.TMPDIR ?? '/tmp')
    const dir = mkdtempSync(join(parent, 'relais-live-'))
    process.env.RELAIS_DATA_DIR = dir
    const store = new Store(dir)
    const journal = new ConversationJournal(join(dir, 'conversations'))
    const events: RelaisEvent[] = []
    const emit = (e: RelaisEvent): void => {
      events.push(e)
      if (e.type === 'session' && e.event.type === 'items' && journal.has(e.sessionId)) journal.append(e.sessionId, e.event.patches)
    }
    const accounts = new Accounts(store, () => undefined)
    let loginUrl = ''
    const cxAccounts = new CodexAccounts({ store, changed: () => undefined, openLogin: async (u) => { loginUrl = u } })
    accounts.codex = cxAccounts
    const catalog: Catalog = new Catalog({ store, accountForUuid: () => 'cli', accountExists: (id) => !!store.account(id), defaultAccountId: () => 'cli', statusOf: (id) => claude.statusOf(id), isHeld: () => false })
    const claude: SessionManager = new SessionManager({ store, accounts, catalog, emit, catalogChanged: () => undefined, notify: () => undefined, shouldNotify: () => false })
    const codex = new CodexSessions({ store, accounts: cxAccounts, changed: () => undefined, emit, notify: () => undefined })
    const router = new Engines({ store, accounts, catalog, claude, codex, journal, emit, changed: () => undefined })
    const threads: string[] = []
    const waitDone = async (after: number): Promise<void> => {
      const start = Date.now()
      while (!events.slice(after).some((e) => e.type === 'session' && e.event.type === 'turn-done')) {
        if (Date.now() - start > 90000) throw new Error('No turn completion in 90s')
        await new Promise((r) => setTimeout(r, 100))
      }
      const failure = events.slice(after).find((e) => e.type === 'session' && e.event.type === 'turn-done' && e.event.isError)
      expect(failure).toBeUndefined()
    }
    try {
      await accounts.bootstrap()
      const claudeId = process.env.RELAIS_SMOKE_CLAUDE_PROFILE ? 'claude-test' : 'cli'
      if (process.env.RELAIS_SMOKE_CLAUDE_PROFILE) {
        store.state.accounts.push({ id: claudeId, label: 'Claude smoke', letter: 'N', color: '#000', kind: 'cli', configDir: process.env.RELAIS_SMOKE_CLAUDE_PROFILE, loggedIn: true })
        await accounts.check(claudeId)
      }
      await cxAccounts.bootstrap()
      const a = store.account('codex-cli')!
      expect(a?.loggedIn).toBe(true)
      expect(a.models!.length).toBeGreaterThan(0)
      const model = a.defaultModel!
      const effort = a.models!.find((m) => m.value === model)!.efforts![0]
      const fresh = cxAccounts.create({ label: 'OAuth smoke', color: '#000', letter: 'T' })
      await cxAccounts.login(fresh.id)
      expect(loginUrl).toMatch(/^https:\/\/auth\.openai\.com\//)
      await cxAccounts.cancelLogin(fresh.id)
      expect(store.account(fresh.id)?.loginPending).toBe(false)
      await accounts.refreshUsage(claudeId)
      if (usageLimited(store.account(claudeId)?.usage)) { console.log('Live relay skipped: Claude quota unavailable'); context.skip(); return }
      let marker = events.length
      const id = await router.start({ cwd: dir, accountId: a.id, model, effort, permissionMode: 'bypassPermissions' }, 'Remember this exact code: RELAIS-731. Reply only with RELAIS-731. Do not use tools or read files.', [])
      await waitDone(marker)
      threads.push(store.session(id).threadId!)
      await router.update(id, { accountId: claudeId, model: 'haiku', effort: 'low' })
      marker = events.length
      await router.send(id, 'What exact code did I give earlier? Reply with the code only. Do not use tools or read files.', [])
      await waitDone(marker)
      expect(journal.read(id).filter((i) => i.kind === 'text').at(-1)).toMatchObject({ text: expect.stringContaining('RELAIS-731') })
      await router.update(id, { accountId: a.id, model, effort })
      marker = events.length
      await router.send(id, 'Which code have we been discussing? Reply with the code only. Do not use tools or read files.', [])
      await waitDone(marker)
      threads.push(store.session(id).threadId!)
      const snapshot = await router.snapshot(id)
      expect(snapshot.items.filter((i) => i.kind === 'text').at(-1)).toMatchObject({ text: expect.stringContaining('RELAIS-731') })
      expect(snapshot.items.filter((i) => i.kind === 'user')).toHaveLength(3)
      expect(snapshot.items.filter((i) => i.kind === 'user').some((i) => i.kind === 'user' && i.text.includes('<relais_handover>'))).toBe(false)
      expect(new ConversationJournal(join(dir, 'conversations')).read(id).filter((i) => i.kind === 'user')).toHaveLength(3)
      console.log('LIVE OK: official OAuth start/cancel, account/model/usage, Codex → Claude → Codex, persistent unified history')
    } finally {
      const server = await cxAccounts.server('codex-cli').catch(() => null)
      for (const id of threads) await server?.call('thread/archive', { threadId: id }).catch(() => undefined)
      accounts.dispose()
      await Promise.all([claude.shutdown(), codex.shutdown()])
      store.flush()
    }
  }, 240000)
})

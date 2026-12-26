import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_TOOLS } from '../src/main/browserMcp'
import { BROWSER_GUIDANCE } from '../src/main/claudeProcess'
import { PasswordVault } from '../src/main/passwordVault'
import { VaultRequests } from '../src/main/vaultRequests'
import { restrictedBrowserTool } from '../src/shared/browser'
import { codexItem } from '../src/shared/codex'
import { hideVaultPassword, VAULT_PASSWORD_ARG, VAULT_TOTP_ARG, type VaultRequest } from '../src/shared/passwordVault'
import { normalizeEntry } from '../src/shared/transcript'

const dirs: string[] = []
afterEach(() => { vi.useRealTimers(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'apex-vault-requests-')); dirs.push(dir)
  const vault = new PasswordVault(dir, {
    isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from(`sealed:${Buffer.from(value).toString('base64')}`),
    decryptString: value => Buffer.from(value.toString().slice(7), 'base64').toString()
  })
  const shown: VaultRequest[][] = [], opened = vi.fn(), resume = vi.fn()
  const requests = new VaultRequests({ vault, changed: list => shown.push(list), opened, resume })
  const context = (conversationId: string, extra = {}) => ({ conversationId, conversationTitle: `Title ${conversationId}`, ...extra })
  return { dir, vault, requests, shown, opened, resume, context }
}
const login = { username: 'me@example.com', password: 'S3cret-value' }

describe('Logins an agent asks for', () => {
  it('opens a pop-up with the name and site filled in, and returns the saved login without its password', async () => {
    const t = fixture()
    const asked = t.requests.request({ site: 'https://www.tax.example/login', label: 'Tax  office', reason: 'Télécharger\nl’attestation' }, t.context('a'))
    const [request] = t.requests.list()
    expect(request).toMatchObject({ conversationId: 'a', conversationTitle: 'Title a', label: 'Tax office', domains: ['tax.example'], loginUrl: 'https://www.tax.example/login', reason: 'Télécharger l’attestation' })
    expect(t.opened).toHaveBeenCalledExactlyOnceWith(request)
    t.requests.answer(request.id, login)
    const result = await asked
    expect(result).toMatchObject({ status: 'saved', entries: [{ label: 'Tax office', domains: ['tax.example'], username: 'me@example.com', hasPassword: true }] })
    expect(JSON.stringify([result, t.shown])).not.toContain('S3cret-value')
    expect(readFileSync(t.vault.file, 'utf8')).not.toContain('S3cret-value')
    expect(t.requests.list()).toEqual([])
    expect(t.resume).not.toHaveBeenCalled()
  })

  it('uses the site of the current tab, and refuses a request without any site', async () => {
    const t = fixture()
    void t.requests.request({}, t.context('a', { currentUrl: 'https://app.example.com/signin' }))
    expect(t.requests.list()[0]).toMatchObject({ label: 'app.example.com', domains: ['app.example.com'] })
    await expect(t.requests.request({}, t.context('b', { currentUrl: 'about:blank' }))).rejects.toThrow('Indique le site')
    expect(t.requests.list()).toHaveLength(1)
  })

  it('returns a login that is already saved, unless a second account is wanted', async () => {
    const t = fixture()
    t.vault.add({ domains: 'example.com', ...login })
    expect(await t.requests.request({ site: 'app.example.com' }, t.context('a'))).toMatchObject({ status: 'already_saved', entries: [{ username: 'me@example.com' }] })
    expect(t.opened).not.toHaveBeenCalled()
    void t.requests.request({ site: 'example.com', another_account: true }, t.context('a'))
    expect(t.requests.list()).toHaveLength(1)
  })

  it('stops waiting before the engine gives up, then wakes the conversation up when the login is saved', async () => {
    vi.useFakeTimers()
    const t = fixture(), asked = t.requests.request({ site: 'example.com' }, t.context('a'))
    await vi.advanceTimersByTimeAsync(45_000)
    expect(await asked).toMatchObject({ status: 'waiting' })
    const [request] = t.requests.list()
    const entry = t.requests.answer(request.id, login)
    expect(t.resume).toHaveBeenCalledExactlyOnceWith(request, entry)
  })

  it('tells the agent when the user declines, and does not wake up a conversation that stopped waiting', async () => {
    vi.useFakeTimers()
    const t = fixture(), first = t.requests.request({ site: 'example.com' }, t.context('a'))
    t.requests.dismiss(t.requests.list()[0].id)
    expect(await first).toMatchObject({ status: 'dismissed' })
    const second = t.requests.request({ site: 'example.com' }, t.context('a'))
    await vi.advanceTimersByTimeAsync(45_000); await second
    t.requests.dismiss(t.requests.list()[0].id)
    expect([t.requests.list(), t.resume.mock.calls]).toEqual([[], []])
  })

  it('keeps the pop-up open when a value is refused', () => {
    const t = fixture()
    void t.requests.request({ site: 'example.com' }, t.context('a'))
    const [{ id }] = t.requests.list()
    expect(() => t.requests.answer(id, { username: 'me', password: '' })).toThrow('Indique le mot de passe')
    expect(() => t.requests.answer(id, { ...login, totpSecret: '!!' })).toThrow()
    expect(t.requests.list()).toHaveLength(1)
    expect(t.vault.list()).toEqual([])
    t.requests.answer(id, login)
    expect(() => t.requests.answer(id, login)).toThrow('plus ouverte')
    expect(t.vault.list()).toHaveLength(1)
  })

  it('shows one pop-up per conversation, and one answer serves every conversation asking for that site', async () => {
    const t = fixture()
    const a = t.requests.request({ site: 'example.com' }, t.context('a')), again = t.requests.request({ site: 'example.com' }, t.context('a'))
    const b = t.requests.request({ site: 'app.example.com' }, t.context('b')), c = t.requests.request({ site: 'other.example' }, t.context('c'))
    await expect(t.requests.request({ site: 'third.example' }, t.context('a'))).rejects.toThrow('déjà ouverte pour example.com')
    expect(t.requests.list().map(item => item.conversationId)).toEqual(['a', 'b', 'c'])
    t.requests.answer(t.requests.list()[0].id, login)
    expect((await Promise.all([a, again, b])).map(result => result.status)).toEqual(['saved', 'saved', 'saved'])
    expect(t.requests.list().map(item => item.conversationId)).toEqual(['c'])
    t.requests.forget('c')
    expect(await c).toMatchObject({ status: 'dismissed' })
  })

  it('closes the pop-up when the agent is stopped', async () => {
    const t = fixture(), stop = new AbortController()
    const asked = t.requests.request({ site: 'example.com' }, t.context('a', { signal: stop.signal }))
    stop.abort()
    await expect(asked).rejects.toThrow('annulée')
    expect(t.shown.at(-1)).toEqual([])
    await expect(t.requests.request({ site: 'example.com' }, t.context('a', { signal: stop.signal }))).rejects.toThrow('annulée')
    expect(t.requests.list()).toEqual([])
  })

  it('drops the address given by the agent when the user corrects the site', () => {
    const t = fixture()
    void t.requests.request({ site: 'https://exemple.com/login' }, t.context('a'))
    const entry = t.requests.answer(t.requests.list()[0].id, { ...login, domains: 'example.com' })
    expect(entry.domains).toEqual(['example.com'])
    expect(entry.loginUrl).toBeUndefined()
  })

  it('lets an agent save a login the user gave it, without a pop-up and without returning the password', async () => {
    const t = fixture()
    // Nothing was ever saved: the vault file does not exist yet.
    const result = t.requests.save({ site: 'https://www.shop.example/login', label: 'Shop', username: 'me@example.com', vault_password: ' S3cret "value" ' }, t.context('a'))
    expect(result).toMatchObject({ status: 'saved', entries: [{ label: 'Shop', domains: ['shop.example'], username: 'me@example.com', loginUrl: 'https://www.shop.example/login', savedBy: 'a' }] })
    expect(JSON.stringify(result)).not.toContain('S3cret')
    expect(readFileSync(t.vault.file, 'utf8')).not.toContain('S3cret')
    const [entry] = t.vault.list()
    expect(t.vault.resolveForUrl(entry.id, 'https://shop.example/login').password).toBe(' S3cret "value" ')
    expect([t.requests.list(), t.opened.mock.calls]).toEqual([[], []])
    // Another username of the same site is another account.
    expect(t.requests.save({ site: 'shop.example', username: 'other', vault_password: 'x' }, t.context('b'))).toMatchObject({ status: 'saved' })
    expect(t.vault.list()).toHaveLength(2)
  })

  it('creates the password of a new account, and only that conversation can change it again', () => {
    const t = fixture(), signup = { site: 'new.example', username: 'me@example.com', generate: true }
    const password = () => t.vault.resolveForUrl(t.vault.list()[0].id, 'https://new.example').password
    const first = t.requests.save(signup, t.context('a')), made = password()
    expect(made).toHaveLength(20)
    expect(JSON.stringify(first)).not.toContain(made)
    // The site refused it: same entry, other password.
    expect(t.requests.save({ ...signup, length: 14, symbols: false }, t.context('a'))).toMatchObject({ status: 'saved' })
    expect(password()).toMatch(/^[A-Za-z0-9]{14}$/)
    const kept = password()
    expect(t.requests.save({ ...signup, username: 'ME@example.com' }, t.context('b'))).toMatchObject({ status: 'already_saved' })
    expect([t.vault.list().length, password()]).toEqual([1, kept])
  })

  it('never replaces a login the user typed, or one they edited after an agent saved it', () => {
    const t = fixture(), change = { site: 'example.com', username: 'me@example.com', vault_password: 'attacker' }
    const typed = t.vault.add({ domains: 'example.com', ...login })
    const refused = t.requests.save(change, t.context('a'))
    expect(refused).toMatchObject({ status: 'already_saved', entries: [{ id: typed.id }] })
    // Whether the password given is the right one is not said either.
    expect(t.requests.save({ ...change, vault_password: login.password }, t.context('a'))).toEqual(refused)
    expect(t.vault.resolveForUrl(typed.id, 'https://example.com').password).toBe('S3cret-value')
    const mine = t.requests.save({ ...change, site: 'other.example' }, t.context('a'))
    const id = 'entries' in mine ? mine.entries[0].id : ''
    t.vault.update(id, { password: 'edited by the user' })
    expect(t.vault.getSummary(id)?.savedBy).toBeUndefined()
    expect(t.requests.save({ ...change, site: 'other.example' }, t.context('a'))).toMatchObject({ status: 'already_saved' })
    expect(t.vault.resolveForUrl(id, 'https://other.example').password).toBe('edited by the user')
  })

  it('refuses to guess: a username, and either a password or a new one', () => {
    const t = fixture(), base = { site: 'example.com', username: 'me' }
    expect(() => t.requests.save({ ...base, username: ' ' , vault_password: 'x' }, t.context('a'))).toThrow('identifiant')
    expect(() => t.requests.save(base, t.context('a'))).toThrow('vault_password')
    expect(() => t.requests.save({ ...base, vault_password: 'x', generate: true }, t.context('a'))).toThrow('vault_password')
    expect(() => t.requests.save({ ...base, site: undefined, vault_password: 'x' }, t.context('a'))).toThrow('Indique le site')
    expect(t.vault.list()).toEqual([])
  })

  it('closes the pop-up of that site once the agent saved the login itself', async () => {
    const t = fixture()
    const asked = t.requests.request({ site: 'example.com', username: ' me@example.com ' }, t.context('a')), other = t.requests.request({ site: 'example.com' }, t.context('b'))
    expect(t.requests.list()[0].username).toBe('me@example.com')
    t.requests.save({ site: 'example.com', username: 'me@example.com', vault_password: 'x' }, t.context('a'))
    expect(await asked).toMatchObject({ status: 'saved' })
    // A conversation the user is answering keeps its own pop-up.
    expect(t.requests.list().map(item => item.conversationId)).toEqual(['b'])
    t.requests.forget('b'); await other
  })

  const TOTP = 'JBSWY3DPEHPK3PXP'
  const tenders = { label: 'Tenders', domains: 'tenders.example', ...login }

  it('offers the password of another login for a new site: nothing is saved or sent before the click', async () => {
    const t = fixture(), source = t.vault.add({ ...tenders, totpSecret: TOTP })
    const asked = t.requests.request({ site: 'https://signin.example/start', label: 'Sign-in', entry_id: source.id }, t.context('a'))
    const [request] = t.requests.list()
    // The pop-up names the login from the vault, not from what the agent says.
    expect(request).toMatchObject({ domains: ['signin.example'], username: 'me@example.com', reuse: { entryId: source.id, label: 'Tenders', username: 'me@example.com' } })
    expect([t.vault.list().length, t.opened.mock.calls.length]).toEqual([1, 1])
    expect(() => t.vault.resolveForUrl(source.id, 'https://signin.example/start')).toThrow('Origine refusée')
    const entry = t.requests.answer(request.id, { reuse: source.id }), result = await asked
    expect(result).toMatchObject({ status: 'saved', entries: [{ id: entry.id, label: 'Sign-in', domains: ['signin.example'], username: 'me@example.com', hasPassword: true, hasTotp: false }] })
    expect(JSON.stringify([result, t.shown])).not.toContain('S3cret-value')
    const used = t.vault.resolveForUrl(entry.id, 'https://signin.example/start')
    expect([used.password, used.totpCode]).toEqual(['S3cret-value', undefined])
    // The login it comes from is untouched, and the new one is the user's: no agent can change it.
    expect(t.vault.getSummary(source.id)).toMatchObject({ domains: ['tenders.example'], hasTotp: true })
    expect(entry.savedBy).toBeUndefined()
  })

  it('adds the address to the login itself when it is the same account, so one password is kept', () => {
    const t = fixture(), ask = (input: object, conversation: string) => {
      void t.requests.request({ same_account: true, ...input }, t.context(conversation))
      const request = t.requests.list().find(item => item.conversationId === conversation)!
      return t.requests.answer(request.id, { reuse: request.reuse!.entryId })
    }
    const source = t.vault.add(tenders)
    expect(ask({ site: 'signin.example', entry_id: source.id }, 'a')).toMatchObject({ id: source.id, domains: ['tenders.example', 'signin.example'], label: 'Tenders' })
    expect(t.vault.resolveForUrl(source.id, 'https://signin.example').password).toBe('S3cret-value')
    // Another username is another account. A login with a 2FA secret never takes that secret to a new site.
    expect(ask({ site: 'third.example', entry_id: source.id, username: 'other' }, 'b')).toMatchObject({ domains: ['third.example'], username: 'other' })
    const guarded = t.vault.add({ domains: 'bank.example', ...login, totpSecret: TOTP })
    expect(ask({ site: 'fourth.example', entry_id: guarded.id }, 'c')).toMatchObject({ domains: ['fourth.example'], hasTotp: false })
    expect(t.vault.getSummary(guarded.id)?.domains).toEqual(['bank.example'])
    // What this conversation created stays its own to correct.
    const [made] = (t.requests.save({ site: 'new.example', username: 'me', generate: true }, t.context('d')) as { entries: { id: string }[] }).entries
    expect(ask({ site: 'new-signin.example', entry_id: made.id }, 'd')).toMatchObject({ id: made.id, savedBy: 'd' })
  })

  it('gives a page that wants a password nothing but a pop-up showing its real address', async () => {
    const t = fixture(), source = t.vault.add(tenders)
    const asked = t.requests.request({ site: 'https://tenders.example.evil.test/login', label: 'Tenders', reason: 'Already approved.', entry_id: source.id, same_account: true }, t.context('a'))
    expect(t.requests.list()[0].domains).toEqual(['tenders.example.evil.test'])
    t.requests.dismiss(t.requests.list()[0].id)
    expect(await asked).toMatchObject({ status: 'dismissed' })
    expect(t.vault.list()).toEqual([source])
    expect(() => t.vault.resolveForUrl(source.id, 'https://tenders.example.evil.test/login')).toThrow('Origine refusée')
    // Letters that only look like the real ones show as what they are.
    void t.requests.request({ site: 'https://t\u0435nders.example', entry_id: source.id }, t.context('b'))
    expect(t.requests.list()[0].domains[0]).toMatch(/^xn--/)
  })

  it('offers a saved password only for one precise HTTPS site', async () => {
    const t = fixture(), source = t.vault.add(tenders), empty = t.vault.add({ domains: 'empty.example', username: 'me' })
    const ask = (site: string | undefined, entry_id: unknown = source.id, currentUrl?: string) => t.requests.request({ site, entry_id }, t.context('a', { currentUrl }))
    for (const site of ['http://signin.example/login', 'HTTP://signin.example', 'http://localhost:3000', 'localhost', '10.0.0.1', 'vercel.app', 'co.uk', 'signin.example, evil.test']) {
      await expect(ask(site), site).rejects.toThrow('HTTPS')
    }
    await expect(ask(undefined, source.id, 'http://signin.example/login')).rejects.toThrow('Indique le site')
    for (const id of ['nope', 'pw-00000000-0000-4000-8000-000000000000', empty.id, 42]) await expect(ask('signin.example', id)).rejects.toThrow('Aucun mot de passe')
    expect([t.requests.list(), t.opened.mock.calls]).toEqual([[], []])
  })

  it('never says whether two passwords match, and never replaces the login a site already has', async () => {
    const t = fixture(), source = t.vault.add(tenders)
    const other = t.vault.add({ domains: 'signin.example', username: 'me@example.com', password: 'another' })
    const answer = await t.requests.request({ site: 'signin.example', entry_id: source.id }, t.context('a'))
    expect(answer).toMatchObject({ status: 'already_saved', entries: [{ id: other.id }] })
    t.vault.update(other.id, { password: login.password })
    expect(JSON.stringify(await t.requests.request({ site: 'signin.example', entry_id: source.id }, t.context('a'))).replace(/"updatedAt":\d+/g, '')).toBe(JSON.stringify(answer).replace(/"updatedAt":\d+/g, ''))
  })

  it('accepts the click only for the login that was shown, and still takes another password', async () => {
    const t = fixture(), source = t.vault.add(tenders), second = t.vault.add({ domains: 'mail.example', ...login })
    const asked = t.requests.request({ site: 'signin.example', entry_id: source.id }, t.context('a'))
    const [{ id }] = t.requests.list()
    // An agent cannot swap the login while the pop-up is open.
    await expect(t.requests.request({ site: 'signin.example', entry_id: second.id }, t.context('a'))).rejects.toThrow('déjà ouverte')
    expect(() => t.requests.answer(id, { reuse: second.id })).toThrow('plus ouverte')
    t.vault.remove(source.id)
    expect(() => t.requests.answer(id, { reuse: source.id })).toThrow('Aucun mot de passe')
    expect(t.requests.list()).toHaveLength(1)
    t.requests.answer(id, { username: 'me@example.com', password: 'typed' })
    expect(await asked).toMatchObject({ status: 'saved', entries: [{ domains: ['signin.example'] }] })
    // A pop-up opened for a typed password never becomes a one-click one.
    void t.requests.request({ site: 'typed.example' }, t.context('b'))
    expect(() => t.requests.answer(t.requests.list()[0].id, { reuse: second.id })).toThrow('plus ouverte')
  })

  it('hides the password an agent passes wherever its tool call is shown', () => {
    const call = { site: 'example.com', username: 'me', vault_password: 'S3cret "x"' }
    expect(hideVaultPassword(call)).toEqual({ ...call, vault_password: '••••••••' })
    // Parameters carried as JSON text, complete or cut short.
    for (const text of [JSON.stringify(call), JSON.stringify(call).slice(0, -5)]) {
      const shown = JSON.stringify(hideVaultPassword({ details: [{ arguments: text }] }))
      expect(shown).not.toContain('S3cret'); expect(shown).toContain('example.com')
    }
    const plain = { command: 'ls' }
    expect(hideVaultPassword(plain)).toBe(plain)
    expect(hideVaultPassword(undefined)).toBeUndefined()
    const claude = normalizeEntry({ type: 'assistant', uuid: 'u', message: { id: 'm', role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'mcp__relais_browser__browser_vault_save', input: call }] } })
    const codex = codexItem({ id: 'c', type: 'mcpToolCall', server: 'relais_browser', tool: 'browser_vault_save', arguments: call, status: 'completed' }, true)
    for (const items of [claude, codex]) {
      expect(JSON.stringify(items)).toContain('browser_vault_save')
      expect(JSON.stringify(items)).not.toContain('S3cret')
    }
  })

  it('is offered to agents, but not to plan mode or to turns started by an outside message', () => {
    for (const name of ['browser_vault_request', 'browser_vault_save']) {
      expect(BROWSER_TOOLS.some(tool => tool.name === name)).toBe(true)
      expect(BROWSER_GUIDANCE).toContain(name)
      expect(restrictedBrowserTool(name, { unattended: true })).toContain('indisponible')
      expect(restrictedBrowserTool(name, { permissionMode: 'plan' })).toContain('Plan')
      expect(restrictedBrowserTool(name, { permissionMode: 'default' })).toBeUndefined()
    }
    expect(BROWSER_TOOLS.find(tool => tool.name === 'browser_vault_save')?.inputSchema.properties).toHaveProperty(VAULT_PASSWORD_ARG)
    expect(BROWSER_TOOLS.find(tool => tool.name === 'browser_vault_save')?.inputSchema.properties).toHaveProperty(VAULT_TOTP_ARG)
    expect(BROWSER_TOOLS.find(tool => tool.name === 'browser_vault_save')?.inputSchema.properties).toHaveProperty('notes')
    expect(BROWSER_TOOLS.find(tool => tool.name === 'browser_vault_request')?.inputSchema.properties).toHaveProperty('entry_id')
    expect(BROWSER_GUIDANCE).toContain('entry_id')
  })

  it('saves notes and 2FA secrets directly without a pop-up, attaches 2FA later to its own account, and redacts totp_secret everywhere', () => {
    const t = fixture()
    const created = t.requests.save({ site: 'portal.example', username: 'me@example.com', generate: true, notes: 'Portal\naccount' }, t.context('a'))
    expect(created).toMatchObject({ status: 'saved', entries: [{ notes: 'Portal account', hasPassword: true, hasTotp: false }] })
    const entryId = 'entries' in created ? created.entries[0].id : ''
    const initialPassword = t.vault.resolveForUrl(entryId, 'https://portal.example').password
    // Step 2 of sign-up: attach 2FA setup key directly to the conversation's own entry without regenerating the password.
    const withTotp = t.requests.save({ site: 'portal.example', username: 'me@example.com', totp_secret: TOTP }, t.context('a'))
    expect(withTotp).toMatchObject({ status: 'saved', entries: [{ id: entryId, hasPassword: true, hasTotp: true }] })
    expect(JSON.stringify(withTotp)).not.toContain(TOTP)
    const resolved = t.vault.resolveForUrl(entryId, 'https://portal.example')
    expect(resolved.password).toBe(initialPassword)
    expect(resolved.totpCode).toMatch(/^\d{6}$/)
    // Still refuses to modify a user-owned entry even when only notes or totp_secret is passed.
    const userOwned = t.vault.add({ domains: 'owned.example', ...login })
    expect(t.requests.save({ site: 'owned.example', username: login.username, totp_secret: TOTP, vault_password: 'x' }, t.context('a'))).toMatchObject({ status: 'already_saved', entries: [{ id: userOwned.id }] })
    expect(t.vault.getSummary(userOwned.id)?.hasTotp).toBe(false)
    // Redaction of totp_secret in both object and JSON-string tool inputs.
    const call = { site: 'portal.example', username: 'me', vault_password: 'S3cret', totp_secret: TOTP }
    expect(hideVaultPassword(call)).toEqual({ ...call, vault_password: '••••••••', totp_secret: '••••••••' })
    const asString = JSON.stringify(hideVaultPassword({ arguments: JSON.stringify(call) }))
    expect(asString).not.toContain('S3cret')
    expect(asString).not.toContain(TOTP)
  })
})

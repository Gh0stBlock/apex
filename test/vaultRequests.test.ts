import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSER_TOOLS } from '../src/main/browserMcp'
import { BROWSER_GUIDANCE } from '../src/main/claudeProcess'
import { PasswordVault } from '../src/main/passwordVault'
import { VaultRequests } from '../src/main/vaultRequests'
import { restrictedBrowserTool } from '../src/shared/browser'
import type { VaultRequest } from '../src/shared/passwordVault'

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

  it('is offered to agents, but not to plan mode or to turns started by an outside message', () => {
    expect(BROWSER_TOOLS.some(tool => tool.name === 'browser_vault_request')).toBe(true)
    expect(BROWSER_GUIDANCE).toContain('browser_vault_request')
    expect(restrictedBrowserTool('browser_vault_request', { unattended: true })).toContain('indisponible')
    expect(restrictedBrowserTool('browser_vault_request', { permissionMode: 'plan' })).toContain('Plan')
    expect(restrictedBrowserTool('browser_vault_request', { permissionMode: 'default' })).toBeUndefined()
  })
})

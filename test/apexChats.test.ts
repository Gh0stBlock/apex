import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { ApexChats } from '../src/main/apexChats'
import { Store } from '../src/main/store'
import type { Account, SessionSummary } from '../src/shared/types'

const fixtures: { store: Store; dir: string }[] = []
const account = (id: string, provider: Account['provider'] = 'claude'): Account => ({ id, provider, label: id, letter: 'T', color: 'blue', kind: 'profile', configDir: null, loggedIn: true,
  ...(provider === 'codex' ? { defaultModel: 'codex-test', models: [{ value: 'codex-test', label: 'Codex test', efforts: ['high'], defaultEffort: 'high' }] } : {}) })
function create() {
  const dir = mkdtempSync(join(tmpdir(), 'apex-chats-')), root = join(dir, 'source')
  mkdirSync(join(root, 'iphone'), { recursive: true })
  const store = new Store(join(dir, 'state'))
  store.state.accounts = [account('claude'), account('codex', 'codex')]
  fixtures.push({ store, dir })
  const changed = vi.fn()
  const service = (state = store) => new ApexChats({ store: state, root, changed, summary: id => {
    const record = state.session(id)
    return record.deleted || !state.account(record.accountId) ? undefined : { ...record, id, status: 'idle' } as SessionSummary
  } })
  return { store, root, changed, service }
}
afterEach(() => { for (const { store, dir } of fixtures.splice(0)) { store.flush(); rmSync(dir, { recursive: true, force: true }) } })

it('creates separate durable slots with the correct source folders and reuses them across callers', () => {
  const { store, root, service, changed } = create()
  const mac = service().ensure('mac', 'codex'), mobile = service().ensure('mobile', 'claude')
  expect(mac).toMatchObject({ title: 'Apex Mac', cwd: root, provider: 'codex', model: 'codex-test', effort: 'high' })
  expect(mobile).toMatchObject({ title: 'Apex Mobile', cwd: join(root, 'iphone'), provider: 'claude' })
  expect(mac.id).not.toBe(mobile.id)
  expect(service().ensure('mac', 'claude').id).toBe(mac.id)
  expect(service().ensure('mobile', 'codex').id).toBe(mobile.id)
  expect(Object.keys(store.state.sessions)).toHaveLength(2)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(store.session(mac.id).threadId).toBeUndefined()
  expect(store.session(mobile.id).claudeSessionId).toBeUndefined()
})

it('restores the same history and choices after restart, renaming and provider handover', () => {
  const { store, service } = create(), mac = service().ensure('mac')
  store.patchSession(mac.id, { title: 'Custom name', provider: 'codex', accountId: 'codex', threadId: 'native-thread', model: 'saved-model', effort: 'high', archived: true })
  store.flush()
  const loaded = new Store(store.dir)
  const restored = service(loaded).ensure('mac', 'claude')
  expect(restored).toMatchObject({ id: mac.id, title: 'Custom name', provider: 'codex', model: 'saved-model', archived: true })
  expect(loaded.session(mac.id)).toMatchObject({ apexChat: 'mac', threadId: 'native-thread', effort: 'high' })
  expect(Object.keys(loaded.state.sessions)).toHaveLength(1)
  loaded.flush()
})

it('keeps an existing signed-out slot and never silently replaces an unavailable account', () => {
  const { store, service } = create(), mac = service().ensure('mac', 'codex')
  store.account('codex')!.loggedIn = false
  expect(service().ensure('mac').id).toBe(mac.id)
  store.state.accounts = store.state.accounts.filter(account => account.id !== 'codex')
  expect(() => service().ensure('mac', 'claude')).toThrow('account for this Apex conversation is unavailable')
  expect(Object.keys(store.state.sessions)).toHaveLength(1)
})

it('creates a replacement only after explicit removal, retaining the old record', () => {
  const { store, service } = create(), mac = service().ensure('mac')
  store.patchSession(mac.id, { deleted: true, claudeSessionId: 'old-history' })
  const replacement = service().ensure('mac')
  expect(replacement.id).not.toBe(mac.id)
  expect(store.session(mac.id)).toMatchObject({ deleted: true, claudeSessionId: 'old-history' })
  expect(service().ensure('mac').id).toBe(replacement.id)
})

it('validates the target, available account and source folder before creating a conversation', () => {
  const { store, root, service } = create()
  for (const target of ['../other', '', null, {}, 'desktop']) { expect(() => service().ensure(target)).toThrow('Invalid Apex') }
  store.state.accounts.forEach(account => { account.loggedIn = false })
  expect(() => service().ensure('mac')).toThrow('Connect an account')
  rmSync(join(root, 'iphone'), { recursive: true })
  expect(() => service().ensure('mobile')).toThrow('source folder not found')
  expect(store.state.sessions).toEqual({})
})

it('uses a connected default account and normalizes unsupported effort and Codex permissions', () => {
  const { store, service } = create()
  store.patchPrefs({ defaultAccountId: 'codex' })
  store.state.prefs.defaultMode = 'auto'
  store.state.prefs.defaultEffort = 'ultra'
  expect(service().ensure('mobile', 'missing')).toMatchObject({ accountId: 'codex', model: 'codex-test', effort: 'high', permissionMode: 'default' })
})

it('retries persistence of the original slot after a failed disk write without duplicating it', () => {
  const { store, service } = create()
  const flush = vi.spyOn(store, 'flush').mockImplementationOnce(() => { throw Error('Disk full') })
  expect(() => service().ensure('mac')).toThrow('Disk full')
  const id = Object.keys(store.state.sessions)[0]
  expect(service().ensure('mac').id).toBe(id)
  expect(Object.keys(store.state.sessions)).toHaveLength(1)
  expect(flush).toHaveBeenCalledTimes(2)
})

it('opens a local Apex panel with the selected Google account and its own default permissions', () => {
  const { store, service } = create()
  const google = { ...account('google','antigravity'), defaultModel:'gemini-pro', defaultEffort:'high' as const }
  store.state.accounts.push(google)
  store.patchPrefs({ defaultAccountId: google.id, antigravityDefaultMode:'bypassPermissions', defaultMode:'plan' })
  expect(service().ensure('mac')).toMatchObject({ provider:'antigravity', model:'gemini-pro', effort:'high', permissionMode:'bypassPermissions' })
})

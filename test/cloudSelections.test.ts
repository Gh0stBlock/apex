import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { applyCloudSelections, readCloudSelections } from '../src/main/cloudSelections'
import { Accounts } from '../src/main/accounts'
import { Store } from '../src/main/store'
import type { Account } from '../src/shared/types'

vi.mock('../src/main/cloudSelections', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/cloudSelections')>(),
  readCloudSelections: vi.fn()
}))

const account: Account = { id: 'acme', orgId: 'acme-org', kind: 'profile', configDir: '/native/acme', label: 'Acme', letter: 'N', color: '#000', loggedIn: true }
describe('Cloud setup reuse in Apex', () => {
  it('imports the native choice without changing the login, profile, model list or account order', () => {
    const original = { ...account, models: [{ value: 'opus', label: 'Opus' }] }
    const result = applyCloudSelections([original], { acme: { orgId: 'acme-org', environmentId: 'env_NNNNNNNN' } })
    expect(result[0]).toEqual({ ...original, cloudEnvId: 'env_NNNNNNNN' })
    expect(result[0].configDir).toBe('/native/acme')
    expect(result[0].models).toBe(original.models)
  })
  it('never crosses organizations, changes Codex accounts or overrides an explicit Apex choice', () => {
    expect(applyCloudSelections([account], { acme: { orgId: 'other-org', environmentId: 'env_NNNNNNNN' } })[0]).toBe(account)
    const codex = { ...account, provider: 'codex' as const }
    expect(applyCloudSelections([codex], { acme: { orgId: 'acme-org', environmentId: 'env_NNNNNNNN' } })[0]).toBe(codex)
    const explicit = { ...account, cloudEnvId: 'env_EXPLICIT1' }
    expect(applyCloudSelections([explicit], { acme: { orgId: 'acme-org', environmentId: 'env_NNNNNNNN' } })[0]).toBe(explicit)
    expect(applyCloudSelections([account], {})[0]).toBe(account)
  })
  it('ignores missing or malformed selections rather than blocking app startup', () => {
    for (const invalid of [null, [], 42, 'bad', { acme: null }, { acme: { orgId: 'acme-org', environmentId: {} } }, { acme: { orgId: 'acme-org', environmentId: 'invalid' } }]) {
      expect(applyCloudSelections([account], invalid)[0]).toBe(account)
    }
    const unverified = { ...account, orgId: undefined }
    expect(applyCloudSelections([unverified], { acme: { environmentId: 'env_NNNNNNNN' } })[0]).toBe(unverified)
  })
  it('recovers and persists native choices at startup without another login or changing conversations', async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), 'apex-cloud-reuse-')))
    const main: Account = { ...account, id: 'cli', kind: 'cli', configDir: null, cloudEnvId: 'env_MAINMAIN' }
    store.state.accounts = [main, account]
    store.state.prefs.defaultAccountId = account.id
    store.state.sessions.kept = { accountId: account.id, pinned: true, title: 'Keep this conversation' }
    vi.mocked(readCloudSelections).mockReturnValue({ acme: { orgId: 'acme-org', environmentId: 'env_NNNNNNNN' } })
    const accounts = new Accounts(store, vi.fn())
    const auth = vi.spyOn(accounts, 'authStatus')
    await accounts.bootstrap()
    store.flush()
    const reopened = new Store(store.dir)
    expect(reopened.state.accounts.map((a) => a.id)).toEqual(['cli', 'acme'])
    expect(reopened.account('acme')).toEqual({ ...account, cloudEnvId: 'env_NNNNNNNN', loginPending: false })
    expect(reopened.state.prefs.defaultAccountId).toBe(account.id)
    expect(reopened.state.sessions.kept).toEqual(store.state.sessions.kept)
    expect(auth).not.toHaveBeenCalled()
  })
})

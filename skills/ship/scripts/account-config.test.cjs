// Run: node --test scripts/account-config.test.cjs
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { resolveAccount, mergeEnvironments, accountsFromSettings } = require('./account-config.cjs')

const accounts = [
  { id: 'cli', letter: 'J', email: 'you@example.com', label: 'J', kind: 'cli', loggedIn: true, orgId: 'org-j', cloudEnvId: 'env_JJJJJJJJ' },
  { id: 'work', letter: 'W', email: 'you@example.com', label: 'W', kind: 'profile', configDir: '/test/profiles/work', loggedIn: true, orgId: 'org-w', cloudEnvId: 'env_WWWWWWWW' },
  { id: 'm', letter: 'M', label: 'M', kind: 'profile', configDir: '/test/profiles/m', loggedIn: true, orgId: 'org-m' },
  { id: 'codex', provider: 'codex', letter: 'C', kind: 'cli', loggedIn: true },
]

test('uses the current profile and that profile’s environment, not the shared default', () => {
  const result = resolveAccount(accounts, '', '/test/profiles/work', '/test', 'env_JJJJJJJJ')
  assert.equal(result.id, 'work')
  assert.equal(result.envId, 'env_WWWWWWWW')
  assert.equal(result.configFile, '/test/profiles/work/.claude.json')
})

test('explicit selection overrides the inherited profile without editing either login', () => {
  const result = resolveAccount(accounts, 'J', '/test/profiles/work', '/test')
  assert.equal(result.id, 'cli')
  assert.equal(result.configDir, '')
  assert.equal(result.configFile, '/test/.claude.json')
})

test('rejects unconfigured profiles rather than falling back to another account’s environment', () => {
  assert.throws(() => resolveAccount(accounts, 'M', '', '/test', 'env_JJJJJJJJ'), /no cloud environment/)
  assert.throws(() => resolveAccount(accounts, 'C', '', '/test'), /not found/)
})

test('never emits credential-like fields from account state', () => {
  const result = resolveAccount([{ ...accounts[0], access_token: 'never-emit', apiKey: 'never-emit' }], 'J', '', '/test')
  assert.ok(!JSON.stringify(result).includes('never-emit'))
})

test('recorded environments ignore Codex accounts and never override a mismatched organization', () => {
  const merged = mergeEnvironments(accounts, { m: { orgId: 'org-m', environmentId: 'env_MMMMMMMM' } })
  assert.equal(merged.find((a) => a.id === 'm').cloudEnvId, 'env_MMMMMMMM')
  assert.equal(merged.find((a) => a.id === 'codex').cloudEnvId, undefined)
  assert.equal(mergeEnvironments(accounts, { m: { orgId: 'wrong-org', environmentId: 'env_MMMMMMMM' } }).find((a) => a.id === 'm').cloudEnvId, undefined)
})

test('cold case: no account list uses the CLI login with the configured environment, and refuses without one', () => {
  const result = resolveAccount([], '', '', '/test', 'env_DEFAULT123', '')
  assert.equal(result.id, 'cli')
  assert.equal(result.envId, 'env_DEFAULT123')
  assert.equal(result.orgId, '')
  assert.throws(() => resolveAccount([], '', '', '/test', '', ''), /no cloud environment/)
  assert.throws(() => resolveAccount([], 'someone', '', '/test', 'env_DEFAULT123'), /not found/)
  assert.deepEqual(resolveAccount([], result.id, '/test/profiles/work', '/test', 'env_DEFAULT123', ''), result) // WAIT_CMD passes the id back
})

test('accounts written in the settings take their environmentId and a profile kind from configDir', () => {
  const list = accountsFromSettings([
    { id: 'a', label: 'A', email: 'you@example.com', orgId: 'org-a', environmentId: 'env_AAAAAAAA' },
    { id: 'b', label: 'B', configDir: '/test/profiles/b', orgId: 'org-b', environmentId: 'env_BBBBBBBB' },
  ])
  assert.equal(resolveAccount(list, 'a', '', '/test').envId, 'env_AAAAAAAA')
  assert.equal(resolveAccount(list, 'B', '', '/test').configFile, '/test/profiles/b/.claude.json')
})

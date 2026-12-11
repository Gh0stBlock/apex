// Tests of ship-config.cjs. Run: node --test scripts/ship-config.test.cjs
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { DEFAULTS, loadConfig, merge } = require('./ship-config.cjs')

const SCRIPT = path.join(__dirname, 'ship-config.cjs')
const EXAMPLE = path.join(__dirname, '..', 'ship.config.example.json')

function withConfig(obj, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ship-config-test-'))
  const file = path.join(dir, 'config.json')
  fs.writeFileSync(file, JSON.stringify(obj))
  try {
    return fn(file, dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('no file: defaults, with the derived paths under stateDir', () => {
  const cfg = loadConfig({ SHIP_CONFIG: '' })
  assert.equal(cfg.baseBranch, 'dev')
  assert.equal(cfg.baseRef, 'origin/dev')
  assert.equal(cfg.runsDir, path.join(os.homedir(), '.ship', 'runs'))
  assert.equal(cfg.knownIssuesFile, path.join(os.homedir(), '.ship', 'known-issues.md'))
  assert.equal(cfg.specsDir, path.join(os.homedir(), '.ship', 'specs'))
  assert.equal(cfg.merge.allowedBase, 'dev')
})

test('objects merge key by key, arrays replace, _ keys are comments', () => {
  const out = merge(DEFAULTS, { _note: 'x', gates: { _test: 'c', test: 'npm test' }, protectedBranches: ['main'] })
  assert.equal(out._note, undefined)
  assert.equal(out.gates.test, 'npm test')
  assert.equal(out.gates._test, undefined)
  assert.deepEqual(out.gates.static, DEFAULTS.gates.static)
  assert.deepEqual(out.protectedBranches, ['main'])
})

test('a settings file moves the state and keeps relative sibling folders relative', () => {
  withConfig({ stateDir: '/tmp/ship-state-x', baseBranch: 'develop', remote: 'up', specsDir: 'docs/specs' }, (file) => {
    const cfg = loadConfig({ SHIP_CONFIG: file })
    assert.equal(cfg.runsDir, path.join('/tmp/ship-state-x', 'runs'))
    assert.equal(cfg.baseRef, 'up/develop')
    assert.equal(cfg.merge.allowedBase, 'develop')
    assert.equal(cfg.specsDir, 'docs/specs')
    assert.equal(cfg.auditsDir, path.join('/tmp/ship-state-x', 'audits'))
    assert.equal(cfg.google.accountsFile, path.join('/tmp/ship-state-x', 'google-accounts.json'))
  })
})

test('a missing SHIP_CONFIG file is an error, not silent defaults', () => {
  assert.throws(() => loadConfig({ SHIP_CONFIG: path.join(os.tmpdir(), 'no-such-ship-config.json') }), /does not exist/)
})

test('the example file holds exactly the defaults', () => {
  const a = loadConfig({ SHIP_CONFIG: EXAMPLE })
  const b = loadConfig({ SHIP_CONFIG: '' })
  delete a.configFile
  delete b.configFile
  assert.deepEqual(a, b)
})

test('CLI get: strings raw, others as JSON, unknown key fails', () => {
  withConfig({ release: { smokeRoutes: ['/', '/about'] } }, (file) => {
    const env = { ...process.env, SHIP_CONFIG: file }
    const get = (key) => spawnSync('node', [SCRIPT, 'get', key], { env, encoding: 'utf8' })
    assert.equal(get('releaseBranch').stdout, 'main\n')
    assert.equal(get('release.smokeRoutes').stdout, '["/","/about"]\n')
    assert.equal(get('maxParallelAudits').stdout, '3\n')
    assert.equal(get('orchestrate.humanReview').stdout, 'false\n')
    assert.equal(get('release.promote').stdout, 'maintainer\n')
    const bad = get('no.such.key')
    assert.equal(bad.status, 1)
    assert.match(bad.stderr, /unknown setting/)
  })
})

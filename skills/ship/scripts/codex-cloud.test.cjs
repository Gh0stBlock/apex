// Tests of codex-cloud.cjs, offline: no CLI, no network, no cloud. Run: node --test scripts/codex-cloud.test.cjs
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync, execFileSync } = require('node:child_process')
const { DEFAULTS, merge } = require('./ship-config.cjs')
const cloud = require('./codex-cloud.cjs')

const tmp = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `codex-cloud-${name}-`))
const line = (value) => `${JSON.stringify(value)}\n`
const message = (text) => line({ type: 'item.completed', item: { type: 'agent_message', text } })

test('the profile: the option, then the inherited one, then the settings, then the default', () => {
  const cfg = { openai: { codexHome: '/set' } }
  assert.equal(cloud.codexHome('/asked', cfg, { CODEX_HOME: '/inherited' }), '/asked')
  assert.equal(cloud.codexHome('', cfg, { CODEX_HOME: '/inherited' }), '/inherited')
  assert.equal(cloud.codexHome('', cfg, {}), '/set')
  assert.equal(cloud.codexHome('', { openai: { codexHome: '' } }, {}), path.join(os.homedir(), '.codex'))
})

test('API keys and another agent profile are not inherited', () => {
  const env = cloud.childEnv('/profile', { PATH: '/bin', OPENAI_API_KEY: 'x', CODEX_HOME: '/wrong', CODEX_API_KEY: 'x', ANTHROPIC_API_KEY: 'x', CLAUDE_CONFIG_DIR: '/wrong', CLAUDECODE: '1' })
  assert.deepEqual(env, { PATH: '/bin', CODEX_HOME: '/profile' })
})

test('a CLI path with one * takes the highest version', () => {
  const dir = tmp('engines')
  for (const version of ['0.9.0', '0.177.4', '0.178.0', 'tmp']) {
    fs.mkdirSync(path.join(dir, version))
    if (version !== '0.9.0') fs.writeFileSync(path.join(dir, version, 'codex'), '')
  }
  assert.equal(cloud.enginePath(path.join(dir, '*', 'codex')), path.join(dir, '0.178.0', 'codex'))
  assert.equal(cloud.enginePath('codex'), 'codex')
  assert.throws(() => cloud.enginePath(path.join(dir, 'missing', '*', 'codex')), /no Codex CLI/)
})

test('quota: the fullest window counts, and an unknown quota stays unknown', () => {
  assert.equal(cloud.quotaOf(undefined), null)
  assert.equal(cloud.quotaOf({ rateLimits: { primary: null, secondary: null } }), null)
  assert.deepEqual(cloud.quotaOf({ rateLimits: { primary: { usedPercent: 12, resetsAt: 0 }, secondary: { usedPercent: 52, resetsAt: 1800000000 } } }), { usedPercent: 52, resetsAt: '2027-01-15T08:00:00.000Z' })
})

test('the level asked for is run or refused, never lowered in silence', () => {
  const home = tmp('home')
  assert.deepEqual(cloud.readDefaults(home), { model: undefined, effort: undefined })
  assert.deepEqual(cloud.modelArgs({}, cloud.readDefaults(home)).args, [])
  fs.writeFileSync(path.join(home, 'config.toml'), 'model = "gpt-a"\nmodel_reasoning_effort = "xhigh"\n[profiles.old]\nmodel = "gpt-b"\n')
  const defaults = cloud.readDefaults(home)
  assert.deepEqual(defaults, { model: 'gpt-a', effort: 'xhigh' })
  assert.deepEqual(cloud.modelArgs({}, defaults), { model: 'gpt-a', effort: 'xhigh', args: [] })
  assert.deepEqual(cloud.modelArgs({ effort: 'low' }, defaults).args, ['--model', 'gpt-a', '--ignore-user-config'])
  assert.throws(() => cloud.modelArgs({ model: 'gpt-c' }, defaults), /No task was submitted/)
  assert.throws(() => cloud.modelArgs({ effort: 'high' }, defaults), /No task was submitted/)
})

test('repository identity: HTTPS and SSH, never a URL with credentials or another host', () => {
  assert.equal(cloud.githubRepository('https://github.com/Owner/repo.git'), 'owner/repo')
  assert.equal(cloud.githubRepository('git@github.com:Owner/repo.git'), 'owner/repo')
  for (const url of ['https://user:pass@github.com/owner/repo.git', 'https://github.com.evil.test/owner/repo.git', 'https://gitlab.com/owner/repo.git']) assert.throws(() => cloud.githubRepository(url))
})

test('an unverified environment takes read-only tasks only', () => {
  const environments = { 'owner/new': { environmentId: 'e1', verified: false }, 'owner/ok': { environmentId: 'e2', verified: true } }
  assert.throws(() => cloud.environmentFor({}, 'owner/repo', undefined), /No cloud environment/)
  assert.equal(cloud.environmentFor(environments, 'owner/new', undefined).environmentId, 'e1')
  assert.throws(() => cloud.environmentFor(environments, 'owner/new', 'fix/x'), /not verified/)
  assert.equal(cloud.environmentFor(environments, 'owner/ok', 'fix/x').environmentId, 'e2')
})

test('the commit must be on the remote and track no secret file', () => {
  const dir = tmp('repo')
  const [remote, repo] = [path.join(dir, 'remote.git'), path.join(dir, 'repo')]
  const git = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: fs.existsSync(repo) ? repo : dir, stdio: 'pipe', encoding: 'utf8' }).trim()
  git('init', '-q', '--bare', remote)
  git('init', '-q', '-b', 'main', repo)
  git('remote', 'add', 'origin', remote)
  fs.writeFileSync(path.join(repo, '.env.example'), 'KEY=\n')
  git('add', '-A')
  git('commit', '-qm', 'one')
  git('push', '-q', 'origin', 'main')
  assert.equal(cloud.preflight(repo, 'origin/main', 'origin'), git('rev-parse', 'HEAD'))
  assert.throws(() => cloud.preflight(repo, undefined, 'origin'), /--ref/)
  assert.throws(() => cloud.preflight(repo, 'nowhere', 'origin'), /unknown ref/)
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n')
  git('add', '-A')
  git('commit', '-qm', 'two')
  assert.throws(() => cloud.preflight(repo, 'main', 'origin'), /not on GitHub/)
  git('push', '-q', 'origin', 'main')
  assert.throws(() => cloud.preflight(repo, 'origin/main', 'origin'), /may hold secrets: \.env/)
})

test('task files: empty and secret-looking ones never leave', () => {
  const file = path.join(tmp('task'), 'task.md')
  assert.throws(() => cloud.readTask(), /--prompt-file/)
  for (const [text, reason] of [[' \n', /1 to 200000/], [`use ghp${'_'}${'a'.repeat(36)}`, /secret/], [`-----BEGIN ${'PRIVATE'} KEY-----`, /secret/]]) {
    fs.writeFileSync(file, text)
    assert.throws(() => cloud.readTask(file), reason)
  }
  fs.writeFileSync(file, 'Read the README.')
  assert.equal(cloud.readTask(file), 'Read the README.')
})

test('the prompt pins the commit, what may be pushed, and the settings', () => {
  const version = { repository: 'owner/repo', ref: 'origin/main', commit: 'abc123' }
  const readOnly = cloud.promptFor('Read only.', version, null, DEFAULTS)
  assert.match(readOnly, /report in English\./)
  assert.match(readOnly, /git switch --detach abc123/)
  assert.match(readOnly, /no commit, no push/)
  const coding = cloud.promptFor('Fix it.', version, 'claude/mission-fix-x', DEFAULTS)
  assert.match(coding, /git push origin HEAD:refs\/heads\/claude\/mission-fix-x/)
  assert.match(coding, /MISSION_RESULT status=done base=abc123/)
  assert.match(coding, /Headers of 100 characters at most\. No trailer/)
  const other = merge(DEFAULTS, { language: 'Spanish', forbidEmDash: true, commits: { subjectMaxLength: 0, conventional: false, forbidTrailers: false } })
  const custom = cloud.promptFor('Fix it.', version, 'claude/mission-fix-x', other)
  assert.match(custom, /report in Spanish\. Never use the em dash/)
  assert.doesNotMatch(custom, /Headers of|No trailer|Conventional/)
  assert.match(cloud.promptFor('Search.', null, null, DEFAULTS), /do not clone/)
})

test('a run is read from its events: cold, cut, failed and finished', () => {
  assert.deepEqual(cloud.readRun(''), { threadId: null, started: false, finished: null, message: '', error: null })
  assert.equal(cloud.readRun(`${line({ type: 'thread.started', thread_id: 't1' })}{"type":"turn.sta`).started, false)
  assert.equal(cloud.readRun(line({ type: 'turn.failed', error: { message: 'boom' } })).error, 'boom')
  assert.equal(cloud.readRun(message('first') + message('last') + line({ type: 'turn.completed' })).message, 'last')
  assert.equal(cloud.reportOf('CLOUD_REPORT_BEGIN\nok\nCLOUD_REPORT_END'), 'ok')
  for (const text of ['', 'I am waiting for your answer.', 'CLOUD_REPORT_BEGIN\ncut']) assert.equal(cloud.reportOf(text), null)
})

test('a launch is sent again only when the cloud never opened a thread', () => {
  const rpc = (code) => `Error: thread/start failed: RpcStatus { code: ${code}, .. }`
  const seen = [4, 14, 7, 8].map((code) => [cloud.startFailure(rpc(code), null).kind, cloud.startFailure(rpc(code), null).retry])
  assert.deepEqual(seen, [['NOT_STARTED', true], ['NOT_STARTED', true], ['NO_ACCESS', false], ['LIMIT', false]])
  assert.deepEqual([cloud.startFailure(rpc(4), 't1').kind, cloud.startFailure(rpc(4), 't1').retry], ['UNKNOWN', false])
  assert.equal(cloud.startFailure('', null).retry, false)
})

test('state: a dead client with an open thread is lost, not finished', () => {
  const file = path.join(tmp('run'), 'run.jsonl')
  const runs = [{ events: file, pid: 1 }]
  assert.equal(cloud.stateOf({ threadId: null, runs: [] }).status, 'NOT_STARTED')
  assert.equal(cloud.stateOf({ threadId: null, runs }, () => false).status, 'NOT_STARTED')
  assert.equal(cloud.stateOf({ threadId: 't1', runs }, () => true).status, 'RUNNING')
  assert.equal(cloud.stateOf({ threadId: 't1', runs }, () => false).status, 'LOST')
  fs.writeFileSync(file, message('Which one do you want?') + line({ type: 'turn.completed' }))
  assert.equal(cloud.stateOf({ threadId: 't1', runs }, () => false).status, 'INCOMPLETE')
  fs.writeFileSync(file, message('CLOUD_REPORT_BEGIN\nDone.\nCLOUD_REPORT_END') + line({ type: 'turn.completed' }))
  assert.deepEqual(cloud.stateOf({ threadId: 't1', runs }, () => false), { status: 'DONE', report: 'Done.' })
})

test('the mission file has every field collect asks for, and the saved report is read back', () => {
  const receipt = { requestId: 'r-1', remote: 'origin', commit: 'a'.repeat(40), branch: 'fix/x', transport: 'claude/mission-fix-x-r-1', who: 'T <t@example.com>' }
  const text = cloud.missionFile(receipt, '/repo')
  const collect = fs.readFileSync(path.join(__dirname, 'mission-in-cloud.sh'), 'utf8').split('\ncollect() {')[1]
  const asked = [...collect.matchAll(/\$\(field ([A-Z]+)\)/g)].map((m) => m[1]).filter((name) => name !== 'COLLECTED')
  for (const name of asked) assert.match(text, new RegExp(`^${name}=.+$`, 'm'), name)
  const tasks = tmp('tasks')
  fs.writeFileSync(path.join(tasks, 'r-1.report.md'), 'MISSION_RESULT status=blocked\n')
  const reader = (id) => spawnSync('python3', [path.join(__dirname, 'codex-saved-report.py'), '--once', '--account', 'openai', id], { env: { ...process.env, CODEX_CLOUD_TASKS: tasks }, encoding: 'utf8' })
  assert.match(reader('r-1').stdout, /status=blocked/)
  assert.equal(reader('r-2').status, 2)
  assert.equal(reader('../r-1').status, 2)
})

test('the model is read in the status line of the CLI, whatever its colours', () => {
  const code = 'import importlib.util,sys;s=importlib.util.spec_from_file_location("m",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.read_model(b"gpt-a low\\x1b[2m gpt-6.3-x\\x1b[0m \\x1b[1mxhigh\\x1b[0m /workspace"),m.read_model(b"starting"))'
  const out = spawnSync('python3', ['-c', code, path.join(__dirname, 'codex-thread-model.py')], { encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  assert.equal(out.stdout.trim(), "('gpt-6.3-x', 'xhigh') None")
})

test('arguments: exact paths kept, incomplete options refused, unknown commands refused', () => {
  assert.deepEqual(cloud.options(['launch', '--prompt-file', '/a task.txt', '--dry-run']), { command: 'launch', 'prompt-file': '/a task.txt', dryRun: true })
  assert.throws(() => cloud.options(['launch', '--repo']), /incomplete/)
  const run = (...args) => spawnSync('node', [path.join(__dirname, 'codex-cloud.cjs'), ...args], { encoding: 'utf8', env: { ...process.env, SHIP_CONFIG: '' } })
  assert.match(run().stdout, /launch --no-repo/)
  assert.equal(run('nonsense').status, 1)
})

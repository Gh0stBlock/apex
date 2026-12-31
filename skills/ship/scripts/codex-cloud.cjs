#!/usr/bin/env node
// codex-cloud.cjs: runs a task in the OpenAI cloud (Codex Cloud) and brings its report, or its commits, back.
//
//   node codex-cloud.cjs check                                                       account, engine, quota, repositories
//   node codex-cloud.cjs launch --no-repo --prompt-file <file>                       a task without code (research, public data)
//   node codex-cloud.cjs launch --repo <dir> --ref origin/dev --prompt-file <file>   a read-only task on a published commit
//   node codex-cloud.cjs launch --repo <dir> --ref origin/dev --branch <name> ...    a task whose commits come back
//   node codex-cloud.cjs wait --request-id <id> [--timeout <seconds>]                waits, prints the report (exit 0 = DONE)
//   node codex-cloud.cjs collect --request-id <id> [--into <worktree>]               checks the commits, puts them on <name>
//   node codex-cloud.cjs say --request-id <id> --prompt-file <file>                  one more message to the same thread
//   node codex-cloud.cjs list | status --request-id <id>
//   node codex-cloud.cjs configure --repo <dir> --env <id> [--verified]              records a cloud environment
// Options of launch: --model <name> --effort <level> --request-id <id> --dry-run. Any command: --codex-home <dir>.
//
// The task runs at OpenAI: it goes on when this machine sleeps or the local client dies, and `wait` finds it again. No
// limit here on how many run at once: only the quota of the account counts. It uses the official CLI and its own login,
// never reads an authentication file, and refuses an API key login (billed per token). The prompt leaves only after the
// cloud has opened a thread: a failure before that sent nothing.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn, spawnSync, execFileSync } = require('node:child_process')
const { loadConfig, expandHome } = require('./ship-config.cjs')

const MIN_ENGINE = [0, 175] // first Codex CLI with `exec --cloud`
const LOGIN = ['-c', 'forced_login_method="chatgpt"']
const COMMANDS = ['check', 'configure', 'launch', 'wait', 'status', 'say', 'collect', 'list']
const RESEND = 'Without running any command again, send your last final report again, word for word, with its CLOUD_REPORT_BEGIN and CLOUD_REPORT_END lines.'

const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const save = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// ---- account and engine ----

// The profile folder of the official CLI. An inherited CODEX_HOME wins over the settings, so that a conversation
// launched from a given profile keeps its own account.
function codexHome(selected, cfg, env = process.env) {
  return path.resolve(expandHome(selected || env.CODEX_HOME || cfg.openai.codexHome || '~/.codex'))
}

// API keys and the variables of a surrounding agent never reach the CLI: a cloud task runs on the subscription only.
function childEnv(home, inherited = process.env) {
  const env = { ...inherited }
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_|ANTHROPIC_|CLAUDE_CODE_OAUTH)/.test(key) || ['CLAUDE_CONFIG_DIR', 'CLAUDECODE', 'ELECTRON_RUN_AS_NODE'].includes(key)) delete env[key]
  }
  env.CODEX_HOME = home
  return env
}

const versionOf = (text) => (/(\d+)\.(\d+)\.(\d+)/.exec(text) || []).slice(1).map(Number)
const newer = (a, b) => b[0] - a[0] || b[1] - a[1] || b[2] - a[2]

// openai.cliPath may hold one `*` folder (a folder per version): the highest version wins.
function enginePath(setting) {
  if (!setting.includes('*')) return setting
  const [before, after] = [setting.slice(0, setting.indexOf('*')), setting.slice(setting.indexOf('*') + 1)]
  const names = fs.existsSync(before) ? fs.readdirSync(before) : []
  const found = names.filter((name) => /^\d+\.\d+\.\d+$/.test(name) && fs.existsSync(before + name + after))
  if (!found.length) throw new Error(`no Codex CLI matches openai.cliPath: ${setting}`)
  return before + found.sort((a, b) => newer(versionOf(a), versionOf(b)))[0] + after
}

function findEngine(cfg, env = process.env) {
  const bin = enginePath(env.CODEX_BIN || cfg.openai.cliPath || 'codex')
  const out = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 })
  const version = versionOf(out.stdout || '')
  if (version.length !== 3) throw new Error(`no Codex CLI answers at ${bin}: install it, or set openai.cliPath`)
  if (version[0] === MIN_ENGINE[0] && version[1] < MIN_ENGINE[1]) {
    throw new Error(`Codex CLI ${version.join('.')} has no cloud runs: ${MIN_ENGINE.join('.')}.0 or later is needed. Nothing was installed or submitted.`)
  }
  return { bin, version: version.join('.') }
}

function quotaOf(result) {
  const limits = result?.rateLimitsByLimitId?.codex || result?.rateLimits
  const windows = [limits?.primary, limits?.secondary].filter((w) => typeof w?.usedPercent === 'number')
  if (!windows.length) return null
  const worst = windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
  return { usedPercent: worst.usedPercent, resetsAt: worst.resetsAt ? new Date(worst.resetsAt * 1000).toISOString() : null }
}

// Who is signed in and what is left of the quota, asked to the official CLI. An API key login is refused.
async function readAccount(bin, env) {
  const child = spawn(bin, ['app-server', ...LOGIN, '-c', 'model_provider="openai"'], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  let timer
  try {
    return await new Promise((resolve, reject) => {
      let who = null
      let buffer = ''
      const fail = () => reject(new Error('The Codex CLI did not confirm a ChatGPT sign-in. No task was submitted.'))
      timer = setTimeout(() => (who ? resolve({ ...who, quota: null }) : fail()), 30000)
      child.once('error', fail)
      child.once('exit', fail)
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        for (let end; (end = buffer.indexOf('\n')) >= 0; ) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          let message
          try {
            message = JSON.parse(line)
          } catch {
            continue
          }
          if (message.id === 3) return resolve({ ...who, quota: message.error ? null : quotaOf(message.result) })
          if (message.error) return fail()
          if (message.id === 1) {
            send({ method: 'initialized', params: {} })
            send({ id: 2, method: 'account/read', params: {} })
          }
          if (message.id === 2) {
            const account = message.result?.account
            if (account?.type !== 'chatgpt') return fail()
            who = { email: String(account.email || 'signed-in account').toLowerCase(), plan: account.planType }
            send({ id: 3, method: 'account/rateLimits/read', params: {} })
          }
        }
      })
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-cloud-launcher', version: '1.0.0' }, capabilities: null } })
    })
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    child.kill('SIGTERM')
  }
}

// Top-level model and effort of the profile's config.toml: the only place a cloud run takes its effort from.
function readDefaults(home) {
  const top = read(path.join(home, 'config.toml')).split(/^\s*\[/m)[0]
  const field = (key) => new RegExp(`^${key}\\s*=\\s*"([^"]*)"`, 'm').exec(top)?.[1]
  return { model: field('model'), effort: field('model_reasoning_effort') }
}

// `codex exec --cloud` refuses an effort option, and with --model it was seen to run at low (2026-12-31, CLI 0.178.0).
// Without --model the thread takes both from config.toml. So another level is refused here, never run at low in silence.
function modelArgs(asked, defaults) {
  const model = asked.model || defaults.model
  const effort = asked.effort || defaults.effort
  if (model === defaults.model && effort === defaults.effort) return { model, effort, args: [] }
  if (model && effort === 'low') return { model, effort, args: ['--model', model, '--ignore-user-config'] }
  throw new Error(
    `The cloud can run ${model || 'a model'} at ${effort || 'a chosen level'} only when they are the model and model_reasoning_effort ` +
      `of this profile's config.toml (now ${defaults.model || 'none'}, ${defaults.effort || 'none'}). Change them there, or ask for --effort low. No task was submitted.`,
  )
}

// ---- repository, task and prompt ----

function githubRepository(url) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url.trim())
  if (!match) throw new Error('Only github.com repositories with a credential-free remote URL are supported.')
  return match[1].toLowerCase()
}

// A recorded environment takes read-only tasks, which is how it gets verified. Work that commits needs a verified one.
function environmentFor(environments, repository, branch) {
  const entry = environments[repository]
  if (!entry) throw new Error(`No cloud environment is recorded for ${repository} on this account. See "OpenAI (Codex Cloud)" in the ship README. No task was submitted.`)
  if (branch && !entry.verified) throw new Error(`The cloud environment of ${repository} is not verified yet: run a read-only task in it, read its report, then configure --verified. No task was submitted.`)
  return entry
}

// The commit the cloud checks out must be on GitHub: nothing is uploaded from this machine.
function preflight(repo, ref, remote) {
  if (!ref || ref.startsWith('-')) throw new Error(`Pass the published commit to start from with --ref, for example ${remote}/main.`)
  git(repo, ['fetch', '-q', remote])
  let commit
  try {
    commit = git(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])
  } catch {
    throw new Error(`unknown ref: ${ref}`)
  }
  if (!git(repo, ['for-each-ref', '--count=1', '--contains', commit, `refs/remotes/${remote}`])) {
    throw new Error(`${ref} (${commit.slice(0, 9)}) is not on GitHub, so the cloud cannot start from it. Nothing was pushed.`)
  }
  const secret = /(^|\/)(\.env(?:\..+)?|auth\.json|.*\.(pem|key)|id_rsa|id_ed25519)$/
  const files = git(repo, ['ls-tree', '-r', '--name-only', commit]).split('\n')
  const hits = files.filter((file) => secret.test(file) && !/\.(example|sample|template|dist)$/.test(file))
  if (hits.length) throw new Error(`This commit tracks files that may hold secrets: ${hits.slice(0, 5).join(', ')}. No task was submitted.`)
  return commit
}

function readTask(file) {
  if (!file) throw new Error('Pass a secret-free task file with --prompt-file.')
  const task = fs.readFileSync(file, 'utf8')
  if (!task.trim() || Buffer.byteLength(task) > 200000) throw new Error('The task file must contain 1 to 200000 bytes.')
  if (/-----BEGIN [A-Z ]*PRIVATE[ ]KEY|\b(sk-[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[\w-]{10,})/.test(task)) {
    throw new Error('The task file looks like it holds a secret. No task was submitted.')
  }
  return task
}

function promptFor(task, version, transport, cfg) {
  const lines = [`Write the report in ${cfg.language}.${cfg.forbidEmDash ? ' Never use the em dash (U+2014).' : ''}`]
  if (version) {
    lines.push(
      `Repository: ${version.repository}, commit ${version.commit} (${version.ref}). Its clone under /workspace may be older than that. Start with this in the clone, and stop with a blocked report if it fails:`,
      '```',
      'git fetch -q origin',
      transport ? `git switch -c ${transport} ${version.commit} && git var GIT_AUTHOR_IDENT` : `git switch --detach ${version.commit}`,
      'git rev-parse HEAD',
      '```',
      'Read the instructions of the repository (AGENTS.md, CLAUDE.md).',
    )
  } else lines.push('No repository is needed: do not clone or look for a private one.')
  if (transport) {
    const { commits } = cfg
    lines.push(
      'Commits: author and committer are the git identity already configured in the clone (never change it; none configured means blocked), linear history on that commit, no merge commit, no .env file.' +
        `${commits.conventional ? ' Conventional Commits headers.' : ''}${commits.subjectMaxLength ? ` Headers of ${commits.subjectMaxLength} characters at most.` : ''}${commits.forbidTrailers ? ' No trailer of any kind.' : ''}`,
      `When everything is committed and checked, push once: \`git push origin HEAD:refs/heads/${transport}\`. Never push another branch, never force, never open or merge a pull request.`,
    )
  } else lines.push('Read-only task: no commit, no push, no pull request, nothing published anywhere.')
  lines.push(
    'There is no secret here: never look for one, never ask for one. Nobody can answer a question: decide, and say in the report what you assumed.',
    'Finish with ONE final message. Its first line is exactly CLOUD_REPORT_BEGIN and its last line is exactly CLOUD_REPORT_END.',
  )
  if (transport) {
    lines.push(`Its second line is \`MISSION_RESULT status=done base=${version.commit} head=<git rev-parse HEAD> commits=<git rev-list --count ${version.commit}..HEAD>\`, or \`MISSION_RESULT status=blocked\` and the reason.`)
  }
  lines.push('Then: what was done, the commands run with their results, what is left or uncertain.', '', 'TASK', task)
  return lines.join('\n')
}

// ---- reading a run ----

// What the JSON lines of one run say. Text only, so that a cut file or a line written halfway is not an error.
function readRun(text) {
  const run = { threadId: null, started: false, finished: null, message: '', error: null }
  for (const line of text.split('\n')) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event.type === 'thread.started') run.threadId = event.thread_id
    if (event.type === 'turn.started') run.started = true
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') run.message = event.item.text
    if (event.type === 'turn.completed') run.finished = 'completed'
    if (event.type === 'turn.failed' || event.type === 'error') {
      run.finished = 'failed'
      run.error = event.error?.message || event.message || 'unknown error'
    }
  }
  return run
}

// The report between its two marker lines, or null: a finished turn without them is not a report.
function reportOf(message) {
  return /^CLOUD_REPORT_BEGIN[ \t]*\n([\s\S]*?)\n?^CLOUD_REPORT_END[ \t]*$/m.exec(message)?.[1].trim() || null
}

// Why a run ended before its turn began, and whether sending it again is safe.
function startFailure(stderr, threadId) {
  if (threadId) return { kind: 'UNKNOWN', retry: false, text: `The cloud opened thread ${threadId} but did not confirm the task. Read it before any new launch: it may be running.` }
  const code = Number(/code: (\d+)/.exec(stderr)?.[1])
  if (code === 7) return { kind: 'NO_ACCESS', retry: false, text: 'OpenAI refused this environment or repository for the account (permission denied). No task was submitted.' }
  if (/usage limit|rate limit|quota/i.test(stderr) || code === 8) return { kind: 'LIMIT', retry: false, text: 'OpenAI refused the launch because of a limit. No task was submitted.' }
  return { kind: 'NOT_STARTED', retry: code === 4 || code === 14, text: 'The cloud did not open a thread. No task was submitted.' }
}

function alive(pid) {
  try {
    return /exec --cloud/.test(execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }))
  } catch {
    return false
  }
}

// RUNNING, DONE (report), INCOMPLETE (ended without a report), FAILED, LOST (the client died, the cloud may still work), NOT_STARTED.
function stateOf(receipt, isAlive = alive) {
  const last = receipt.runs.at(-1)
  const run = readRun(last ? read(last.events) : '')
  if (run.finished === 'completed') {
    const report = reportOf(run.message)
    return report ? { status: 'DONE', report } : { status: 'INCOMPLETE', message: run.message }
  }
  if (run.finished) return { status: 'FAILED', message: run.error }
  if (last && isAlive(last.pid)) return { status: 'RUNNING' }
  return receipt.threadId ? { status: 'LOST' } : { status: 'NOT_STARTED' }
}

// ---- commands ----

function options(args) {
  const out = { command: args[0] || 'help' }
  for (let i = 1; i < args.length; i++) {
    const name = args[i]
    if (name === '--dry-run') out.dryRun = true
    else if (name === '--no-repo') out.noRepo = true
    else if (name === '--verified') out.verified = true
    else if (/^--(codex-home|repo|ref|branch|env|prompt-file|request-id|model|effort|into|timeout)$/.test(name) && args[i + 1] && !args[i + 1].startsWith('--')) out[name.slice(2)] = args[++i]
    else throw new Error(`unknown or incomplete argument: ${name}`)
  }
  return out
}

function receiptPath(tasks, id) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id || '')) throw new Error('Pass a valid request id with --request-id.')
  return path.join(tasks, `${id}.json`)
}

// One message to the cloud, in a client of its own that outlives this process. Resolves once the turn runs or the client has ended.
async function start(context, receipt, prompt, extra) {
  const base = path.join(context.tasks, `${receipt.requestId}.${receipt.runs.length + 1}`)
  const files = { events: `${base}.jsonl`, stderr: `${base}.stderr` }
  const [stdout, stderr] = [fs.openSync(files.events, 'w', 0o600), fs.openSync(files.stderr, 'w', 0o600)]
  const child = spawn(context.bin, ['exec', '--cloud', ...LOGIN, '--skip-git-repo-check', '--json', ...extra, '-'], { cwd: os.tmpdir(), env: context.env, detached: true, stdio: ['pipe', stdout, stderr] })
  let ended = false
  child.once('error', () => { ended = true })
  child.once('exit', () => { ended = true })
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  receipt.runs.push({ ...files, pid: child.pid, startedAt: new Date().toISOString() })
  save(receiptPath(context.tasks, receipt.requestId), receipt)
  for (const until = Date.now() + 180000; Date.now() < until && !ended && !readRun(read(files.events)).started; ) await sleep(500)
  child.unref()
  fs.closeSync(stdout)
  fs.closeSync(stderr)
  return { ended, stderr: read(files.stderr), ...readRun(read(files.events)) }
}

async function launch(opts, context) {
  const { cfg, tasks } = context
  const chosen = modelArgs({ model: opts.model || cfg.openai.model, effort: opts.effort || cfg.openai.effort }, readDefaults(context.home))
  if (!opts.noRepo === !opts.repo) throw new Error('Pass either --repo <dir> with --ref, or --no-repo.')
  const requestId = opts['request-id'] || `codex-${new Date().toISOString().slice(0, 19).replace(/\D/g, '')}-${crypto.randomBytes(2).toString('hex')}`
  const receiptFile = receiptPath(tasks, requestId)
  let version = null
  let transport = null
  let repo = null
  let entry = null
  if (opts.repo) {
    repo = fs.realpathSync(opts.repo)
    const repository = githubRepository(git(repo, ['remote', 'get-url', cfg.remote]))
    entry = environmentFor(context.environments, repository, opts.branch)
    version = { repository, ref: opts.ref, commit: preflight(repo, opts.ref, cfg.remote) }
    if (opts.branch) {
      git(repo, ['check-ref-format', '--branch', opts.branch])
      if ([...cfg.protectedBranches, cfg.baseBranch, cfg.releaseBranch, 'HEAD'].includes(opts.branch)) throw new Error(`${opts.branch} is a shared branch, give the task its own`)
      transport = `claude/mission-${opts.branch.replaceAll('/', '-')}-${requestId.slice(-20)}` // the name mission-in-cloud.sh collect accepts
    }
  }
  const prompt = promptFor(readTask(opts['prompt-file']), version, transport, cfg)
  if (context.quota && context.quota.usedPercent >= cfg.openai.quotaStop) {
    throw new Error(`The account is at ${context.quota.usedPercent} % of its quota (reset ${context.quota.resetsAt}). No task was submitted.`)
  }
  const receipt = {
    requestId, engine: context.version, codexHome: context.home, environmentId: entry?.environmentId || null, ...version, transport,
    branch: opts.branch || null, repo, remote: cfg.remote, model: chosen.model || null, effort: chosen.effort || null,
    promptHash: crypto.createHash('sha256').update(prompt).digest('hex'), createdAt: new Date().toISOString(), threadId: null, state: 'submission-unknown', runs: [],
  }
  if (transport) receipt.who = `${git(repo, ['config', 'user.name'])} <${git(repo, ['config', 'user.email'])}>`
  if (opts.dryRun) return console.log(JSON.stringify({ ...receipt, state: 'dry-run', quota: context.quota, arguments: chosen.args, prompt }, null, 2))
  fs.mkdirSync(tasks, { recursive: true, mode: 0o700 })
  try {
    fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    throw new Error(`Request id already used: read it with status --request-id ${requestId}. Nothing was submitted again.`)
  }
  fs.writeFileSync(path.join(tasks, `${requestId}.prompt.md`), prompt, { mode: 0o600 })
  let run
  let failure
  for (let attempt = 1; attempt <= 3; attempt++) {
    run = await start(context, receipt, prompt, [...(entry ? ['--env', entry.environmentId] : []), ...chosen.args])
    failure = run.started ? null : startFailure(run.stderr, run.threadId)
    if (!failure?.retry) break
    await sleep(3000 * attempt)
  }
  receipt.threadId = run.threadId
  receipt.state = failure ? failure.kind.toLowerCase() : 'submitted'
  save(receiptFile, receipt)
  if (failure) throw new Error(`STATUS=${failure.kind}\n${failure.text}\n${run.stderr.trim().slice(-500)}\nReceipt: ${receiptFile}`)
  const seen = spawnSync('python3', [path.join(__dirname, 'codex-thread-model.py'), context.bin, context.home, run.threadId], { encoding: 'utf8', timeout: 60000 })
  const real = /REAL_MODEL=(\S+) REAL_EFFORT=(\S+)/.exec(seen.stdout || '')
  Object.assign(receipt, { realModel: real?.[1] || null, realEffort: real?.[2] || null })
  save(receiptFile, receipt)
  const self = `node ${JSON.stringify(__filename)}`
  console.log(
    [
      `CLOUD_THREAD=${run.threadId}`,
      `REQUEST_ID=${requestId}`,
      `QUOTA=${context.quota ? `${context.quota.usedPercent} % used` : 'not reported'}`,
      `REAL_MODEL=${real ? `${real[1]} ${real[2]}` : 'not read'}`,
      `FOLLOW=CODEX_HOME=${JSON.stringify(context.home)} ${JSON.stringify(context.bin)} resume --cloud ${run.threadId}`,
      `RECEIPT=${receiptFile}`,
      `WAIT_CMD=${self} wait --request-id ${requestId}`,
      ...(transport ? [`COLLECT_CMD=${self} collect --request-id ${requestId}`] : []),
    ].join('\n'),
  )
  if (real && ((chosen.model && real[1] !== chosen.model) || (chosen.effort && real[2] !== chosen.effort))) {
    console.error(`STATUS=WRONG_MODEL asked ${chosen.model} ${chosen.effort}, the cloud runs ${real[1]} ${real[2]}. The task is running: do not count it as the model you asked for.`)
    process.exitCode = 5
  }
}

async function wait(receipt, context, seconds) {
  const until = Date.now() + seconds * 1000
  for (;;) {
    const now = stateOf(receipt)
    if (now.status !== 'RUNNING' && now.status !== 'LOST') return now
    if (Date.now() > until) return { status: 'TIMEOUT', message: 'Still at work in the cloud: run the same command again.' }
    if (now.status === 'RUNNING') {
      await sleep(5000)
      continue
    }
    // The local client died. A thread at work refuses a new message, which is the free way to know; at rest, it sends its report again.
    const run = await start(context, receipt, RESEND, ['--ignore-user-config', 'resume', receipt.threadId])
    if (run.started) continue
    receipt.runs.pop()
    save(receiptPath(context.tasks, receipt.requestId), receipt)
    if (!/already has an active turn/.test(run.stderr)) return { status: 'FAILED', message: `The cloud thread could not be read again: ${run.stderr.trim().slice(-300)}` }
    await sleep(60000)
  }
}

// Every check on the commits (author, base, headers, env files, checksum) is the one of the Claude missions.
function collect(receipt, into, tasks) {
  if (!receipt.transport) throw new Error('This task was read-only: it has a report, no commit.')
  const now = stateOf(receipt)
  if (now.status !== 'DONE') throw new Error(`Nothing to collect yet: ${now.status}. Run wait first.`)
  const mission = path.join(tasks, `${receipt.requestId}.mission`)
  fs.writeFileSync(path.join(tasks, `${receipt.requestId}.report.md`), `${now.report}\n`, { mode: 0o600 })
  if (!fs.existsSync(mission)) fs.writeFileSync(mission, missionFile(receipt, path.dirname(git(receipt.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']))), { mode: 0o600 })
  const env = { ...process.env, MISSION_WAITER: path.join(__dirname, 'codex-saved-report.py'), CODEX_CLOUD_TASKS: tasks }
  const done = spawnSync('zsh', [path.join(__dirname, 'mission-in-cloud.sh'), 'collect', ...(into ? ['--into', into] : []), mission], { stdio: 'inherit', env })
  process.exitCode = done.status ?? 1
}

function missionFile(receipt, main) {
  const fields = { SESSION: receipt.requestId, ACCOUNT: 'openai', REPO: main, REMOTE: receipt.remote, BASE: receipt.commit, BRANCH: receipt.branch, TRANSPORT: receipt.transport, WHO: receipt.who }
  return Object.entries(fields).map(([key, value]) => `${key}=${value}\n`).join('')
}

async function main(args = process.argv.slice(2)) {
  const opts = options(args)
  if (opts.command === 'help') return console.log(read(__filename).split('\n').slice(1, 14).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'))
  if (!COMMANDS.includes(opts.command)) throw new Error('unknown command')
  const cfg = loadConfig()
  const tasks = path.join(cfg.tasksDir, 'codex')
  if (opts.command === 'list') {
    for (const file of (fs.existsSync(tasks) ? fs.readdirSync(tasks) : []).filter((name) => name.endsWith('.json')).sort()) {
      const receipt = load(path.join(tasks, file))
      console.log([stateOf(receipt).status, receipt.requestId, receipt.repository || 'no repository', receipt.threadId || '-'].join('\t'))
    }
    return
  }
  const receipt = ['wait', 'status', 'say', 'collect'].includes(opts.command) ? load(receiptPath(tasks, opts['request-id'])) : null
  if (opts.command === 'status') return console.log(`STATUS=${stateOf(receipt).status}\nCLOUD_THREAD=${receipt.threadId}`)
  if (opts.command === 'collect') return collect(receipt, opts.into, tasks)

  const home = receipt?.codexHome || codexHome(opts['codex-home'], cfg)
  const env = childEnv(home)
  const engine = findEngine(cfg)
  const account = await readAccount(engine.bin, env)
  const registry = fs.existsSync(cfg.openai.environmentsFile) ? load(cfg.openai.environmentsFile) : {}
  const environments = registry[account.email] || {}
  const context = { cfg, tasks, home, env, ...engine, quota: account.quota, environments }
  if (opts.command === 'check') {
    const repositories = Object.entries(environments).map(([repository, e]) => ({ repository, verified: e.verified === true }))
    return console.log(JSON.stringify({ account: account.email, plan: account.plan, quota: account.quota, engine: engine.version, defaults: readDefaults(home), repositories }, null, 2))
  }
  if (opts.command === 'launch') return launch(opts, context)
  if (opts.command === 'say') {
    if (!receipt.threadId) throw new Error('This task never opened a cloud thread.')
    if (stateOf(receipt).status === 'RUNNING') throw new Error('The thread is at work: wait for its report first.')
    const run = await start(context, receipt, readTask(opts['prompt-file']), ['--ignore-user-config', 'resume', receipt.threadId])
    if (!run.started) {
      receipt.runs.pop()
      save(receiptPath(tasks, receipt.requestId), receipt)
      throw new Error(`The message was not accepted: ${run.stderr.trim().slice(-300)}`)
    }
    return console.log(`SENT=1\nCLOUD_THREAD=${receipt.threadId}`)
  }
  if (opts.command === 'wait') {
    const now = await wait(receipt, context, Number(opts.timeout) || 6900)
    if (now.report) fs.writeFileSync(path.join(tasks, `${receipt.requestId}.report.md`), `${now.report}\n`, { mode: 0o600 })
    const model = receipt.realModel ? `${receipt.realModel} ${receipt.realEffort}` : 'not read'
    console.log(`STATUS=${now.status}\nCLOUD_THREAD=${receipt.threadId}\nREAL_MODEL=${model}\n--- ${now.report ? 'report' : 'last message, not a report'} ---\n${now.report || now.message || ''}`)
    process.exitCode = now.status === 'DONE' ? 0 : 2
    return
  }
  // configure
  if (!opts.repo) throw new Error('Pass the local repository folder with --repo.')
  const repository = githubRepository(git(fs.realpathSync(opts.repo), ['remote', 'get-url', cfg.remote]))
  if (!/^[A-Za-z0-9_~-]{8,220}$/.test(opts.env || '')) throw new Error('Pass the environment id shown by the Codex Cloud settings with --env.')
  registry[account.email] = { ...environments, [repository]: { environmentId: opts.env, verified: opts.verified === true, recordedAt: new Date().toISOString() } }
  fs.mkdirSync(path.dirname(cfg.openai.environmentsFile), { recursive: true })
  save(cfg.openai.environmentsFile, registry)
  console.log(opts.verified ? `Recorded as verified: ${repository}.` : `Recorded, not verified: ${repository}. Launch a small read-only task in it, read its report, then record it again with --verified.`)
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message)
    process.exitCode = 1
  })
}

module.exports = { codexHome, childEnv, enginePath, quotaOf, readDefaults, modelArgs, githubRepository, environmentFor, preflight, promptFor, readTask, readRun, reportOf, startFailure, stateOf, options, missionFile }

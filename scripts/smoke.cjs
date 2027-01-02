// Drives the real built app in a throwaway home: sends a message, reads the streamed reply, writes while a long command
// runs, answers a question from the Activity panel, opens a group, types a login an agent asked for, sees an agent
// save logins itself, keeps a conversation in quick access, has one conversation report to another, reads the routines,
// changes a setting and looks at the Load Manager while heavy commands run. A scripted engine stands in for Claude Code
// and a script for the remote machines, so nothing is signed in, sent or billed. It opens windows, so it only runs on a
// build machine:
//   npx electron-vite build && CI=1 npx electron scripts/smoke.cjs
// Screenshots and result.json land in test/screenshots/smoke (or SMOKE_OUT).
'use strict'
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const SECRET = 'smoke-S3cret-phrase'
const LEAD = '11111111-1111-4111-8111-111111111111', WORKER = '22222222-2222-4222-8222-222222222222'

if (process.argv.includes('--engine')) engine(process.argv.slice(process.argv.indexOf('--engine') + 1))
else if (!process.env.CI) {
  console.error('smoke: this opens Apex windows and would disturb whoever uses this Mac. It only runs where CI is set.')
  process.exit(2)
} else smoke()

// ---- The scripted engine: the part of Claude Code's stream-json protocol that Apex uses ----

function engine(args) {
  const say = (message) => process.stdout.write(JSON.stringify(message) + '\n')
  if (args[0] === '--version') return void process.stdout.write('2.1.300 (Claude Code)\n')
  if (args[0] === 'auth') return void say({ loggedIn: true, email: 'smoke@example.com', orgId: 'org-smoke', orgName: 'Smoke', subscriptionType: 'max' })
  const flag = (name) => args[args.indexOf(name) + 1]
  const session = args.includes('--session-id') ? flag('--session-id') : flag('--resume')
  const folder = join(process.env.HOME, '.claude', 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'))
  const uuid = () => require('node:crypto').randomUUID()
  const record = (entry) => {
    if (args.includes('--no-session-persistence')) return
    mkdirSync(folder, { recursive: true })
    appendFileSync(join(folder, `${session}.jsonl`), JSON.stringify({ ...entry, sessionId: session, cwd: process.cwd(), timestamp: new Date().toISOString() }) + '\n')
  }
  const answer = (text) => {
    const id = `msg_${uuid()}`, model = 'claude-opus-5-6', stream = (event) => say({ type: 'stream_event', event, session_id: session, parent_tool_use_id: null })
    stream({ type: 'message_start', message: { id, model, usage: { input_tokens: 10, output_tokens: 1 } } })
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    for (const word of text.split(/(?<= )/)) stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: word } })
    const entry = { type: 'assistant', uuid: uuid(), parent_tool_use_id: null, message: { id, model, role: 'assistant', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } } }
    record(entry)
    say({ ...entry, session_id: session })
    say({ type: 'result', subtype: 'success', is_error: false, result: text, queued_turn_count: 0, uuid: uuid(), session_id: session })
  }
  /** A command that never ends by itself: a message sent meanwhile is only read once Apex has it moved to the background. */
  let waiting = null
  const command = { task_id: 'long', task_type: 'local_bash', description: 'The long command' }
  const long = () => {
    waiting = []
    say({ type: 'assistant', uuid: uuid(), session_id: session, parent_tool_use_id: null, message: { id: `msg_${uuid()}`, model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_long', name: 'Bash', input: { command: 'sleep 600', description: command.description } }] } })
    say({ type: 'system', subtype: 'task_started', ...command, tool_use_id: 'toolu_long', is_backgrounded: false, session_id: session })
  }
  const moved = () => {
    const texts = waiting
    waiting = null
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: [command], session_id: session })
    say({ type: 'user', uuid: uuid(), session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_long', content: 'Moved to the background.' }] } })
    answer(`Answered while it runs: ${texts.join(', ')}`)
  }
  const ended = () => {
    say({ type: 'system', subtype: 'task_notification', task_id: command.task_id, status: 'completed', session_id: session })
    say({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: session })
    answer('The long command ended.')
  }
  /** What an agent does when a site is not in the vault: calls Apex's local tool, then says what came back. */
  const askLogin = async () => {
    const config = flag('--mcp-config'), server = JSON.parse(config.startsWith('{') ? config : readFileSync(config, 'utf8')).mcpServers.relais_browser
    const conversation_id = /conversation_id="([^"]+)"/.exec(args.join(' '))[1]
    const reply = await fetch(server.url, {
      method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_vault_request', arguments: { conversation_id, site: 'example.com', label: 'Example shop', reason: 'To download your invoice.' } } })
    })
    const { result } = await reply.json(), text = result.content[0].text
    answer(JSON.stringify(result).includes(SECRET) ? 'The password came back to the agent.' : `Login request: ${result.isError ? text : JSON.parse(text).status}.`)
  }
  /** An agent saves a login the user gave it, and creates one for a new account: no pop-up, no password shown. */
  const saveLogins = async () => {
    const config = flag('--mcp-config'), server = JSON.parse(config.startsWith('{') ? config : readFileSync(config, 'utf8')).mcpServers.relais_browser
    const conversation_id = /conversation_id="([^"]+)"/.exec(args.join(' '))[1], seen = []
    for (const [index, login] of [{ site: 'given.example', username: 'me@example.com', vault_password: SECRET }, { site: 'created.example', username: 'me@example.com', generate: true }].entries()) {
      const input = { conversation_id, ...login }, id = `toolu_vault_${index}`
      say({ type: 'assistant', uuid: uuid(), session_id: session, parent_tool_use_id: null, message: { id: `msg_${uuid()}`, model: 'claude-opus-5-6', role: 'assistant', content: [{ type: 'tool_use', id, name: 'mcp__relais_browser__browser_vault_save', input }] } })
      const reply = await fetch(server.url, {
        method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_vault_save', arguments: input } })
      })
      const { result } = await reply.json(), text = result.content[0].text
      say({ type: 'user', uuid: uuid(), session_id: session, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } })
      seen.push(JSON.stringify(result).includes(SECRET) ? 'the password came back' : result.isError ? text : JSON.parse(text).status)
    }
    answer(`Logins: ${seen.join(', ')}.`)
  }
  /** The same password on another address: the agent finds the login in the vault and proposes it. */
  const reuseLogin = async () => {
    const config = flag('--mcp-config'), server = JSON.parse(config.startsWith('{') ? config : readFileSync(config, 'utf8')).mcpServers.relais_browser
    const conversation_id = /conversation_id="([^"]+)"/.exec(args.join(' '))[1]
    const call = async (name, input) => {
      const reply = await fetch(server.url, {
        method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { conversation_id, ...input } } })
      })
      const { result } = await reply.json(), text = result.content[0].text
      if (JSON.stringify(result).includes(SECRET)) throw Error('the password came back')
      if (result.isError) throw Error(text)
      return JSON.parse(text)
    }
    const [entry] = (await call('browser_vault_list', { query: 'given.example' })).entries
    const { status, entries } = await call('browser_vault_request', { site: 'https://signin.example/login', label: 'Sign-in', reason: 'To download your invoice.', entry_id: entry.id })
    answer(`Reused login: ${status}, ${entries?.[0].domains.join()}.`)
  }
  /** A worker tells the organizer twice. The organizer has nothing to say to the user about it. */
  const report = async () => {
    const config = flag('--mcp-config'), server = JSON.parse(config.startsWith('{') ? config : readFileSync(config, 'utf8')).mcpServers.relais_browser
    const conversation_id = /conversation_id="([^"]+)"/.exec(args.join(' '))[1]
    for (const [index, message] of ['First report: the folder is ready.', 'Second report: the archive is ready.'].entries()) {
      const reply = await fetch(server.url, {
        method: 'POST', headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_conversation_message', arguments: { conversation_id, target_id: LEAD, message, request_id: `report-${index}` } } })
      })
      const { result } = await reply.json()
      if (result.isError) throw Error(result.content[0].text)
    }
    answer('Reported twice.')
  }
  const silent = () => say({ type: 'result', subtype: 'success', is_error: false, result: '', queued_turn_count: 0, uuid: uuid(), session_id: session })
  /** Heavy commands, started the way Claude Code starts them: one shell each, after the file Apex names. */
  const heavy = async () => {
    const start = (line) => require('node:child_process').spawn('/bin/zsh', ['-c', `[ -z "$CLAUDE_ENV_FILE" ] || . "$CLAUDE_ENV_FILE"; node node_modules/${line}`], { stdio: 'ignore' })
    // A small build machine may never have room for the build: it only shows a command that stays there.
    const build = start('next/dist/bin/next build')
    const codes = await Promise.all(['vitest/vitest.mjs run', 'typescript/bin/tsc --noEmit'].map((line) => new Promise((resolve) => start(line).on('close', resolve))))
    build.kill()
    answer(`Heavy commands ended with ${codes.join(', ')}.`)
  }
  const question = { questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main' }, { label: 'release' }] }] }
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request') {
      const response = message.request.subtype === 'initialize' ? { account: { email: 'smoke@example.com' }, models: [], commands: [] } : {}
      say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
      if (message.request.subtype === 'background_tasks' && waiting) moved()
    } else if (message.type === 'control_response') {
      answer(`You chose ${message.response.response.updatedInput.answers['Which branch?']}.`)
    } else if (message.type === 'user') {
      const content = message.message.content, text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')
      record({ type: 'user', uuid: message.uuid, message: message.message })
      if (waiting) waiting.push(text)
      else if (text.includes('Run the long command')) long()
      else if (text.includes('Ask me')) say({ type: 'control_request', request_id: uuid(), request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: question } })
      else if (text.includes('End it now')) ended()
      else if (text.includes('Check everything')) void heavy()
      else if (text.includes('Save my logins')) saveLogins().catch((error) => answer(`Logins failed: ${error}`))
      else if (text.includes('Report to the organizer')) report().catch((error) => answer(`Report failed: ${error}`))
      else if (text.includes('[Message from Apex conversation:')) silent()
      else if (text.includes('Sign in there too')) reuseLogin().catch((error) => answer(`Reuse failed: ${error}`))
      else if (text.includes('Log me in')) askLogin().catch((error) => answer(`Login request failed: ${error}`))
      else answer(`The scripted engine read: ${text.slice(0, 40)}`)
    }
  })
}

// ---- The run ----

function smoke() {
  const { app, Notification, safeStorage } = require('electron')
  const root = join(__dirname, '..'), out = process.env.SMOKE_OUT || join(root, 'test', 'screenshots', 'smoke')
  // Not the system's temporary folder: Apex archives conversations that work there.
  const home = mkdtempSync(join(homedir(), '.apex-smoke-')), work = join(home, 'work'), data = join(home, 'data'), bin = join(home, '.local', 'bin')
  for (const dir of [out, work, data, bin, join(home, 'electron')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${__filename}" --engine "$@"\n`)
  chmodSync(join(bin, 'claude'), 0o755)

  // The Load Manager: a project the user allowed, tools that only wait for a file, and a program that plays two machines.
  const release = join(home, 'release'), wait = `const wait = () => require('node:fs').existsSync(${JSON.stringify(release)}) || setTimeout(wait, 100); wait()\n`
  for (const [file, text] of Object.entries({ 'vitest/vitest.mjs': '', 'typescript/bin/tsc': wait, 'next/dist/bin/next': wait })) {
    mkdirSync(join(work, 'node_modules', file, '..'), { recursive: true })
    writeFileSync(join(work, 'node_modules', file), text)
  }
  writeFileSync(join(bin, 'node'), `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "$@"\n`)
  chmodSync(join(bin, 'node'), 0o755)
  const machines = join(home, 'machines.sh')
  writeFileSync(machines, `#!/bin/sh
case "$1" in
  info) echo '{"name":"Build machines","machines":[{"id":"one","name":"Machine 1","state":"ready","places":8,"free":8},{"id":"two","name":"Machine 2","state":"ready","places":8,"free":8}]}' ;;
  run)
    while [ "$1" != -- ]; do [ "$1" != --result ] || result=$2; shift; done
    echo '{"started":true,"finished":false,"exit":null}' > "$result"
    while [ ! -e "${release}" ]; do sleep 0.1; done
    echo '{"started":true,"finished":true,"exit":0}' > "$result" ;;
esac
`)
  chmodSync(machines, 0o755)
  require('node:child_process').execFileSync('/usr/bin/git', ['init', '-q'], { cwd: work })

  // Nothing here may reach a real home, keychain or notification center.
  process.env.HOME = home
  process.env.RELAIS_DATA_DIR = data
  process.env.APEX_TELEMETRY = '0'
  app.setPath('userData', join(home, 'electron'))
  app.commandLine.appendSwitch('use-mock-keychain')
  safeStorage.isEncryptionAvailable = () => true
  safeStorage.encryptString = (text) => Buffer.from(text, 'utf8')
  safeStorage.decryptString = (bytes) => bytes.toString('utf8')
  const pings = []
  Notification.isSupported = () => true
  Notification.prototype.show = function () { pings.push({ title: this.title, body: this.body }) }

  const now = Date.now(), conversation = (title, more) => ({ createdInRelais: true, accountId: 'cli', cwd: work, title, createdAt: now, lastActivityAt: now, ...more })
  writeFileSync(join(data, 'state.json'), JSON.stringify({
    version: 1, prefsVersion: 3,
    accounts: [{ id: 'cli', label: 'Smoke', letter: 'S', color: '#D97757', provider: 'claude', kind: 'cli', configDir: null, loggedIn: true, email: 'smoke@example.com' }],
    sessions: { [LEAD]: conversation('Organizer'), [WORKER]: conversation('Grouped worker', { coordinatorId: LEAD }) },
    prefs: { setupCompleted: true, language: 'en', defaultAccountId: 'cli', defaultMode: 'default', lastCwd: work, recentCwds: [work], expandedOrganizers: [LEAD],
      loadManager: { connector: machines, allowedProjects: [{ folder: realpathSync(work), origin: null }] } }
  }))

  // Never due during the run: three days from now, armed now.
  writeFileSync(join(data, 'routines.json'), JSON.stringify({ routines: [{ id: 'weekly', name: 'Weekly backup check', targetId: LEAD, prompt: 'Check the backup.', cron: `10 3 * * ${(new Date().getDay() + 3) % 7}`, enabled: true, after: now, rank: 0, runs: [] }] }))

  const steps = [], rendererErrors = []
  let win, shots = 0
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const js = (source) => win.webContents.executeJavaScript(source, true)
  const until = async (what, source, ms = 20_000) => {
    for (const end = Date.now() + ms; ;) {
      const value = await (typeof source === 'function' ? source() : js(source))
      if (value) return value
      if (Date.now() > end) throw Error(`Timed out: ${what}`)
      await pause(100)
    }
  }
  const shot = async (name) => writeFileSync(join(out, `${++shots}-${name}.png`), (await win.webContents.capturePage()).toPNG())
  const step = async (name, run) => {
    const started = Date.now()
    await run()
    await pause(300)
    await shot(name.replace(/\W+/g, '-').toLowerCase())
    steps.push({ name, ms: Date.now() - started })
    console.log(`smoke: ok, ${name}`)
  }
  /** A real click where the element is, so a covered or off-screen control fails here as it would for the user. */
  const click = async (what, find) => {
    const at = await until(what, `(() => { const el = ${find}; if (!el || el.disabled) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(), x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2), top = document.elementFromPoint(x, y); return r.width && top && (el === top || el.contains(top) || top.contains(el)) ? { x, y } : null })()`)
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 })
  }
  const byText = (selector, text) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.textContent.trim().startsWith(${JSON.stringify(text)}))`
  const page = (text) => `document.body.innerText.includes(${JSON.stringify(text)})`
  const pressReturn = () => { for (const type of ['keyDown', 'char', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Return' }) }
  const send = async (text) => {
    await click('the composer', `document.querySelector('.composer textarea')`)
    // A click is only sent: on a slow machine the text would arrive before the cursor, and be lost.
    await until('the cursor in the composer', `document.activeElement === document.querySelector('.composer textarea')`)
    await win.webContents.insertText(text)
    await until('the typed text', `document.querySelector('.composer textarea').value === ${JSON.stringify(text)}`)
    pressReturn()
  }

  const run = async () => {
    await step('start', () => until('the interface', `!!document.querySelector('.accounts-button') && !!document.querySelector('.composer textarea')`, 60_000))
    await step('send and read the reply', async () => {
      await send('Hello from the smoke run')
      await until('the reply', page('The scripted engine read: Hello from the smoke run'), 60_000)
      await until('the end of the turn', `window.relais.boot().then((b) => b.sessions.length === 3 && b.sessions.every((s) => s.status === 'idle'))`)
      await until('the interface to show the end of the turn', `!document.querySelector('.composer .stop')`)
    })
    await step('a message gets its answer while a long command runs', async () => {
      await send('Run the long command')
      await until('the command under way', `!!document.querySelector('.composer .stop')`)
      await send('Where are we?')
      await until('the answer', page('Answered while it runs: Where are we?'))
      await until('the command still running, in the background', `window.relais.boot().then((b) => b.sessions.some((s) => s.status === 'idle' && s.background?.count === 1))`)
      await until('its name above the composer', page('The long command'))
    })
    await step('the long command ends', async () => {
      await send('End it now')
      await until('its end', page('The long command ended.'))
      await until('nothing left in the background', `window.relais.boot().then((b) => b.sessions.every((s) => s.status === 'idle' && !s.background?.count))`)
      await until('the interface to show the end of the turn', `!document.querySelector('.composer .stop')`)
    })
    await step('a question shows in its conversation', async () => {
      await send('Ask me something')
      await until('the question', page('Which branch?'))
      if (pings.length) throw Error(`Nothing should notify while the conversation is on screen, got ${JSON.stringify(pings)}`)
    })
    await step('open the group from the sidebar', async () => {
      await until('the grouped conversation', `!!document.querySelector('.organizer-children .row[data-session-id="${WORKER}"]')`)
      await click('the organizer', `document.querySelector('.row[data-session-id="${LEAD}"]')`)
      await until('the organizer opened', `!!document.querySelector('.row.active[data-session-id="${LEAD}"]') && !!document.querySelector('.composer textarea') && !${page('Which branch?')}`)
    })
    await step('answer from the Activity panel', async () => {
      await click('Activity', `document.querySelector('.activity-navigation')`)
      await until('the question in the panel', `!!document.querySelector('.activity-requests')?.textContent.includes('Which branch?')`)
    })
    await step('the answer reaches the engine', async () => {
      await click('an option', byText('.activity-requests .q-option', 'release'))
      await click('the answer button', `document.querySelector('.activity-requests .btn.primary')`)
      await until('the card to leave', `!document.querySelector('.activity-requests')`)
      await until('the end of the turn', `window.relais.boot().then((b) => b.sessions.every((s) => s.status === 'idle'))`)
      await until('the panel to show the end of the turn', `/0 running/.test(document.querySelector('.activity-modal').innerText) && /0 waiting/.test(document.querySelector('.activity-modal').innerText)`)
      if (pings.length !== 1 || !pings[0].body.includes('You chose release.')) throw Error(`Expected one notification, for the finished answer, got ${JSON.stringify(pings)}`)
      await click('Close', `document.querySelector('.activity-modal .modal-head .icon-button')`)
    })
    await step('an agent asks for a login', async () => {
      await send('Log me in')
      await until('the pop-up', `!!document.querySelector('dialog.vault-request[open]')`)
      await until('its name, site and reason', `['Example shop', 'example.com', 'To download your invoice.'].every((text) => document.querySelector('dialog.vault-request').innerText.includes(text))`)
      await until('the cursor in the username', `document.activeElement?.name === 'apex-login'`)
    })
    await step('the login is saved and the agent goes on', async () => {
      await win.webContents.insertText('smoke@example.com')
      pressReturn()
      await until('the cursor in the password', `document.activeElement?.name === 'apex-password'`)
      await win.webContents.insertText(SECRET)
      pressReturn()
      await until('the pop-up to close', `!document.querySelector('dialog.vault-request')`)
      await until('the agent to go on', page('Login request: saved.'))
      const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name))
      const readable = files.filter((file) => readFileSync(file).includes(SECRET))
      if (readable.length) throw Error(`The password is readable in ${readable.join(', ')}`)
    })
    await step('an agent saves logins itself', async () => {
      await send('Save my logins')
      await until('both logins', page('Logins: saved, saved.'))
      if (await js(`!!document.querySelector('dialog.vault-request')`)) throw Error('A pop-up opened')
      // Unfold the reply, then each action in it: what the agent sent is there, with the password hidden.
      for (const head of ['.process-head', '.tool-head']) {
        await until(`${head} in the reply`, `!!document.querySelector('${head}')`)
        await js(`document.querySelectorAll('${head}[aria-expanded="false"]').forEach((item) => item.click())`)
      }
      await until('the hidden password', `[...document.querySelectorAll('.tool-pre')].some((item) => item.innerText.includes('given.example') && item.innerText.includes('\u2022\u2022\u2022\u2022'))`)
      if ((await js(`document.documentElement.outerHTML`)).includes(SECRET)) throw Error('The password shows in the conversation')
      const files = readdirSync(data, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => join(file.parentPath, file.name))
      const readable = files.filter((file) => readFileSync(file).includes(SECRET))
      if (readable.length) throw Error(`The password is readable in ${readable.join(', ')}`)
    })
    await step('a saved password is offered for a new site', async () => {
      await send('Sign in there too')
      await until('the pop-up', `!!document.querySelector('dialog.vault-request[open]')`)
      await until('the login and the site', `['given.example', 'me@example.com', 'signin.example'].every((text) => document.querySelector('.vault-request-reuse')?.innerText.includes(text))`)
      if (await js(`!!document.querySelector('dialog.vault-request input')`)) throw Error('There is something to type')
      // Return must never send a password by accident.
      pressReturn()
      await pause(500)
      if (!(await js(`!!document.querySelector('dialog.vault-request[open]')`))) throw Error('Return answered the pop-up')
    })
    await step('one click and the agent goes on', async () => {
      await until('the button', `document.querySelector('dialog.vault-request .btn.primary')?.disabled === false`)
      await click('Use this password', `document.querySelector('dialog.vault-request .btn.primary')`)
      await until('the pop-up to close', `!document.querySelector('dialog.vault-request')`)
      await until('the agent to go on', page('Reused login: saved, signin.example.'))
      if ((await js(`document.documentElement.outerHTML`)).includes(SECRET)) throw Error('The password shows in the conversation')
    })
    await step('a conversation stays in quick access', async () => {
      await click('the grouped conversation', `document.querySelector('.row[data-session-id="${WORKER}"]')`)
      await until('the grouped conversation opened', `!!document.querySelector('.row.active[data-session-id="${WORKER}"]')`)
      await js(`(() => { const row = document.querySelector('.row[data-session-id="${LEAD}"]'), box = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.x + 40, clientY: box.y + 10 })) })()`)
      await click('Add to quick access', byText('[role="menuitem"]', 'Add to quick access'))
      await click('its button', byText('.sidebar-shortcuts button', 'Organizer'))
      await until('the conversation opened', `!!document.querySelector('.row.active[data-session-id="${LEAD}"]') && document.querySelector('.shortcut-conversation').getAttribute('aria-current') === 'page'`)
    })
    await step('messages between conversations stay on one line', async () => {
      await click('the grouped conversation', `document.querySelector('.row[data-session-id="${WORKER}"]')`)
      await until('the grouped conversation opened', `!!document.querySelector('.row.active[data-session-id="${WORKER}"]')`)
      await send('Report to the organizer')
      await until('both reports sent', page('Reported twice.'))
      await click('the organizer', `document.querySelector('.row[data-session-id="${LEAD}"]')`)
      const run = byText('.traffic-run .traffic-toggle', '2 messages from other conversations')
      await until('one line for both', `!!${run} && !document.querySelector('.messages .bubble')?.innerText.includes('Message from Apex conversation')`)
      if (await js(page('First report'))) throw Error('A folded message shows')
      await click('that line', run)
      await until('one line each', `[...document.querySelectorAll('.traffic-line')].filter((line) => line.getClientRects().length && line.innerText.includes('Grouped worker') && line.getBoundingClientRect().height < 30).length === 2`)
    })
    await step('the routines and their state', async () => {
      await click('Routines', byText('.sidebar-shortcuts button', 'Routines'))
      await until('the routine and its state', `['Weekly backup check', 'Not run yet'].every((text) => document.querySelector('.recurrences-modal .routines')?.innerText.includes(text))`)
    })
    await step('add account providers include xAI Grok', async () => {
      await click('Close', `document.querySelector('.recurrences-modal .modal-head .icon-button')`)
      await click('Settings', `document.querySelector('.settings-button')`)
      await click('Add account', `document.querySelector('[data-testid="add-account-toggle"]')`)
      await until('xAI Grok providers', `['xAI · Grok', 'xAI · Grok API'].every((text) => document.querySelector('.add-account .provider-tabs')?.innerText.includes(text))`)
      await click('xAI · Grok', byText('.add-account .provider-tabs button', 'xAI · Grok'))
      await until('Grok sign-in button', `document.querySelector('.add-account .btn.primary')?.innerText.includes('Grok')`)
    })
    await step('change a setting', async () => {
      await click('General', `document.querySelector('[data-settings-tab="general"]')`)
      const toggle = `${byText('label.toggle-row', 'Only what matters')}?.querySelector('input')`
      await until('the notification choice', `${toggle}?.checked === true`)
      await click('the notification choice', toggle)
      await until('the switch to turn off', `${toggle}?.checked === false`)
      await until('the saved choice', () => ['state.json', 'state.wal.jsonl'].some((file) => existsSync(join(data, file)) && readFileSync(join(data, file), 'utf8').includes('"notifications":"all"')))
    })
    await step('turn the Load Manager on', async () => {
      await click('Modules', `document.querySelector('[data-settings-tab="modules"]')`)
      const toggle = `document.querySelector('[data-module="loadManager"] input[role="switch"]')`
      await until('the module off', `${toggle}?.checked === false`)
      await click('its switch', toggle)
      await until('the module on', `${toggle}?.checked === true && !${toggle}.disabled`)
      await until('its queue and the machines', `window.relais.loadManager().then((view) => view.status === 'on' && view.machines.length === 2 && view.mac.busy !== null)`, 30_000)
      // Its settings are at the end of a long page.
      await js(`document.querySelector('[data-module="loadManager"]').scrollIntoView({ block: 'end' })`)
    })
    await step('the Load Manager says what runs where', async () => {
      await click('Close', `document.querySelector('.settings-modal .modal-head .icon-button')`)
      await send('Check everything')
      await until('two commands on the machines and one that stays', `window.relais.loadManager().then((view) =>
        view.jobs.filter((job) => job.state === 'running' && job.place?.startsWith('machine:')).length === 2 && view.jobs.some((job) => job.kind === 'web-build'))`, 60_000)
      await click('Activity', `document.querySelector('.activity-navigation')`)
      await click('Load Manager', byText('.activity-filter-chip', 'Load Manager'))
      await until('its three commands', `['cores in use', 'Machine 1', 'Machine 2', 'Tests', 'Type check', 'Web build'].every((text) => document.querySelector('.lm-root')?.innerText.includes(text))`)
      // The window may be shorter than the view: the picture starts at its first line.
      await js(`document.querySelector('.lm-summary').scrollIntoView({ block: 'nearest' })`)
    })
    await step('the Load Manager in the dark', async () => {
      if (await js(`window.relais.setAppearance('dark')`) !== true) throw Error('The dark appearance was not applied.')
      await until('dark colours', `matchMedia('(prefers-color-scheme: dark)').matches`)
    })
    await step('the heavy commands end', async () => {
      await js(`window.relais.setAppearance('light')`)
      writeFileSync(release, '')
      await until('the end of both, as the machines reported it', `window.relais.loadManager().then((view) => view.finished.filter((job) => job.end === 'seen' && job.exit === 0).length === 2)`, 60_000)
      await click('Close', `document.querySelector('.activity-modal .modal-head .icon-button')`)
      await until('their exit codes in the conversation', page('Heavy commands ended with 0, 0.'))
    })
    const log = join(home, 'electron', 'main-errors.log')
    const errors = [...rendererErrors, ...(existsSync(log) ? [readFileSync(log, 'utf8')] : [])]
    if (errors.length) throw Error(`Errors during the run:\n${errors.join('\n')}`)
  }

  const finish = async (error) => {
    if (error) {
      console.error(`smoke: FAILED, ${error.stack ?? error}`)
      if (win) await shot('failure').catch(() => undefined)
      const view = win && await js('window.relais.loadManager()').catch(() => undefined)
      if (view) console.error(`The Load Manager at that moment: ${JSON.stringify(view)}`)
    }
    writeFileSync(join(out, 'result.json'), JSON.stringify({ ok: !error, steps, pings, ...(error ? { error: String(error.stack ?? error) } : {}) }, null, 2))
    app.exit(error ? 1 : 0)
  }
  const deadline = setTimeout(() => void finish(Error(`Still running after 6 minutes, last step: ${steps.at(-1)?.name ?? 'none'}`)), 360_000)
  app.on('browser-window-created', (_event, created) => {
    if (win) return
    win = created
    win.webContents.on('console-message', (details) => { if (details.level === 'error') rendererErrors.push(details.message) })
    win.webContents.on('render-process-gone', (_e, details) => rendererErrors.push(`The interface process stopped: ${details.reason}`))
    win.webContents.once('did-finish-load', () => void run().then(() => finish(), finish).finally(() => clearTimeout(deadline)))
  })
  require('../out/main/index.js')
}

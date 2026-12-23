// Drives the real built app in a throwaway home: sends a message, reads the streamed reply, answers a question from
// the Activity panel, opens a group, types a login an agent asked for and changes a setting. A scripted engine stands in
// for Claude Code, so nothing is signed in, sent or billed. It opens windows, so it only runs on a build machine:
//   npx electron-vite build && CI=1 npx electron scripts/smoke.cjs
// Screenshots and result.json land in test/screenshots/smoke (or SMOKE_OUT).
'use strict'
const { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } = require('node:fs')
const { homedir } = require('node:os')
const { join } = require('node:path')

const SECRET = 'smoke-S3cret-phrase'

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
  const question = { questions: [{ question: 'Which branch?', header: 'Branch', options: [{ label: 'main' }, { label: 'release' }] }] }
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request') {
      const response = message.request.subtype === 'initialize' ? { account: { email: 'smoke@example.com' }, models: [], commands: [] } : {}
      say({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } })
    } else if (message.type === 'control_response') {
      answer(`You chose ${message.response.response.updatedInput.answers['Which branch?']}.`)
    } else if (message.type === 'user') {
      const content = message.message.content, text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')
      record({ type: 'user', uuid: message.uuid, message: message.message })
      if (text.includes('Ask me')) say({ type: 'control_request', request_id: uuid(), request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: question } })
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
  const LEAD = '11111111-1111-4111-8111-111111111111', WORKER = '22222222-2222-4222-8222-222222222222'
  writeFileSync(join(data, 'state.json'), JSON.stringify({
    version: 1, prefsVersion: 3,
    accounts: [{ id: 'cli', label: 'Smoke', letter: 'S', color: '#D97757', provider: 'claude', kind: 'cli', configDir: null, loggedIn: true, email: 'smoke@example.com' }],
    sessions: { [LEAD]: conversation('Organizer'), [WORKER]: conversation('Grouped worker', { coordinatorId: LEAD }) },
    prefs: { setupCompleted: true, language: 'en', defaultAccountId: 'cli', defaultMode: 'default', lastCwd: work, recentCwds: [work], expandedOrganizers: [LEAD] }
  }))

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
    await step('change a setting', async () => {
      await click('Settings', `document.querySelector('.settings-button')`)
      await click('General', `document.querySelector('[data-settings-tab="general"]')`)
      const toggle = `${byText('label.toggle-row', 'Only what matters')}?.querySelector('input')`
      await until('the notification choice', `${toggle}?.checked === true`)
      await click('the notification choice', toggle)
      await until('the switch to turn off', `${toggle}?.checked === false`)
      await until('the saved choice', () => ['state.json', 'state.wal.jsonl'].some((file) => existsSync(join(data, file)) && readFileSync(join(data, file), 'utf8').includes('"notifications":"all"')))
    })
    const log = join(home, 'electron', 'main-errors.log')
    const errors = [...rendererErrors, ...(existsSync(log) ? [readFileSync(log, 'utf8')] : [])]
    if (errors.length) throw Error(`Errors during the run:\n${errors.join('\n')}`)
  }

  const finish = async (error) => {
    if (error) { console.error(`smoke: FAILED, ${error.stack ?? error}`); if (win) await shot('failure').catch(() => undefined) }
    writeFileSync(join(out, 'result.json'), JSON.stringify({ ok: !error, steps, pings, ...(error ? { error: String(error.stack ?? error) } : {}) }, null, 2))
    app.exit(error ? 1 : 0)
  }
  const deadline = setTimeout(() => void finish(Error(`Still running after 4 minutes, last step: ${steps.at(-1)?.name ?? 'none'}`)), 240_000)
  app.on('browser-window-created', (_event, created) => {
    if (win) return
    win = created
    win.webContents.on('console-message', (details) => { if (details.level === 'error') rendererErrors.push(details.message) })
    win.webContents.on('render-process-gone', (_e, details) => rendererErrors.push(`The interface process stopped: ${details.reason}`))
    win.webContents.once('did-finish-load', () => void run().then(() => finish(), finish).finally(() => clearTimeout(deadline)))
  })
  require('../out/main/index.js')
}

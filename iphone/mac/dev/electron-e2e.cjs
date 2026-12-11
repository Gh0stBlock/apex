// Integration check of iPhone access inside a real, ISOLATED Apex build (temporary user data, no
// accounts, no login item): switch on, Tailscale, utility-process frontend, QR, refusal of the
// Mac's own connections before TLS, Settings panel, switch off. Never touches the user's Apex data.
//
// Run: ELECTRON_BUILD=<electron-vite outDir> node_modules/.bin/electron iphone/mac/dev/electron-e2e.cjs

const { app, BrowserWindow } = require('electron')
const { mkdtempSync, mkdirSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const tls = require('node:tls')
const net = require('node:net')

const build = process.env.ELECTRON_BUILD
const out = process.env.E2E_SHOTS
const dir = mkdtempSync(join(require('node:os').tmpdir(), 'apex-remote-e2e-'))
mkdirSync(join(dir, 'electron'))
mkdirSync(join(dir, 'data'))
app.setPath('userData', join(dir, 'electron'))
process.env.RELAIS_DATA_DIR = join(dir, 'data')
writeFileSync(join(dir, 'data', 'state.json'), JSON.stringify({ version: 1, prefsVersion: 2, accounts: [], sessions: {}, prefs: {} }))
app.setLoginItemSettings = () => undefined // never register a test binary as a login item
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
const check = (ok, name) => { results.push(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) process.exitCode = 1 }

app.on('browser-window-created', (_, win) => {
  win.webContents.once('did-finish-load', async () => {
    const js = (src) => win.webContents.executeJavaScript(`(async()=>{try{return {ok:true,value:await (${src})}}catch(e){return{ok:false,error:String(e.message||e)}}})()`, true)
    try {
      await pause(800)
      let view = (await js('window.apexRemote.setEnabled(true)')).value
      for (let i = 0; i < 40 && view?.status !== 'on' && view?.status !== 'error'; i++) {
        await pause(250)
        view = (await js('window.apexRemote.state()')).value
      }
      check(view?.status === 'on', `access on (${view?.status}${view?.error ? ': ' + view.error : ''}) at ${view?.host}`)
      const ip = require('node:child_process').execFileSync('/Applications/Tailscale.app/Contents/MacOS/Tailscale', ['ip', '-4'], { encoding: 'utf8' }).trim()
      const started = await js('window.apexRemote.startPairing()')
      if (!started.ok) results.push('DEBUG startPairing ' + started.error)
      const pairing = started.value?.pairing
      check(pairing?.phase === 'open' && pairing.matrix.length >= 25 && !('qr' in pairing), `QR matrix ${pairing?.matrix?.length} rows, no secret text in the window`)

      const outcome = await new Promise((resolve) => {
        const s = tls.connect({ host: ip, port: 47390, rejectUnauthorized: false, servername: view?.host })
        s.on('secureConnect', () => { resolve('tls'); s.destroy() })
        s.on('error', () => resolve('refused'))
        s.on('close', () => resolve('refused'))
        setTimeout(() => resolve('timeout'), 8000)
      })
      check(outcome === 'refused', `the Mac's own connection is refused before TLS (${outcome})`)
      const lanRefused = await new Promise((resolve) => {
        const s = net.connect({ host: '127.0.0.1', port: 47390 })
        s.on('connect', () => { resolve(false); s.destroy() })
        s.on('error', () => resolve(true))
      })
      check(lanRefused, 'nothing listens on loopback')

      for (let i = 0; i < 40 && !(await js('!!document.querySelector(".settings-button")')).value; i++) await pause(250)
      await js('document.querySelector(".settings-button").click()')
      await pause(600)
      let panel = false
      for (let i = 0; i < 20 && !panel; i++) {
        panel = (await js('!!document.querySelector(".remote-panel .remote-qr")')).value
        if (!panel) await pause(250)
      }
      if (!panel) {
        results.push('DEBUG ' + JSON.stringify((await js('[location.href.slice(-40), document.body.innerText.slice(0,300), [...document.querySelectorAll("button")].map(b=>b.className+":"+(b.title||b.textContent)).slice(0,30)]')).value))
        if (out) writeFileSync(join(out, 'debug-window.png'), (await win.capturePage()).toPNG())
      }
      check(panel, 'Settings > iPhone shows the QR')
      if (out) {
        await js('document.querySelector(".remote-panel").scrollIntoView({block:"center"})')
        await pause(300)
        writeFileSync(join(out, 'apex-settings-iphone.png'), (await win.capturePage()).toPNG())
      }
      await js('window.apexRemote.endPairing()')
      view = (await js('window.apexRemote.setEnabled(false)')).value
      check(view?.status === 'off', 'access off')
      await pause(500)
      const closed = await new Promise((resolve) => {
        const s = net.connect({ host: ip, port: 47390 })
        s.on('connect', () => { resolve(false); s.destroy() })
        s.on('error', () => resolve(true))
      })
      check(closed, 'port closed when access is off')
    } catch (e) {
      check(false, String(e))
    }
    console.log(results.join('\n'))
    require('node:fs').rmSync(dir, { recursive: true, force: true }) // temporary data, including the test wallet
    app.exit(process.exitCode ?? 0)
  })
})

require(join(build, 'main/index.js'))
setTimeout(() => { console.log(results.join('\n')); console.error('E2E TIMEOUT'); app.exit(1) }, 60_000).unref()

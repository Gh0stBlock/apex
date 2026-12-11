// Development server: the real remote core and network frontend over a FAKE Apex (fake engines,
// seeded conversations), on the Mac's Tailscale address, with its own throwaway identity and data
// directory. Lets the iPhone app be developed and tested without touching Apex or real accounts.
//
// Build and run (from apex/):
//   npx rolldown iphone/mac/dev/dev-server.ts --platform node --format esm -o /tmp/apex-dev/dev-server.mjs
//   node /tmp/apex-dev/dev-server.mjs [--port 47391] [--allow-self] [--auto-allow]
//
// --allow-self  lets the Mac itself connect (iOS Simulator). Never used by Apex.
// --auto-allow  accepts a pairing without asking (prints the code). Development only.

import { mkdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { FakeApex } from './fake-apex'
import { RemoteCore } from '../src/core'
import { ensurePrivateDir } from '../src/files'
import { loadIdentity } from '../src/identity'
import { directLink } from '../src/link'
import { Frontend } from '../src/server'
import { TailscaleMonitor } from '../src/tailscale'

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const PORT = Number(args[args.indexOf('--port') + 1]) || 47391
const base = join(tmpdir(), 'apex-dev-remote')
const dir = join(base, 'remote')
mkdirSync(base, { recursive: true, mode: 0o700 })
ensurePrivateDir(dir)
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)

const monitor = new TailscaleMonitor((s) => log(s ? `tailscale healthy ${s.ip}` : 'tailscale UNHEALTHY'))
const ts = await monitor.start()
if (!ts) throw new Error('Tailscale is not running')
const id = loadIdentity(dir, ts.dnsName)

// A fake home with a few folders, so the folder picker has something to show.
const home = join(base, 'home')
for (const d of ['projects/code/web-app', 'projects/code/curation-app', 'projects/docs/localization', 'projects/apex', 'Documents']) mkdirSync(join(home, d), { recursive: true })
const apex = new FakeApex(home, { delayMs: 120 })
apex.prefs_.recentCwds = [join(home, 'projects/code/web-app'), join(home, 'projects/apex')]
apex.seed(join(home, 'projects/code/web-app'), 'Bannière earn : hauteur alignée sur le leaderboard', 'acct-n', 3, 3)
apex.seed(join(home, 'projects/apex'), 'Apex iPhone : serveur distant', 'acct-j', 2, 40)
apex.seed(join(home, 'projects/docs/localization'), 'Traductions : relecture du lot coréen', 'acct-g', 2, 60 * 26)
apex.seed(join(home, 'projects/code/curation-app'), 'Promotion staging vers main', 'acct-n', 1, 60 * 24 * 3)

const core = new RemoteCore({
  apex, tailscale: monitor, dir, pin: id.pin, host: ts.dnsName, port: PORT,
  allowSelfForDev: flag('--allow-self'),
  macNotify: (t, b) => log(`[mac notification] ${t}: ${b}`),
  changed: () => {
    const v = core.pairing.view()
    if (v.phase === 'confirm') {
      log(`PAIRING REQUEST from "${v.name}", code ${v.code.slice(0, 3)} ${v.code.slice(3)}`)
      if (flag('--auto-allow')) core.pairing.decide(true)
      else log('Type y to allow, n to refuse.')
    }
  }
})
apex.emit = (e) => core.observe(e)
core.enable()
const frontend = new Frontend({ ip: ts.ip, port: PORT, keyPem: id.keyPem, certPem: id.certPem }, directLink(core))
await frontend.start()
const view = core.pairing.start()
const qr = view.phase === 'open' ? view.qr : ''
log(`dev server on https://${ts.dnsName}:${PORT} (pin ${id.pin.slice(0, 8)}…), data ${base}`)
console.log(`PAIR_URL ${qr}`)
log('Commands: y / n (pairing), p (new pairing), d (devices), q (quit)')
void homedir

createInterface({ input: process.stdin }).on('line', (l) => {
  const c = l.trim()
  if (c === 'y') core.pairing.decide(true)
  else if (c === 'n') core.pairing.decide(false)
  else if (c === 'p') {
    try {
      const v = core.pairing.start()
      if (v.phase === 'open') console.log(`PAIR_URL ${v.qr}`)
    } catch (e) {
      log(String(e))
    }
  } else if (c === 'd') log(JSON.stringify(core.devices()))
  else if (c === 'q') process.exit(0)
})

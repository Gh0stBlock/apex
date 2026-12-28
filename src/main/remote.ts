// Apex for iPhone: the controller in the main process (see iphone/PLAN.md and iphone/SECURITY.md).
// Off by default. When on: watches Tailscale, loads the Mac's TLS identity, runs the remote core
// here and the network frontend in an isolated utility process, and serves the Settings panel.
//
// Every start, Tailscale change and stop goes through one serialized path with a lifecycle token:
// work started for an earlier "on" can never turn access back on after it was switched off.

import { app, Notification, powerMonitor, powerSaveBlocker, shell, utilityProcess, type UtilityProcess } from 'electron'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync, rmSync } from 'node:fs'
import { RemoteCore, RemoteObserver, type ApexPort } from '../../iphone/mac/src/core'
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../../iphone/mac/src/files'
import { loadIdentity, resetIdentity, type Identity } from '../../iphone/mac/src/identity'
import { serveCore } from '../../iphone/mac/src/link'
import { PORT } from '../../iphone/mac/src/protocol'
import { PushService, type ApnsConfig } from '../../iphone/mac/src/push'
import { sttAvailable, transcribe } from '../../iphone/mac/src/stt'
import { probeTailscaleSetup, TailscaleMonitor, type TailscaleSetupStatus, type TailscaleState } from '../../iphone/mac/src/tailscale'
import { writeJsonAtomic } from './atomicFile'
import { awayFromMac, shouldPushToPhone } from './macPresence'
import { AwakeWhileRemote } from './remoteAwake'
import { FrontendPulse, terminate } from './frontendPulse'
import type { ConversationNotificationKind } from './notificationText'
import type { RelaisEvent } from '../shared/types'
import type { RemoteDevice, RemoteView, TailscaleAction } from '../shared/remote'

export type { RemoteView }

const APNS_SERVICE = 'apex-remote-apns'
const TAILSCALE_APP_PATH = '/Applications/Tailscale.app'
const TAILSCALE_URLS = {
  'install-mac': 'https://tailscale.com/download/mac',
  'open-dns': 'https://login.tailscale.com/admin/dns',
  'install-iphone': 'https://apps.apple.com/app/tailscale/id1470499037'
} as const

const stoppedBy = (e: unknown): string => `Accès iPhone arrêté : ${String((e as Error)?.message ?? e).slice(0, 200)}`

/**
 * The QR matrix of `text` through CoreImage (native, no dependency). The text carries the pairing
 * secret: it goes through stdin, never in arguments, and is never logged.
 */
function qrMatrix(text: string): Promise<string[]> {
  const script = `ObjC.import("CoreImage"); ObjC.import("AppKit"); ObjC.import("Foundation");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const f = $.CIFilter.filterWithName("CIQRCodeGenerator");
  f.setValueForKey(input, "inputMessage");
  f.setValueForKey($("M"), "inputCorrectionLevel");
  const rep = $.NSBitmapImageRep.alloc.initWithCIImage(f.outputImage);
  const rows = [];
  for (let y = 0; y < rep.pixelsHigh; y++) { let r = ""; for (let x = 0; x < rep.pixelsWide; x++) r += rep.colorAtXY(x, y).redComponent < 0.5 ? "1" : "0"; rows.push(r); }
  return rows.join("\\n");
}`
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeout: 15_000, encoding: 'utf8' }, (err, out) => {
      if (err) return reject(err)
      const rows = out.trim().split('\n').filter((r) => /^[01]+$/.test(r))
      rows.length ? resolve(rows) : reject(new Error('QR'))
    })
    child.stdin?.end(text)
  })
}

function securityRead(service: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', 'config', '-w'], { timeout: 5000, encoding: 'utf8' }, (err, out) => resolve(err ? null : out.trim()))
  })
}

/** Writes a secret into the login Keychain through `security -i` (stdin), never in arguments. */
function securityWrite(service: string, secret: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile('/usr/bin/security', ['-i'], { timeout: 10_000 }, (err) => resolve(!err))
    const quoted = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    child.stdin?.end(`add-generic-password -U -s ${service} -a config -w "${quoted}"\n`)
  })
}

export class RemoteController {
  readonly observer: RemoteObserver
  private dir = join(app.getPath('userData'), 'remote')
  private core: RemoteCore | null = null
  private monitor: TailscaleMonitor | null = null
  private child: UtilityProcess | null = null
  private link: { closeStreamsOf(): void } | null = null
  /** The Tailscale state the current core and frontend were built for. */
  private built: TailscaleState | null = null
  private identity: { dnsName: string; value: Identity; at: number } | null = null
  private status: RemoteView['status'] = 'off'
  private tailscaleSetup: TailscaleSetupStatus | undefined
  private watchdog: RemoteView['watchdog']
  private error: string | undefined
  private push: PushService | null = null
  private apns: ApnsConfig | null = null
  private restarts = 0
  private pulse: FrontendPulse | null = null
  /** Automatic retries after an error while access is on (Tailscale may never change again). */
  private retries = 0
  private retryTimer: NodeJS.Timeout | null = null
  /** Lifecycle token: bumped by every switch-off; work for an older token stops on its own. */
  private life = 0
  private queue: Promise<void> = Promise.resolve()
  private ticker: NodeJS.Timeout | null = null
  private qr: { text: string; rows: string[] } | null = null
  /** Refuses idle system sleep while access is on, so the iPhone keeps reaching a responsive Mac. */
  private awake = new AwakeWhileRemote(powerSaveBlocker)

  constructor(private apex: ApexPort, private deps: { guardOn(): boolean; changed(view: RemoteView): void; onEnabledChange?(enabled: boolean): void }) {
    this.observer = new RemoteObserver(apex)
  }

  /** True while at least one paired iPhone holds an active event stream; drives the single 45 s rescan owner. */
  hasActiveStreams(): boolean {
    return this.status === 'on' && (this.core?.hub.streamCount ?? 0) > 0
  }

  /** Feeds the observer (approvals, limits, kinds) and, when on, the phones. Never throws. */
  observe(e: RelaisEvent): void {
    this.observer.observe(e)
  }

  /** Notification hook, called after the Mac's own focus check. */
  pushNotify(conversationId: string, title: string, body: string, kind: ConversationNotificationKind, chosen = false): void {
    // the user at the Mac (unlocked, used in the last five minutes): the Mac's notification is enough.
    if (!this.core || !awayFromMac((threshold) => powerMonitor.getSystemIdleState(threshold))) return
    // The catalog includes both explicit and automatically resolved organizer links.
    const summary = chosen || kind === 'attention' ? undefined : this.apex.listed ? this.apex.listed(conversationId) : this.apex.summaries().find(item => item.id === conversationId)
    if (shouldPushToPhone(kind, summary, chosen)) this.core.push(conversationId, title, body)
  }

  /** Pushes a funding-approval change event over active phone streams so phones stop polling while idle. */
  notifyFunding(conversationId: string): void {
    this.core?.hub.notifyFunding(conversationId)
  }

  private get configFile(): string {
    return join(this.dir, 'config.json')
  }

  /**
   * `loginItem`: Apex was added to the login items by iPhone access (removed again when it goes
   * off). Throws when the directory or the file is unsafe (reported by start()).
   */
  private loadConfig(): { enabled: boolean; loginItem?: boolean } {
    ensurePrivateDir(this.dir)
    const c = this.readJson<{ enabled?: unknown; loginItem?: unknown }>(this.configFile) ?? {}
    return { enabled: c?.enabled === true, loginItem: c?.loginItem === true }
  }

  private readConfig(): { enabled: boolean; loginItem?: boolean } {
    try {
      return this.loadConfig()
    } catch {
      return { enabled: false }
    }
  }

  private writeConfig(c: { enabled: boolean; loginItem?: boolean }): void {
    ensurePrivateDir(this.dir)
    writePrivateFile(this.configFile, JSON.stringify(c))
  }

  /** Runs `step` after every earlier step (no interleaving of starts, changes and stops). */
  private serial(step: () => Promise<void>): Promise<void> {
    const next = this.queue.then(step, step)
    this.queue = next.catch(() => undefined)
    return next
  }

  async start(): Promise<void> {
    let enabled = false
    try {
      enabled = this.loadConfig().enabled
    } catch (e) {
      // Never off without a reason: an unsafe folder is shown, and the switch can turn it off.
      this.status = 'error'
      this.error = stoppedBy(e)
      return this.emit()
    }
    if (enabled && this.deps.guardOn()) await this.enable().catch(() => undefined)
    else this.emit()
  }

  view(): RemoteView {
    return {
      enabled: this.status !== 'off',
      status: this.status,
      error: this.error,
      host: this.built?.dnsName,
      tailscaleSetup: this.monitor ? this.monitor.setup : this.tailscaleSetup,
      pairing: this.pairingView(),
      devices: this.core?.devices() ?? this.offlineDevices(),
      pushConfigured: !!this.apns,
      dictation: sttAvailable(),
      watchdog: this.watchdog
    }
  }

  /** Reported by index.ts after each watchdog check (at start, then every 30 min). */
  setWatchdog(state: 'ok' | 'missing'): void {
    if (this.watchdog === state) return
    this.watchdog = state
    this.emit()
  }

  /** The pairing state for the window; the QR text itself never leaves the main process. */
  private pairingView(): RemoteView['pairing'] {
    const v = this.core?.pairing.view() ?? { phase: 'idle' as const }
    // The core counts on the monotonic clock of this process; the window counts in wall time.
    const wall = (mono: number) => Date.now() + (mono - performance.now())
    if (v.phase === 'confirm') return { ...v, expiresAt: wall(v.expiresAt) }
    if (v.phase !== 'open') return v
    return { phase: 'open', expiresAt: wall(v.expiresAt), matrix: this.qr?.text === v.qr ? this.qr.rows : [] }
  }

  private emit(): void {
    const view = this.view()
    this.deps.changed(view)
    // The state of the switch, readable without the window (diagnostics; no secret, no QR).
    try {
      writeJsonAtomic(join(this.dir, 'status.json'), { at: new Date().toISOString(), pid: process.pid, status: view.status, error: view.error ?? null, host: view.host ?? null, frontend: !!this.child, awake: this.awake.held, watchdog: view.watchdog ?? null }, { mode: 0o600 })
    } catch {
      // Diagnostics only.
    }
  }

  async enable(): Promise<RemoteView> {
    if (!this.deps.guardOn()) throw new Error('Active d’abord le garde-fou des connecteurs (Réglages > Sécurité).')
    await this.serial(async () => {
      if (this.status !== 'off' && this.status !== 'error') return
      if (this.status === 'error') this.disable()
      // Checked again inside the step: the guard may have gone off while it waited in the queue.
      if (!this.deps.guardOn()) return
      const life = ++this.life
      this.writeConfig({ ...this.readConfig(), enabled: true })
      this.status = 'starting'
      this.error = undefined
      this.awake.set(true)
      this.deps.onEnabledChange?.(true)
      this.emit()
      // After each wait: still the current "on", and the guard still on (else everything stops).
      const current = (): boolean => {
        if (life !== this.life) return false
        if (this.deps.guardOn()) return true
        this.disable()
        return false
      }
      const raw = await securityRead(APNS_SERVICE)
      if (!current()) return
      try {
        this.apns = raw ? JSON.parse(raw) : null
      } catch {
        this.apns = null
      }
      // Bounded: a warm-up that never settles must not leave iPhone access "starting" forever.
      await Promise.race([this.apex.warmUp?.().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 30_000).unref())])
      if (!current()) return
      const monitor = new TailscaleMonitor((s) => {
        // Only the current monitor of the current "on" may act.
        if (this.monitor === monitor && life === this.life) void this.serial(() => this.apply(s, life))
      })
      this.monitor = monitor
      const s = await monitor.start()
      if (!current()) { monitor.stop(); return }
      await this.apply(s, life)
      if (life !== this.life) return
      try {
        // Reopens after a restart. Only an item added here is removed when access goes off.
        if (!app.getLoginItemSettings().openAtLogin) {
          app.setLoginItemSettings({ openAtLogin: true })
          this.writeConfig({ enabled: true, loginItem: true })
        }
      } catch {
        // Not fatal: Apex just will not reopen by itself after a restart.
      }
    })
    return this.view()
  }

  /** Builds or rebuilds the core and frontend for a Tailscale state; any failure stops cleanly. */
  private async apply(s: TailscaleState | null, life: number): Promise<void> {
    if (life !== this.life || this.status === 'off') return
    try {
      this.core?.tailscaleChanged()
      if (!s) {
        this.stopFrontend()
        this.status = 'waiting-tailscale'
        this.emit()
        return
      }
      const same = this.built && this.built.dnsName === s.dnsName && this.built.ip === s.ip && this.core && this.child
      if (same) return
      if (!this.core || this.built?.dnsName !== s.dnsName) this.buildCore(s)
      this.built = s
      if (this.status === 'on') { this.status = 'starting'; this.emit() }
      this.startFrontend() // the frontend always follows the current core and address
    } catch (e) {
      this.fail(e)
    }
  }

  private fail(e: unknown): void {
    this.stopFrontend()
    this.core?.detach()
    this.core = null
    this.built = null
    this.identity = null
    this.status = 'error'
    this.error = stoppedBy(e)
    this.emit()
    this.scheduleRetry()
  }

  /**
   * While access is switched on, an error is retried with backoff (15 s, then up to 5 min) from the
   * monitor's current Tailscale state: a passing failure must not leave the phone locked out until
   * the user toggles the switch. Switching off cancels it (lifecycle token).
   */
  private scheduleRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    const life = this.life
    const delay = Math.min(300_000, 15_000 * 2 ** this.retries++)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.serial(async () => {
        if (life !== this.life || this.status !== 'error' || !this.monitor) return
        await this.apply(this.monitor.current, life)
      })
    }, delay)
    this.retryTimer.unref()
  }

  private ensureIdentity(dnsName: string): Identity {
    if (this.identity && this.identity.dnsName === dnsName && Date.now() - this.identity.at < 24 * 3600_000) return this.identity.value
    const value = loadIdentity(this.dir, dnsName)
    this.identity = { dnsName, value, at: Date.now() }
    return value
  }

  private buildCore(s: TailscaleState): void {
    this.core?.detach()
    this.push?.close()
    const id = this.ensureIdentity(s.dnsName)
    this.push = new PushService(this.dir, () => (this.apns ? { ...this.apns } : null))
    this.core = new RemoteCore({
      apex: this.apex,
      tailscale: this.monitor!,
      dir: this.dir,
      pin: id.pin,
      host: s.dnsName,
      port: PORT,
      observer: this.observer,
      macNotify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show() },
      changed: () => this.emit(),
      closeNode: (nodeId) => this.child?.postMessage({ kind: 'closeNode', nodeId }),
      stt: (audio, type, lang, signal) => transcribe(join(this.dir, 'tmp'), audio, type, lang, signal),
      push: this.push
    })
    this.core.enable()
  }

  private startFrontend(): void {
    this.stopFrontend()
    const core = this.core
    const s = this.built
    if (!core || !s) return
    const id = this.ensureIdentity(s.dnsName)
    const child = utilityProcess.fork(join(__dirname, 'remote-frontend.js'), [], { serviceName: 'Apex iPhone', stdio: 'ignore' })
    this.child = child
    const port = {
      postMessage: (m: unknown) => child.postMessage(m),
      on: (_e: 'message', fn: (m: unknown) => void) => { child.on('message', fn) }
    }
    const link = serveCore(core, port)
    this.link = link
    // A hung frontend never exits by itself: stop it after three unanswered pings, the exit handler restarts it.
    const pulse = new FrontendPulse({ ping: (nonce) => child.postMessage({ kind: 'ping', nonce }), stop: () => terminate(child) })
    this.pulse = pulse
    pulse.start()
    child.on('message', (m: { kind?: string; error?: string; nonce?: unknown; listening?: unknown; saturated?: unknown }) => {
      if (m?.kind === 'pong') { pulse.pong(m.nonce, m.listening !== false && m.saturated !== true); return }
      if (this.child !== child) return
      if (m?.kind === 'ready') {
        this.status = 'on'
        this.restarts = 0
        this.retries = 0
        this.error = undefined
        this.emit()
      } else if (m?.kind === 'failed') {
        // Port taken (often by a frontend that outlived a killed Apex) or address gone: retry with backoff
        // instead of staying in "error" until someone toggles access by hand.
        const error = new Error(`Écoute impossible sur ${s.ip}:${PORT} (${m.error ?? 'erreur'}).`)
        void this.serial(async () => { if (this.child === child) this.fail(error) })
      }
    })
    const life = this.life
    child.on('exit', () => {
      pulse.dispose()
      link.closeStreamsOf()
      if (this.child !== child) return
      this.child = null
      if (life !== this.life || this.status === 'off') return
      // Not reachable until the new frontend is ready: say so (the watchdog restarts Apex if it never is).
      if (this.status === 'on') { this.status = 'starting'; this.emit() }
      // Crash: restart with backoff; conversations are not affected.
      const delay = Math.min(30_000, 1000 * 2 ** this.restarts++)
      setTimeout(() => void this.serial(async () => {
        if (life !== this.life || this.child || !this.core || !this.built || this.status === 'off') return
        try {
          this.startFrontend()
        } catch (e) {
          this.fail(e)
        }
      }), delay)
    })
    child.postMessage({ kind: 'start', config: { ip: s.ip, port: PORT, keyPem: id.keyPem, certPem: id.certPem } })
  }

  private stopFrontend(): void {
    this.pulse?.dispose()
    this.pulse = null
    const child = this.child
    if (!child) return
    this.child = null
    this.link?.closeStreamsOf()
    this.link = null
    try {
      child.postMessage({ kind: 'stop' })
    } catch {
      // Already gone.
    }
    terminate(child)
  }

  /** Synchronous and immediate: no socket survives it, and nothing started earlier can undo it. */
  disable(): RemoteView {
    this.life++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.retries = 0
    const before = this.readConfig()
    let saveError: unknown
    try {
      this.writeConfig({ enabled: false })
    } catch (e) {
      // The switch still turns off in memory; report the failed write once teardown is complete.
      saveError = e
    }
    if (before.loginItem) {
      try {
        app.setLoginItemSettings({ openAtLogin: false })
      } catch {
        // Not fatal.
      }
    }
    this.status = 'off'
    this.watchdog = undefined
    this.error = saveError ? stoppedBy(saveError) : undefined
    this.awake.set(false)
    this.deps.onEnabledChange?.(false)
    this.stopFrontend()
    this.core?.detach()
    this.core = null
    this.monitor?.stop()
    this.monitor = null
    this.built = null
    this.identity = null
    this.push?.close()
    this.push = null
    this.qr = null
    this.stopTicker()
    this.emit()
    if (saveError) throw saveError
    return this.view()
  }

  /** The connector guard was turned off: remote access goes off with it (SECURITY.md section 7). */
  guardChanged(on: boolean): void {
    if (!on && this.status !== 'off') {
      try { this.disable() } catch { /* already stopped in memory and recorded in view.error */ }
    }
  }

  async startPairing(): Promise<RemoteView> {
    const core = this.core
    if (!core || this.status !== 'on') throw new Error('Active d’abord l’accès iPhone.')
    const v = core.pairing.start()
    if (v.phase === 'open') {
      try {
        this.qr = { text: v.qr, rows: await qrMatrix(v.qr) }
      } catch (e) {
        core.pairing.end()
        throw e
      }
    }
    this.startTicker()
    return this.view()
  }

  /** While a pairing is open or awaiting the user, deadlines are enforced every second. */
  private startTicker(): void {
    this.stopTicker()
    this.ticker = setInterval(() => {
      const core = this.core
      if (!core) return this.stopTicker()
      const before = JSON.stringify(core.pairing.view())
      core.pairing.tick()
      const after = core.pairing.view()
      if (JSON.stringify(after) !== before) this.emit()
      if (after.phase !== 'open' && after.phase !== 'confirm') {
        this.qr = null
        this.stopTicker()
      }
    }, 1000)
    this.ticker.unref()
  }

  private stopTicker(): void {
    if (this.ticker) clearInterval(this.ticker)
    this.ticker = null
  }

  /** Closing the panel or the window ends the pairing (a frozen candidate is refused). */
  endPairing(): RemoteView {
    this.core?.pairing.end()
    this.qr = null
    this.stopTicker()
    return this.view()
  }

  decidePairing(allow: boolean): RemoteView {
    this.core?.pairing.decide(allow)
    this.qr = null
    return this.view()
  }

  /** Revocation also works while access is off or stopped (a lost iPhone, SECURITY.md section 12). */
  revoke(id: string): Promise<RemoteView> {
    return this.revokeWhere((d) => d.id === id, (core) => core.revoke(id))
  }

  revokeAll(): Promise<RemoteView> {
    return this.revokeWhere(() => true, (core) => core.revokeAll())
  }

  private async revokeWhere(match: (d: { id: string }) => boolean, live: (core: RemoteCore) => void): Promise<RemoteView> {
    await this.serial(async () => {
      if (this.core) live(this.core)
      else this.revokeOffline(match)
    })
    this.emit()
    return this.view()
  }

  private get devicesFile(): string {
    return join(this.dir, 'devices.json')
  }

  /** A private JSON file of the remote folder (checked by readPrivateFile), or undefined when absent. */
  private readJson<T>(file: string): T | undefined {
    const raw = readPrivateFile(file)
    return raw ? JSON.parse(raw.toString('utf8')) as T : undefined
  }

  /** Paired devices read from the registry while no core runs (off, error, waiting). */
  private offlineDevices(): RemoteDevice[] {
    try {
      const data = this.readJson<{ devices?: { id: string; name: string; nodeId: string; pairedAt: number; lastSeenAt?: number; revokedAt?: number }[] }>(this.devicesFile)
      if (!data) return []
      return (data.devices ?? []).filter((d) => !d.revokedAt && typeof d.id === 'string')
        .map((d) => ({ id: d.id, name: String(d.name), nodeId: String(d.nodeId), pairedAt: Number(d.pairedAt), lastSeenAt: d.lastSeenAt ?? null }))
    } catch {
      return []
    }
  }

  /** Marks devices revoked in the registry and drops their push registrations (no core running). */
  private revokeOffline(match: (d: { id: string }) => boolean): void {
    const data = this.readJson<{ version: 1; devices: { id: string; revokedAt?: number }[] }>(this.devicesFile)
    if (!data) return
    const ids: string[] = []
    for (const d of data.devices) if (!d.revokedAt && match(d)) { d.revokedAt = Date.now(); ids.push(d.id) }
    if (!ids.length) return
    let saveErr: unknown
    try {
      writePrivateFile(this.devicesFile, JSON.stringify(data, null, 2))
    } catch (e) {
      saveErr = e
    }
    const pushFile = join(this.dir, 'push.json')
    try {
      const regs = this.readJson<Record<string, unknown>>(pushFile)
      if (regs) {
        let changed = false
        for (const id of ids) if (id in regs) { delete regs[id]; changed = true }
        if (changed) writePrivateFile(pushFile, JSON.stringify(regs))
      }
    } catch (e) {
      if (!saveErr) throw e
    }
    if (saveErr) throw saveErr
  }

  /** New TLS key: every iPhone must pair again. */
  async reset(): Promise<RemoteView> {
    const wasOn = this.status !== 'off'
    const core = this.core
    let disableErr: unknown
    try {
      this.disable()
    } catch (e) {
      disableErr = e
    }
    let revokeErr: unknown
    try {
      core?.revokeAll()
    } catch (e) {
      revokeErr = e
    }
    await this.serial(async () => {
      // Devices are revoked first so the identity can be recreated (see identity.ts).
      let data: { version: 1; devices: { revokedAt?: number }[] } | undefined
      try {
        data = this.readJson<{ version: 1; devices: { revokedAt?: number }[] }>(this.devicesFile)
      } catch {
        // A corrupt registry is replaced by the reset below.
      }
      let devicesErr: unknown
      if (data && data.devices.some((d) => !d.revokedAt)) {
        for (const d of data.devices) d.revokedAt ??= Date.now()
        try {
          writePrivateFile(this.devicesFile, JSON.stringify(data, null, 2))
        } catch (e) {
          devicesErr = e
        }
      }
      // Every device is revoked: no push token or push key may survive (sections 11 and 12).
      try {
        rmSync(join(this.dir, 'push.json'), { force: true })
      } catch (e) {
        if (!devicesErr) throw e
      }
      if (devicesErr) throw devicesErr
      resetIdentity(this.dir)
    })
    if (disableErr) throw disableErr
    if (revokeErr) throw revokeErr
    if (wasOn) await this.enable()
    return this.view()
  }

  /** Stores the APNs key (.p8) in the login Keychain, never in a file of Apex. */
  async setApnsKey(path: string): Promise<RemoteView> {
    const name = path.split('/').pop() ?? ''
    const keyId = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(name)?.[1]
    if (!keyId) throw new Error('Choisis le fichier AuthKey_XXXXXXXXXX.p8 téléchargé chez Apple.')
    const p8 = readFileSync(path, 'utf8')
    if (!p8.includes('BEGIN PRIVATE KEY')) throw new Error('Ce fichier n’est pas une clé .p8.')
    const teamId = (process.env.APEX_APPLE_TEAM_ID ?? '').trim()
    if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new Error('Définis APEX_APPLE_TEAM_ID (identifiant d’équipe Apple Developer à 10 caractères) pour activer APNs.')
    const config: ApnsConfig = { keyId, teamId, p8 }
    if (!(await securityWrite(APNS_SERVICE, JSON.stringify(config)))) throw new Error('Impossible d’enregistrer la clé dans le Trousseau.')
    this.apns = config
    this.emit()
    return this.view()
  }

  /** Guided one-click Tailscale actions from Settings > iPhone (strictly allowlisted, Mac UI only). */
  async runTailscaleAction(action: TailscaleAction): Promise<RemoteView> {
    if (this.status === 'off') throw new Error('Active d’abord l’accès iPhone pour configurer Tailscale.')
    if (action === 'install-mac' || action === 'open-dns' || action === 'install-iphone') {
      await shell.openExternal(TAILSCALE_URLS[action])
    } else if (action === 'open-mac') {
      const err = await shell.openPath(TAILSCALE_APP_PATH)
      if (err) throw new Error('Tailscale est introuvable dans /Applications.')
      if (this.monitor) void this.monitor.poll()
      else this.tailscaleSetup = await probeTailscaleSetup()
    } else if (action === 'recheck') {
      if (this.monitor) await this.monitor.poll()
      else this.tailscaleSetup = await probeTailscaleSetup()
    } else {
      throw new Error('Action Tailscale inconnue.')
    }
    this.emit()
    return this.view()
  }

  dispose(): void {
    this.life++
    this.awake.set(false)
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.stopFrontend()
    this.monitor?.stop()
    this.push?.close()
    this.stopTicker()
  }
}

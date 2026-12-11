// Tailscale (SECURITY.md section 3): a health monitor polling the local daemon every 5 s, and
// per-address identity lookups with `tailscale whois`. Any doubt means "unhealthy" (fail closed).

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { TailscaleView, WhoisNode } from './core'

export const TAILSCALE_BIN = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

export type TailscaleSetupStatus =
  | 'ready'
  | 'not-installed'
  | 'stopped'
  | 'needs-login'
  | 'no-magic-dns'
  | 'mismatch'
  | 'unknown'

export interface TailscaleState {
  ip: string
  dnsName: string
  stableId: string
  userId: string
  tailnet: string
}

type Run = (args: string[]) => Promise<string>

/**
 * The Tailscale app's binary acts as the CLI only when it looks started from a shell: without
 * `SHLVL` (Apex opened from the Dock, the Finder or at login) it tries to open its GUI and prints
 * "The Tailscale GUI failed to start" instead of JSON, so access stayed on "Waiting for Tailscale".
 */
export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, SHLVL: env.SHLVL || '1' }
}

function runner(bin: string): Run {
  return (args) => new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 4_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', env: cliEnv(process.env) }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout)
      if (stderr && !err.message.includes(stderr.trim())) err.message = `${err.message} ${stderr.trim()}`.trim()
      reject(err)
    })
  })
}

/** Parses `tailscale status --json --peers=false`; null unless the backend is running with an IPv4. */
export function parseStatus(text: string): TailscaleState | null {
  try {
    const d = JSON.parse(text)
    const self = d?.Self
    const ip = (self?.TailscaleIPs ?? []).find((a: string) => /^\d+\.\d+\.\d+\.\d+$/.test(a))
    const dnsName = String(self?.DNSName ?? '').replace(/\.$/, '')
    if (d?.BackendState !== 'Running' || !ip || !dnsName || !self?.ID || self?.UserID === undefined) return null
    return { ip, dnsName, stableId: String(self.ID), userId: String(self.UserID), tailnet: String(d?.CurrentTailnet?.Name ?? d?.MagicDNSSuffix ?? '') }
  } catch {
    return null
  }
}

/** Classifies `tailscale status --json --peers=false` output for guided setup UI (never weakens admission). */
export function diagnoseStatus(text: string): TailscaleSetupStatus {
  try {
    const d = JSON.parse(text)
    const state = String(d?.BackendState ?? '')
    if (state === 'NeedsLogin' || state === 'NoState' || state === 'NeedsMachineAuth') return 'needs-login'
    if (state === 'Stopped' || state === 'Starting' || state === 'InUseOtherUser') return 'stopped'
    if (state === 'Running') {
      const self = d?.Self
      const ip = (self?.TailscaleIPs ?? []).find((a: string) => /^\d+\.\d+\.\d+\.\d+$/.test(a))
      const dnsName = String(self?.DNSName ?? '').replace(/\.$/, '')
      if (ip && !dnsName) return 'no-magic-dns'
      if (ip && dnsName && self?.ID && self?.UserID !== undefined) return 'ready'
    }
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Classifies a failed Tailscale CLI invocation for guided setup UI. */
export function diagnoseError(err: unknown, binExists: boolean): TailscaleSetupStatus {
  const e = err as { code?: unknown; killed?: unknown; message?: unknown } | null
  if (!binExists || e?.code === 'ENOENT') return 'not-installed'
  const msg = String(e?.message ?? err ?? '')
  if (/logged out|needslogin|not logged in|authenticate/i.test(msg)) return 'needs-login'
  if (e?.killed === true || e?.code === 'ETIMEDOUT' || /timed out/i.test(msg)) return 'unknown'
  if (/not running|failed to connect|stopped|connection refused|no such file|daemon|gui failed/i.test(msg)) return 'stopped'
  return 'stopped'
}

/** One-shot diagnostic probe used by Settings > iPhone to guide Tailscale setup. */
export async function probeTailscaleSetup(opts: { bin?: string; run?: Run; exists?: (path: string) => boolean } = {}): Promise<TailscaleSetupStatus> {
  const bin = opts.bin ?? TAILSCALE_BIN
  const hasBin = opts.exists ?? existsSync
  if (!opts.run && !hasBin(bin)) return 'not-installed'
  const run = opts.run ?? runner(bin)
  try {
    return diagnoseStatus(await run(['status', '--json', '--peers=false']))
  } catch (err) {
    return diagnoseError(err, opts.run ? true : hasBin(bin))
  }
}

/** Parses `tailscale whois --json <ip>`. */
export function parseWhois(text: string): WhoisNode | null {
  try {
    const d = JSON.parse(text)
    const n = d?.Node
    if (!n?.StableID || n?.User === undefined) return null
    return { stableId: String(n.StableID), userId: String(n.User), tags: Array.isArray(n.Tags) ? n.Tags.map(String) : [], addresses: Array.isArray(n.Addresses) ? n.Addresses.map(String) : [] }
  } catch {
    return null
  }
}

export class TailscaleMonitor implements TailscaleView {
  private run: Run
  private checkExists: () => boolean
  private timer: NodeJS.Timeout | null = null
  private baseline: TailscaleState | null = null
  current: TailscaleState | null = null
  setup: TailscaleSetupStatus = 'unknown'

  constructor(private onChange: (state: TailscaleState | null) => void, opts: { bin?: string; run?: Run; intervalMs?: number; exists?: (path: string) => boolean } = {}) {
    const bin = opts.bin ?? TAILSCALE_BIN
    this.run = opts.run ?? runner(bin)
    this.checkExists = () => (opts.run ? true : (opts.exists ?? existsSync)(bin))
    this.intervalMs = opts.intervalMs ?? 3_000
  }
  private intervalMs: number
  private stopped = false
  private missed = false
  private inFlight: Promise<void> | null = null
  private epoch = 0

  private clearTimer(stopped: boolean): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopped = stopped
    this.baseline = null
    this.missed = false
    this.setup = 'unknown'
    this.inFlight = null
    this.epoch++
  }

  /** Starts monitoring; the first healthy state becomes the baseline (same tailnet and node required). */
  async start(): Promise<TailscaleState | null> {
    this.clearTimer(false)
    const epoch = this.epoch
    await this.poll()
    // Stopped (or restarted) during that first call: no timer may outlive it.
    if (this.stopped || epoch !== this.epoch) return null
    this.timer = setInterval(() => void this.poll(), this.intervalMs)
    this.timer.unref?.()
    return this.current
  }

  stop(): void {
    this.clearTimer(true)
    this.current = null
  }

  /** One status call at a time (the CLI timeout is longer than the interval): an older answer landing
   *  after a newer one could otherwise bring back a healthy state that no longer exists. */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (!this.inFlight) {
      const running = this.pollOnce(this.epoch).finally(() => { if (this.inFlight === running) this.inFlight = null })
      this.inFlight = running
    }
    return this.inFlight
  }

  private async pollOnce(epoch: number): Promise<void> {
    let next: TailscaleState | null = null
    let nextSetup: TailscaleSetupStatus = 'unknown'
    let failed = false
    try {
      const raw = await this.run(['status', '--json', '--peers=false'])
      next = parseStatus(raw)
      nextSetup = next ? 'ready' : diagnoseStatus(raw)
    } catch (err) {
      failed = true
      nextSetup = diagnoseError(err, this.checkExists())
    }
    // A poll that was running when the monitor stopped (or restarted) must not report anything.
    if (this.stopped || epoch !== this.epoch) return
    // One CLI call that failed or timed out under load is not an outage: keep the healthy state for one
    // more poll instead of cutting every iPhone session. A second failure, or any real answer saying
    // "not running" or another identity, still fails closed at once.
    if (failed && this.current && !this.missed) { this.missed = true; return }
    this.missed = false
    if (next && !this.baseline) this.baseline = next
    if (next && this.baseline && (next.stableId !== this.baseline.stableId || next.tailnet !== this.baseline.tailnet || next.userId !== this.baseline.userId)) {
      next = null
      nextSetup = 'mismatch'
    }
    const before = JSON.stringify(this.current)
    const beforeSetup = this.setup
    this.current = next
    this.setup = nextSetup
    if (JSON.stringify(next) !== before || nextSetup !== beforeSetup) this.onChange(next)
  }

  self(): { stableId: string; userId: string } | null {
    return this.current ? { stableId: this.current.stableId, userId: this.current.userId } : null
  }

  async whois(ip: string): Promise<WhoisNode | null> {
    if (!this.current || !/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return null
    try {
      return parseWhois(await this.run(['whois', '--json', ip]))
    } catch {
      return null
    }
  }
}

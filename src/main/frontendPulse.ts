// The iPhone frontend runs in its own utility process. A crash is restarted by RemoteController, but a hang
// (alive, listening, never answering) would leave the iPhone cut off while Apex itself looks healthy and the
// launchd watchdog sees a fresh heartbeat. FrontendPulse pings it and stops it after three silent rounds, so
// the existing crash path restarts it. A frontend that answers but no longer listens on its port, or whose
// connection pool is full (nothing new can connect), counts as silent.

export interface PulseTarget {
  ping(nonce: number): void
  stop(): void
}

export class FrontendPulse {
  private timer?: ReturnType<typeof setInterval>
  private nonce = 0
  private answered = 0
  private sent = 0

  constructor(private target: PulseTarget, private every = 15_000, private misses = 3) {}

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.tick(), this.every)
    this.timer.unref?.()
  }

  /** The frontend answered `nonce`. Older answers still prove it is alive; an unhealthy answer (port closed,
   *  pool full) proves nothing. */
  pong(nonce: unknown, healthy = true): void {
    if (!healthy) return
    if (typeof nonce === 'number' && nonce > this.answered && nonce <= this.nonce) this.answered = nonce
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  private tick(): void {
    if (this.sent - this.answered >= this.misses) {
      this.dispose()
      try { this.target.stop() } catch { /* Already gone. */ }
      return
    }
    this.sent = ++this.nonce
    try { this.target.ping(this.nonce) } catch { /* Counted as a miss. */ }
  }
}

export interface Killable {
  pid?: number
  kill(): boolean
  once(event: 'exit' | 'spawn', listener: () => void): unknown
}

/** SIGTERM, then SIGKILL 5 s later if the frontend has still not exited: a hung one would otherwise keep
 *  port 47390 and every new frontend would fail to listen. Stopped before it even spawned (no pid yet):
 *  done again once it has. */
export function terminate(child: Killable, signal: (pid: number, sig: NodeJS.Signals) => void = (pid, sig) => process.kill(pid, sig), after = 5_000): void {
  let exited = false
  child.once('exit', () => { exited = true })
  const finish = (): void => {
    try { child.kill() } catch { /* Already gone. */ }
    const pid = child.pid
    if (pid) setTimeout(() => { if (!exited) try { signal(pid, 'SIGKILL') } catch { /* Gone. */ } }, after).unref?.()
  }
  if (child.pid) finish()
  else {
    try { child.kill() } catch { /* Not spawned yet. */ }
    child.once('spawn', () => { if (!exited) finish() })
  }
}

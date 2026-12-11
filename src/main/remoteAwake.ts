// While iPhone access is on, the Mac refuses idle system sleep (the display may still turn off).
// An idle Mac otherwise drops into dark wake: the main process can stall there until the screen comes
// back, the frontend then refuses every iPhone connection after its 2.5 s admission deadline, and
// dark wake keeps the fans quiet until a thermal emergency. Closing the lid without an external
// display still sleeps the Mac.

export interface SleepBlocker {
  start(type: 'prevent-app-suspension'): number
  stop(id: number): void
  isStarted(id: number): boolean
}

export class AwakeWhileRemote {
  private id: number | null = null

  constructor(private blocker: SleepBlocker) {}

  /** Idempotent: `true` holds exactly one assertion (taken again if the system dropped it), `false` releases it. Never throws. */
  set(on: boolean): void {
    try {
      if (on) {
        if (this.id !== null && this.blocker.isStarted(this.id)) return
        this.id = this.blocker.start('prevent-app-suspension')
      } else if (this.id !== null) {
        const id = this.id
        this.id = null
        if (this.blocker.isStarted(id)) this.blocker.stop(id)
      }
    } catch {
      // Not fatal: access keeps working, the Mac may just sleep as before.
    }
  }

  get held(): boolean {
    try {
      return this.id !== null && this.blocker.isStarted(this.id)
    } catch {
      return false
    }
  }
}

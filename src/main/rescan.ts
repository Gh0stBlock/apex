// The catalog refresh run on window focus, every 45 s and on request. Every other change to a summary calls
// catalogChanged() itself, so an idle refresh sends nothing to the windows: the list goes out when a scan saw
// something new, while a conversation works, or when asked (boot, Refresh).

import type { UpdateView } from '../shared/updates'

export interface RescanDeps {
  /** Started together; each resolves true when it changed something the summaries show. */
  scans: () => Promise<boolean>[]
  /** Conversations open in another app; true on change. Read after the scans, as before. */
  held: () => Promise<boolean>
  /** Full list reset, invoked only on a forced (manual) refresh. */
  reset?: () => void
  changed: () => void
  /** True while a conversation works (foreground or background): its activity fields (last signal, queued
   * messages) change without calling catalogChanged(), so the periodic refresh still sends the list then. */
  active?: () => boolean
  after: () => void
  now?: () => number
}

/**
 * `true`: asked by the user, the whole list goes out again. `'start'`: always reads, after a refresh already under way,
 * which may have begun before the accounts were known. Otherwise at most one refresh every 8 seconds.
 */
export function catalogRescan(d: RescanDeps): (mode?: boolean | 'start') => Promise<void> {
  let last = 0, running: Promise<unknown> = Promise.resolve()
  const read = async (force: boolean): Promise<void> => {
    if (force) d.reset?.()
    const scanned = await Promise.all(d.scans())
    const held = await d.held()
    if (force || held || scanned.some(Boolean) || d.active?.()) d.changed()
    d.after()
  }
  return async (mode = false) => {
    const now = d.now?.() ?? Date.now()
    if (!mode && now - last < 8000) return
    last = now
    if (mode === 'start') await running
    const task = read(mode === true)
    running = task.catch(() => undefined)
    return task
  }
}

export interface BootFlowDeps {
  updateView: () => UpdateView
  bootstrapAccounts: () => Promise<void>
  rescan: () => Promise<void>
  checkUpdates: () => Promise<UpdateView>
  discoverClaudeVersion: () => Promise<string | null>
  discoverBinaries: () => Promise<void>
  onClaudeVersion: (version: string | null) => void
  /** Started strictly after account discovery finishes (quotaResumes, worker queue, usage refresh). */
  afterAccounts: () => void
  /** Update recovery. It shares Recovery's queue with the launch relaunch: neither waits for a stuck one of the other. */
  resumeAfterUpdate: () => Promise<unknown>
  /** Launch relaunch: waits a moment by itself, then uses the same queue. */
  startLaunchRelaunch: () => Promise<unknown>
  /** Local routines, started strictly after recovery and launch relaunch (or timeout). */
  startRoutines: () => void
  quitting: () => boolean
  recoveryTimeoutMs?: number
}

export interface BootFlow {
  /** Returns immediate cached boot fields and starts the ordered background startup once per process. */
  start(): { updates: UpdateView; claudeVersion: string | null }
  /** Resolves once account bootstrap has completed; awaited before the first interactive send/start. */
  accountsReady(): Promise<void>
  /** Resolves once all background boot tasks launched by start() have settled. */
  settled(): Promise<void>
}

/** Coordinates non-blocking UI boot while keeping the order: accounts, then recovery and relaunch, then routines. */
export function createBootFlow(deps: BootFlowDeps): BootFlow {
  let started = false
  let lastClaudeVersion: string | null = null
  let accountsPromise: Promise<void> | null = null
  let allTasks: Promise<void> = Promise.resolve()

  const ensureAccounts = (): Promise<void> => {
    return (accountsPromise ??= deps.bootstrapAccounts().catch(() => undefined))
  }

  return {
    start() {
      const updates = deps.updateView()
      if (!started) {
        started = true
        const accountsDone = ensureAccounts()
        const startup = accountsDone.then(async () => {
          if (deps.quitting()) return
          deps.afterAccounts()
          await deps.rescan().catch(() => undefined)
          if (deps.quitting()) return
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await Promise.race([
              Promise.all([deps.startLaunchRelaunch().catch(() => undefined), deps.resumeAfterUpdate().catch(() => undefined)]),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, deps.recoveryTimeoutMs ?? 5 * 60_000)
                timer.unref?.()
              })
            ])
          } finally {
            if (timer) clearTimeout(timer)
          }
          if (!deps.quitting()) deps.startRoutines()
        })
        const version = deps.discoverClaudeVersion().then((v) => {
          lastClaudeVersion = v
          if (!deps.quitting()) deps.onClaudeVersion(v)
        }).catch(() => undefined)
        const binaries = deps.discoverBinaries().catch(() => undefined)
        const updateCheck = deps.checkUpdates().catch(() => undefined)
        allTasks = Promise.all([startup, version, binaries, updateCheck]).then(() => undefined)
      } else {
        void deps.checkUpdates().catch(() => undefined)
      }
      return { updates, claudeVersion: lastClaudeVersion }
    },
    accountsReady() {
      return ensureAccounts()
    },
    settled() {
      return allTasks
    }
  }
}

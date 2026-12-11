// The catalog refresh run on window focus, every 45 s and on request. Every other change to a summary calls
// catalogChanged() itself, so an idle refresh sends nothing to the windows: the list goes out when a scan saw
// something new, while a conversation works, or when asked (boot, Refresh).

export interface RescanDeps {
  /** Started together; each resolves true when it changed something the summaries show. */
  scans: () => Promise<boolean>[]
  /** Conversations open in another app; true on change. Read after the scans, as before. */
  held: () => Promise<boolean>
  changed: () => void
  /** True while a conversation works (foreground or background): its activity fields (last signal, queued
   * messages) change without calling catalogChanged(), so the periodic refresh still sends the list then. */
  active?: () => boolean
  after: () => void
  now?: () => number
}

export function catalogRescan(d: RescanDeps): (force?: boolean) => Promise<void> {
  let last = 0
  return async (force = false) => {
    const now = d.now?.() ?? Date.now()
    if (!force && now - last < 8000) return
    last = now
    const scanned = await Promise.all(d.scans())
    const held = await d.held()
    if (force || held || scanned.some(Boolean) || d.active?.()) d.changed()
    d.after()
  }
}

// Whether a notification should also reach the iPhone. At the Mac (screen unlocked, a key or the mouse
// used in the last five minutes) the Mac's own notification is enough; the iPhone is for when the user is
// away. Electron reports `locked` while the screen is locked or the screen saver runs.

import type { SessionSummary } from '../shared/types'
import type { ConversationNotificationKind } from './notificationText'

/** Seconds without keyboard or mouse input after which the user counts as away from an unlocked Mac. */
export const AWAY_AFTER_SECONDS = 300

/** True unless the Mac is in use. A state that cannot be read counts as away: a push is never lost to it. */
export function awayFromMac(idleState: (thresholdSeconds: number) => string): boolean {
  try {
    return idleState(AWAY_AFTER_SECONDS) !== 'active'
  } catch {
    return true
  }
}

/** A grouped conversation can ask for help, but its result is for the organizer to report. `chosen`: the filter of
 *  conversationAlerts.ts already picked this one for the user, wherever it comes from. */
export function shouldPushToPhone(kind: ConversationNotificationKind, summary: Pick<SessionSummary, 'coordinatorId' | 'status'> | undefined, chosen = false): boolean {
  return chosen || kind === 'attention' || (!!summary && !summary.coordinatorId && (summary.status === 'idle' || summary.status === 'error'))
}

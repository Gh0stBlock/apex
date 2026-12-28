import { activeAccountCountsKey } from '../../shared/quota'
import type { SessionStatus, SessionSummary } from '../../shared/types'

/**
 * Selectors run again at each piece of a streamed reply, while the list of conversations stays the same object.
 * Each answer read from that list is kept with it, so a long list is walked once per change and not once per word.
 */
interface Answers { found: Map<string, SessionSummary | undefined>; members: Map<string, string> }
const answers = new WeakMap<readonly SessionSummary[], Answers>()
function known(sessions: readonly SessionSummary[]): Answers {
  let entry = answers.get(sessions)
  if (!entry) answers.set(sessions, entry = { found: new Map(), members: new Map() })
  return entry
}

export function sessionById(sessions: readonly SessionSummary[], id: string): SessionSummary | undefined {
  const { found } = known(sessions)
  if (!found.has(id)) found.set(id, sessions.find(item => item.id === id))
  return found.get(id)
}

/** The members of an organizer, in list order, as one comparable value. */
export function memberIds(sessions: readonly SessionSummary[], coordinatorId: string): string {
  const { members } = known(sessions)
  if (!members.has(coordinatorId)) members.set(coordinatorId, sessions.filter(item => item.coordinatorId === coordinatorId).map(item => item.id).join(','))
  return members.get(coordinatorId)!
}

let counted: { sessions: readonly SessionSummary[]; statuses: Record<string, SessionStatus>; keys: Map<string | null, string> } | undefined
/** Same value as `activeAccountCountsKey`, counted again only when a list or a status changed. */
export function activeAccountsKey(sessions: readonly SessionSummary[], statuses: Record<string, SessionStatus>, excludeId: string | null = null): string {
  if (counted?.sessions !== sessions || counted.statuses !== statuses) counted = { sessions, statuses, keys: new Map() }
  const { keys } = counted
  if (!keys.has(excludeId)) keys.set(excludeId, activeAccountCountsKey(sessions, statuses, excludeId))
  return keys.get(excludeId)!
}

/**
 * Conversations recently opened on this Mac, most recent first, for the Recent menu of the folder bar.
 * Kept per Mac in the renderer (localStorage), not in the shared prefs.
 */

/** A conversation counts as opened once it stays active this long, so arrowing through the list is not history. */
export const RECENT_CONVERSATION_DWELL_MS = 1500
export const RECENT_CONVERSATIONS_KEPT = 30
export const RECENT_CONVERSATIONS_SHOWN = 20

export function recentConversationIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids = value.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200)
  return [...new Set(ids)].slice(0, RECENT_CONVERSATIONS_KEPT)
}

export function rememberRecentConversation(list: readonly string[], id: string): string[] {
  return [id, ...list.filter((item) => item !== id)].slice(0, RECENT_CONVERSATIONS_KEPT)
}

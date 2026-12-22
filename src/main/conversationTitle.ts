import type { Store } from './store'

export interface ConversationTitleDeps {
  summary: (id: string) => { id: string; title: string } | undefined
  nativeTitle: (id: string) => string | undefined
  store: Store
  changed: () => void
  /** Rank and lock rule for renaming another conversation; absent means refused. */
  maySteer?: (sourceId: string, targetId: string) => boolean
}

export interface SetConversationTitleResult {
  title: string
  changed: boolean
  conversationId: string
  protected?: boolean
  hint?: string
}

export function setConversationTitle(
  deps: ConversationTitleDeps,
  args: { conversation_id: string; target_id?: unknown; title?: unknown; force?: unknown }
): SetConversationTitleResult {
  if (args.target_id !== undefined && (typeof args.target_id !== 'string' || !args.target_id.trim() || args.target_id.length > 256)) {
    throw new Error('Conversation cible invalide')
  }
  if (args.force !== undefined && typeof args.force !== 'boolean') {
    throw new Error('Option force invalide')
  }
  const targetId = typeof args.target_id === 'string' && args.target_id.trim() ? args.target_id.trim() : args.conversation_id
  const current = deps.summary(targetId)
  if (!current || deps.store.session(targetId).deleted) throw new Error('Conversation introuvable')
  // Titles feed the sidebar, notifications and voice routing: a restricted chat never renames a looser or locked one.
  if (targetId !== args.conversation_id && !deps.maySteer?.(args.conversation_id, targetId)) {
    throw new Error('Une conversation restreinte ne peut pas renommer une conversation verrouillée ou avec moins de garde-fous.')
  }

  if (args.force === true) {
    const result = deps.store.renameTitle(targetId, args.title)
    if (result.changed) deps.changed()
    return { ...result, conversationId: targetId }
  }

  // The user finds a conversation again by its name: a drifting subject never changes it.
  if (deps.nativeTitle(targetId) || !deps.store.session(targetId).createdInRelais || deps.store.isNamed(targetId)) {
    return {
      title: current.title,
      changed: false,
      conversationId: targetId,
      protected: true,
      hint: 'This conversation already has a name and keeps it. Pass force:true only when the user explicitly asked to rename it.'
    }
  }

  const result = deps.store.suggestTitle(targetId, args.title)
  if (result.changed) deps.changed()
  return { ...result, title: result.title ?? current.title, conversationId: targetId }
}

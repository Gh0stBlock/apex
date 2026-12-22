export function automaticTitle(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Titre invalide')
  const title = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/\u2014/g, '-')
  if (!title || title.length > 80 || /^(?:new conversation|nouvelle conversation|untitled|sans titre)$/i.test(title)) throw new Error('Donne un titre évocateur de 80 caractères maximum')
  return title
}

export const CONVERSATION_TITLE_INSTRUCTIONS = `
Conversation naming: use relais_browser.set_conversation_title to give this Apex conversation a short, evocative title once you understand the actual task. Use the conversation_id already provided to you. Summarize the work or objective in about 4-8 words, in the user's language. Do not copy the opening words of their message, an entire request, a URL, or generic labels like "Discussion". For example, "Ok normalement c'est une PR..." should become "Validation de la PR avant merge"; a request to add scheduled tasks should become "Création de routines par compte". Keep naming out of your visible answer. This name is permanent, because the user finds the conversation again by it: name the overall subject of their initial request, not the current step. Once a conversation has a name, never rename it, even when a later request drifts to another subject; Apex refuses it. Only when the user explicitly asks to rename a conversation or to keep its title updated, pass force:true (and optional target_id for another conversation). Do not read or modify a title file, do not start another agent or model request for naming, and do not include secrets or personal identifiers in the title.
Only the main agent should name this conversation. Subagents must not rename their parent's conversation.
`

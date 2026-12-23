// The text of a notification (Mac and iPhone): what the conversation needs, in a few words. The
// conversation's title is the notification's title; this is its body, never a whole reply.

import { bridgeControlDirective } from '../shared/githubBridge'

const LIMIT = 100

/** `progress`: Apex moves on by itself (quota pause, automatic resume); nothing ended and nothing is asked. */
export type ConversationNotificationKind = 'attention' | 'result' | 'progress'

/** Control and bidirectional characters out, spaces folded. */
function clean(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/—/g, '-').replace(/\s+/g, ' ').trim()
}

/** At most `max` characters, cut at a word, with an ellipsis when cut. */
export function clip(text: string, max: number): string {
  const t = clean(text)
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, '')}…`
}

/** The first sentence of a reply, without its Markdown. */
export function firstSentence(reply: string): string {
  const plain = clean(
    reply
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, '')
      .replace(/\*\*|__|~~|[*`]/g, '')
  )
  const end = plain.search(/[.!?…](\s|$)/)
  return end >= 0 ? plain.slice(0, end + 1) : plain
}

function body(prefix: string, detail: string | undefined): string {
  const d = detail ? clean(detail) : ''
  return d ? clip(`${prefix} : ${d}`, LIMIT) : prefix
}

/** What an approval is for, without its arguments (a command can hold a secret). */
function toolLabel(toolName: string, input: Record<string, unknown> | undefined): string {
  if (toolName === 'Bash') {
    const program = typeof input?.command === 'string' ? input.command.trim().split(/\s+/)[0] : ''
    return /^[\w./-]{1,30}$/.test(program ?? '') ? `commande ${program!.split('/').pop()}` : 'commande'
  }
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'CodexPatch'].includes(toolName)) return 'modification de fichiers'
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'accès web'
  const mcp = /^mcp__(.+?)__/.exec(toolName)
  if (mcp) return `outil ${mcp[1]}`
  return toolName
}

/** A turn is waiting for the user: a question, a plan, or an approval. */
export function attentionText(toolName: string, input?: Record<string, unknown>): string {
  if (toolName === 'AskUserQuestion') {
    const questions = Array.isArray(input?.questions) ? input!.questions : []
    const first = questions[0] as { question?: unknown } | undefined
    return body('Question', typeof first?.question === 'string' ? first.question : undefined)
  }
  if (toolName === 'ExitPlanMode') return 'Plan à valider'
  return body('Accord demandé', toolLabel(toolName, input))
}

const DONE = 'Terminé', FAILED = 'Erreur', DECISION = 'Décision attendue'

/** A turn ended: "Terminé", then the reply's first sentence when there is one. A reply that opens or ends with
 *  `[ATTENTION] <what to decide>` asks the user something: it says so instead. */
export function doneText(reply?: string): string {
  const directive = reply ? bridgeControlDirective(reply) : null
  if (directive?.kind === 'attention') return body(DECISION, firstSentence(directive.note ?? directive.body ?? ''))
  return body(DONE, reply ? firstSentence(reply) : undefined)
}

/** A turn failed. */
export function errorText(reason?: string): string {
  return body(FAILED, reason)
}

const says = (prefix: string) => (text: string): boolean => text === prefix || text.startsWith(`${prefix} : `)
export const isDone = says(DONE)
export const isError = says(FAILED)
export const isDecision = says(DECISION)

/** A test-wallet funding transfer waits for approval. */
export function fundingText(p: { amount: string; asset: string; network: string }): string {
  return body('Transfert à autoriser', `${p.amount} ${p.asset} · ${p.network}`)
}

/** Detail of the native funding approval dialog. An allowlisted extra token also shows its contract. */
export function fundingDetail(p: { context: string; purpose: string; asset: string; tokenContract?: string; to: string; maxFee: string }): string {
  const contract = p.tokenContract ? `Contrat du jeton ${p.asset} : ${p.tokenContract}\n` : ''
  return `${p.context}\n\nObjectif : ${p.purpose}\n${contract}Wallet destinataire : ${p.to}\nFrais maximum : ${p.maxFee}\n\nAutorisation pour ce seul prélèvement. Les fonds de test inutilisés doivent revenir au wallet partagé.`
}

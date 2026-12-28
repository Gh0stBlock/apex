import { conversationLinkId } from './conversationLinks'
import { LAUNCH_HEADER, LAUNCH_RELAUNCH_PROMPT } from './launchRelaunch'
import { RESUME_INTERRUPTED_PROMPT } from './recovery'

/** Thresholds for collapsing user bubbles so long pasted prompts do not flood the timeline. */
export const PLAIN_COLLAPSE_LINES = 9
export const PLAIN_COLLAPSE_CHARS = 650

const PREVIEW_MAX_CHARS = 180

const APEX_CONVERSATION_RE =
  /^\[Message from Apex conversation:\s*([^\r\n\]]+)\](?:\r?\nSource:\s*(apex:\/\/conversation\/[^\s\r\n]+))?(?:\r?\n([\s\S]*))?$/

const AGENT_CHAT_RE = /^\[Agent Chat\s*·\s*([^\r\n\]]+)\]\r?\n([\s\S]*)$/

/** Written by `routinePrompt`, in the language of the app. */
const ROUTINE_RE = /^\[(?:Apex routine|Routine Apex)\s*:\s*([^\r\n]+)\]\r?\n([\s\S]*)$/

/** Another session of the same engine, outside Apex's own messages. */
const PEER_RE = /^<cross-session-message\b([^>]*)>\r?\n?([\s\S]*?)(?:\r?\n?<\/cross-session-message>\s*)?$/

/** Several held messages are delivered as one: every envelope after the first. */
const NEXT_ENVELOPE_RE = /\n\n\[Message from Apex conversation:[^\r\n\]]+\]\r?\nSource: apex:\/\/conversation\//g

/** See `quotaResumes.ts`. */
const QUOTA_RESUME_RE = /^\[Scheduled quota resume\](?:\r?\nSource:\s*(apex:\/\/conversation\/[^\s\r\n]+))?\r?\n([\s\S]*)$/

/** Sent when the user saved the login an agent was waiting for (`resume` in `src/main/index.ts`). */
const LOGIN_RE = /^(?:The login for \S+ is saved in the vault \("[^\r\n]*"\)\. Sign in and continue\.|L’identifiant pour \S+ est enregistré dans le coffre \(« [^\r\n]* »\)\. Connecte-toi et continue\.)$/

/** Enough of the texts Apex always sends as they are, so a later change to their end keeps older threads quiet. */
const RESUME_START = RESUME_INTERRUPTED_PROMPT.slice(0, 80)
const LAUNCH_START = LAUNCH_RELAUNCH_PROMPT.slice(0, 80)

/** What Apex adds, as one last line, after the task an agent gives to a new conversation. */
const MISSION_END_RE = /\n\nApex delegated work: focus on this assigned task\. Use an isolated worktree[^\r\n]*$/

/** Context an engine or Apex carries into a conversation: a compaction summary, a change of account, an import. */
const CONTEXT_STARTS = [
  'This session is being continued from a previous conversation that ran out of context',
  'This is a handover in the same Relais conversation from ',
  'This conversation was imported from claude.ai, project '
]

/** A line that asks for the user, as agents write it (see the Agent Chat router protocol). */
const ATTENTION_RE = /^\s*\[ATTENTION\]/im

const AGENT_CHAT_BOILERPLATE_RE =
  /^(?:Shared chat room:|New message\(s\) in |Recent messages in this room|No messages in this room yet\.|User instruction for you|Agent Chat router protocol|Your conversation_id )/i

/**
 * A message nobody typed. Another conversation, Agent Chat or a routine sent it, an agent wrote it to start this
 * conversation (`mission`), Apex sent it to continue interrupted work (`resume`), or it only carries `context`.
 */
export interface TrafficMessage {
  kind: 'conversation' | 'agent-chat' | 'routine' | 'mission' | 'resume' | 'context'
  /** Who sent it. Empty for the last three: the interface names them. */
  title: string
  /** Why Apex continued the work. */
  reason?: 'interrupted' | 'quota' | 'launch' | 'login'
  sourceUrl?: string
  body: string
  preview: string
  lineCount: number
  /** One of its lines asks for the user. */
  attention: boolean
}

export type ParsedUserMessage =
  | TrafficMessage
  | {
      kind: 'long'
      body: string
      preview: string
      lineCount: number
    }
  | {
      kind: 'plain'
      body: string
      lineCount: number
    }

function countLines(text: string): number {
  if (!text) return 0
  return text.split(/\r?\n/).length
}

function normalizeSpace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function clipPreview(text: string, maxChars = PREVIEW_MAX_CHARS): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function buildPreview(body: string, skipBoilerplate = false): string {
  const rawLines = body
    .split(/\r?\n/)
    .map(normalizeSpace)
    .filter(line => line.length > 0 && !/^[-_=*]{3,}$/.test(line))
  if (!rawLines.length) return ''
  const preferred = skipBoilerplate ? rawLines.filter(line => !AGENT_CHAT_BOILERPLATE_RE.test(line)) : rawLines
  const lines = preferred.length ? preferred : rawLines
  const first = lines[0]
  if (first.length < 70 && lines.length > 1) {
    return clipPreview(`${first} · ${lines[1]}`)
  }
  return clipPreview(first)
}

const FROM_SOMEONE: ReadonlySet<TrafficMessage['kind']> = new Set(['conversation', 'agent-chat', 'routine'])

function traffic(kind: TrafficMessage['kind'], title: string, text: string, extra: Pick<TrafficMessage, 'sourceUrl' | 'reason'> = {}): TrafficMessage {
  const body = text.replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
  return {
    kind,
    title: normalizeSpace(title),
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.sourceUrl ? { sourceUrl: extra.sourceUrl } : {}),
    body,
    preview: kind === 'context' || extra.reason === 'login' || isApexPrompt(body) ? ''
      // The first line of a routine only says when it was due.
      : buildPreview(kind === 'routine' ? body.replace(/^.*(?:\r?\n)+/, '') : body, kind === 'agent-chat'),
    lineCount: countLines(body),
    // A mission tells the agent how to ask for the user: that is not a request to the user.
    attention: FROM_SOMEONE.has(kind) && ATTENTION_RE.test(body)
  }
}

const source = (url: string | undefined): string | undefined => {
  const link = url?.trim()
  return link && conversationLinkId(link) ? link : undefined
}

const attribute = (attributes: string, name: string): string =>
  (new RegExp(`\\s${name}="([^"]*)"`).exec(attributes)?.[1] ?? '')
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')

const isApexPrompt = (text: string): boolean => text.startsWith(RESUME_START) || text.startsWith(LAUNCH_START)
const isContext = (text: string): boolean => CONTEXT_STARTS.some(start => text.startsWith(start))

/** Apex or the engine wrote it to keep the work going: it says nothing about the subject (titles, search). */
export function isTechnicalPrompt(text: string): boolean {
  return isApexPrompt(text) || isContext(text) || QUOTA_RESUME_RE.test(text) || text.startsWith(LAUNCH_HEADER) || LOGIN_RE.test(text)
}

/** The line that ends a mission, '' for any other text: kept when a long message is cut, it says who wrote it. */
export function missionEnd(text: string): string {
  return MISSION_END_RE.exec(text)?.[0] ?? ''
}

/**
 * Classifies a user/incoming message text: what nobody typed renders as one quiet line, large pasted prompts behind a
 * disclosure, and everything else stays untouched.
 */
export function parseUserMessage(text: string): ParsedUserMessage {
  const conversation = APEX_CONVERSATION_RE.exec(text)
  if (conversation) {
    const more = text.match(NEXT_ENVELOPE_RE)?.length ?? 0
    return traffic('conversation', more ? `${conversation[1]} +${more}` : conversation[1], conversation[3] ?? '', { sourceUrl: source(conversation[2]) })
  }
  const chat = AGENT_CHAT_RE.exec(text)
  if (chat) return traffic('agent-chat', chat[1], chat[2])
  const routine = ROUTINE_RE.exec(text)
  if (routine) return traffic('routine', routine[1], routine[2])
  const peer = PEER_RE.exec(text)
  if (peer) return traffic('conversation', attribute(peer[1], 'from-name') || 'Claude', peer[2])
  const quota = QUOTA_RESUME_RE.exec(text)
  if (quota) return traffic('resume', '', quota[2], { reason: 'quota', sourceUrl: source(quota[1]) })
  if (text.startsWith(LAUNCH_HEADER)) return traffic('resume', '', text.slice(LAUNCH_HEADER.length), { reason: 'launch' })
  if (LOGIN_RE.test(text)) return traffic('resume', '', text, { reason: 'login' })
  if (isApexPrompt(text)) return traffic('resume', '', text, { reason: text.startsWith(RESUME_START) ? 'interrupted' : 'launch' })
  const end = missionEnd(text)
  if (end) return traffic('mission', '', text.slice(0, -end.length))
  if (isContext(text)) return traffic('context', '', text)

  const lineCount = countLines(text)
  if (text.length > 0 && (lineCount >= PLAIN_COLLAPSE_LINES || text.length >= PLAIN_COLLAPSE_CHARS)) {
    return {
      kind: 'long',
      body: text,
      preview: buildPreview(text),
      lineCount
    }
  }

  return {
    kind: 'plain',
    body: text,
    lineCount
  }
}

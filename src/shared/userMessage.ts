import { conversationLinkId } from './conversationLinks'

/** Thresholds for collapsing user bubbles so long pasted prompts do not flood the timeline. */
export const PLAIN_COLLAPSE_LINES = 9
export const PLAIN_COLLAPSE_CHARS = 650

const PREVIEW_MAX_CHARS = 180

const APEX_CONVERSATION_RE =
  /^\[Message from Apex conversation:\s*([^\r\n\]]+)\](?:\r?\nSource:\s*(apex:\/\/conversation\/[^\s\r\n]+))?(?:\r?\n([\s\S]*))?$/

const AGENT_CHAT_RE = /^\[Agent Chat\s*·\s*([^\r\n\]]+)\]\r?\n([\s\S]*)$/

/** Written by `routinePrompt`, in the language of the app. */
const ROUTINE_RE = /^\[(?:Apex routine|Routine Apex)\s*:\s*([^\r\n]+)\]\r?\n([\s\S]*)$/

/** A line that asks for the user, as agents write it (see the Agent Chat router protocol). */
const ATTENTION_RE = /^\s*\[ATTENTION\]/im

const AGENT_CHAT_BOILERPLATE_RE =
  /^(?:Shared chat room:|New message\(s\) in |Recent messages in this room|No messages in this room yet\.|User instruction for you|Agent Chat router protocol|Your conversation_id )/i

/** A message nobody typed: another conversation, Agent Chat or a routine sent it. */
export interface TrafficMessage {
  kind: 'conversation' | 'agent-chat' | 'routine'
  title: string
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

function traffic(kind: TrafficMessage['kind'], title: string, text: string, sourceUrl?: string): TrafficMessage {
  const body = text.replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
  return {
    kind,
    title: normalizeSpace(title),
    ...(sourceUrl ? { sourceUrl } : {}),
    body,
    // The first line of a routine only says when it was due.
    preview: buildPreview(kind === 'routine' ? body.replace(/^.*(?:\r?\n)+/, '') : body, kind === 'agent-chat'),
    lineCount: countLines(body),
    attention: ATTENTION_RE.test(body)
  }
}

/**
 * Classifies a user/incoming message text: messages from other conversations, Agent Chat wakes and routines render as
 * one quiet line, large pasted prompts behind a disclosure, and everything else stays untouched.
 */
export function parseUserMessage(text: string): ParsedUserMessage {
  const conversation = APEX_CONVERSATION_RE.exec(text)
  if (conversation) {
    const source = conversation[2]?.trim()
    return traffic('conversation', conversation[1], conversation[3] ?? '', source && conversationLinkId(source) ? source : undefined)
  }
  const chat = AGENT_CHAT_RE.exec(text)
  if (chat) return traffic('agent-chat', chat[1], chat[2])
  const routine = ROUTINE_RE.exec(text)
  if (routine) return traffic('routine', routine[1], routine[2])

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

import { conversationLinkId } from './conversationLinks'

/**
 * Thresholds for collapsing user bubbles so long relayed or pasted prompts do not flood the timeline.
 * Structured inter-conversation and Agent Chat messages collapse earlier than normal human prompts.
 */
export const STRUCTURED_COLLAPSE_LINES = 4
export const STRUCTURED_COLLAPSE_CHARS = 180
export const PLAIN_COLLAPSE_LINES = 9
export const PLAIN_COLLAPSE_CHARS = 650

const PREVIEW_MAX_CHARS = 180

const APEX_CONVERSATION_RE =
  /^\[Message from Apex conversation:\s*([^\r\n\]]+)\](?:\r?\nSource:\s*(apex:\/\/conversation\/[^\s\r\n]+))?(?:\r?\n([\s\S]*))?$/

const AGENT_CHAT_RE = /^\[Agent Chat\s*·\s*([^\r\n\]]+)\]\r?\n([\s\S]*)$/

const AGENT_CHAT_BOILERPLATE_RE =
  /^(?:Shared chat room:|New message\(s\) in |Recent messages in this room|No messages in this room yet\.|User instruction for you|Agent Chat router protocol|Your conversation_id )/i

export type ParsedUserMessage =
  | {
      kind: 'conversation'
      title: string
      sourceUrl?: string
      body: string
      preview: string
      lineCount: number
      collapsible: boolean
    }
  | {
      kind: 'agent-chat'
      title: string
      body: string
      preview: string
      lineCount: number
      collapsible: boolean
    }
  | {
      kind: 'long'
      body: string
      preview: string
      lineCount: number
      collapsible: true
    }
  | {
      kind: 'plain'
      body: string
      lineCount: number
      collapsible: false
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

/**
 * Classifies a user/incoming message text so long inter-conversation messages, Agent Chat wakes
 * and large pasted prompts can render behind a compact disclosure dropdown while short messages
 * stay untouched.
 */
export function parseUserMessage(text: string): ParsedUserMessage {
  const convMatch = APEX_CONVERSATION_RE.exec(text)
  if (convMatch) {
    const title = normalizeSpace(convMatch[1])
    const rawSource = convMatch[2]?.trim()
    const sourceUrl = rawSource && conversationLinkId(rawSource) ? rawSource : undefined
    const body = (convMatch[3] ?? '').replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
    const lineCount = countLines(body)
    const collapsible = body.length > 0 && (lineCount >= STRUCTURED_COLLAPSE_LINES || body.length >= STRUCTURED_COLLAPSE_CHARS)
    return {
      kind: 'conversation',
      title,
      ...(sourceUrl ? { sourceUrl } : {}),
      body,
      preview: buildPreview(body),
      lineCount,
      collapsible
    }
  }

  const chatMatch = AGENT_CHAT_RE.exec(text)
  if (chatMatch) {
    const title = normalizeSpace(chatMatch[1])
    const body = (chatMatch[2] ?? '').replace(/^(?:\r?\n)+/, '').replace(/\s+$/, '')
    const lineCount = countLines(body)
    const collapsible = body.length > 0 && (lineCount >= STRUCTURED_COLLAPSE_LINES || body.length >= STRUCTURED_COLLAPSE_CHARS)
    return {
      kind: 'agent-chat',
      title,
      body,
      preview: buildPreview(body, true),
      lineCount,
      collapsible
    }
  }

  const lineCount = countLines(text)
  if (text.length > 0 && (lineCount >= PLAIN_COLLAPSE_LINES || text.length >= PLAIN_COLLAPSE_CHARS)) {
    return {
      kind: 'long',
      body: text,
      preview: buildPreview(text),
      lineCount,
      collapsible: true
    }
  }

  return {
    kind: 'plain',
    body: text,
    lineCount,
    collapsible: false
  }
}

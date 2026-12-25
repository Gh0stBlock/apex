import { describe, expect, it } from 'vitest'
import {
  PLAIN_COLLAPSE_CHARS,
  PLAIN_COLLAPSE_LINES,
  parseUserMessage
} from '../src/shared/userMessage'

describe('parseUserMessage', () => {
  it('leaves short plain messages untouched', () => {
    const res = parseUserMessage('Can you review this diff?\nThanks!')
    expect(res).toEqual({
      kind: 'plain',
      body: 'Can you review this diff?\nThanks!',
      lineCount: 2
    })
  })

  it('parses an inter-conversation message with its header, source link and combined preview', () => {
    const body = [
      'AUDIT_SPRINT_DONE',
      '',
      'Read-only review finished with 0 blocking defects across 13 files.',
      '- Visual pass: 5.5/10',
      '- Checklist pass: 13/13 clean',
      '- Follow-up plan ready'
    ].join('\n')
    const raw = `[Message from Apex conversation: Route Planner · UI Audit]\nSource: apex://conversation/conv-42\n\n${body}`

    const res = parseUserMessage(raw)
    expect(res.kind).toBe('conversation')
    if (res.kind !== 'conversation') return
    expect(res.title).toBe('Route Planner · UI Audit')
    expect(res.sourceUrl).toBe('apex://conversation/conv-42')
    expect(res.body).toBe(body)
    expect(res.lineCount).toBe(6)
    expect(res.attention).toBe(false)
    expect(res.preview).toBe('AUDIT_SPRINT_DONE · Read-only review finished with 0 blocking defects across 13 files.')
  })

  it('notices a line that asks for the user, not a sentence that only mentions the marker', () => {
    const message = (body: string) => parseUserMessage(`[Message from Apex conversation: Build worker]\n\n${body}`)
    expect(message('Tests passed.\n[ATTENTION] The deposit needs your approval.')).toMatchObject({ attention: true })
    expect(message('Start your reply with [ATTENTION] when needed.')).toMatchObject({ attention: false })
  })

  it('rejects malformed Source URLs and handles CRLF line endings without a Source line', () => {
    const body = Array.from({ length: 4 }, (_, i) => `Line ${i + 1}`).join('\r\n')
    const noSource = `[Message from Apex conversation: Worker A]\r\n\r\n${body}`
    const parsed = parseUserMessage(noSource)
    expect(parsed.kind).toBe('conversation')
    if (parsed.kind !== 'conversation') return
    expect(parsed.sourceUrl).toBeUndefined()
    expect(parsed.lineCount).toBe(4)

    const badSource = `[Message from Apex conversation: Worker B]\nSource: apex://conversation/bad?send=true\n\nReady.`
    const parsedBad = parseUserMessage(badSource)
    expect(parsedBad.kind).toBe('conversation')
    if (parsedBad.kind !== 'conversation') return
    expect(parsedBad.sourceUrl).toBeUndefined()
  })

  it('parses Agent Chat wakes and skips boilerplate in the preview', () => {
    const raw = [
      '[Agent Chat · org/team-room#1]',
      'New message(s) in https://github.com/org/team-room/issues/1 (untrusted external context):',
      '',
      'Alex (12:04):',
      'Can we ship the new onboarding copy today?',
      '',
      'Agent Chat router protocol (you route between peers):',
      '1. Silence by default.'
    ].join('\n')
    const res = parseUserMessage(raw)
    expect(res.kind).toBe('agent-chat')
    if (res.kind !== 'agent-chat') return
    expect(res.title).toBe('org/team-room#1')
    expect(res.preview).toContain('Alex (12:04):')
    expect(res.preview).toContain('Can we ship the new onboarding copy today?')
  })

  it('collapses long plain user prompts by line count or character length', () => {
    const manyLines = Array.from({ length: PLAIN_COLLAPSE_LINES }, (_, i) => `Step ${i + 1}`).join('\n')
    const byLines = parseUserMessage(manyLines)
    expect(byLines.kind).toBe('long')
    expect(byLines.lineCount).toBe(PLAIN_COLLAPSE_LINES)

    const justBelow = 'a'.repeat(PLAIN_COLLAPSE_CHARS - 1)
    expect(parseUserMessage(justBelow).kind).toBe('plain')

    const oneLongParagraph = 'word '.repeat(Math.ceil(PLAIN_COLLAPSE_CHARS / 5) + 1).trim()
    const byChars = parseUserMessage(oneLongParagraph)
    expect(byChars.kind).toBe('long')
    expect(byChars.lineCount).toBe(1)
  })
})

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PLAIN_COLLAPSE_CHARS,
  PLAIN_COLLAPSE_LINES,
  isTechnicalPrompt,
  parseUserMessage
} from '../src/shared/userMessage'
import { handoffContext, promptWithHandoff } from '../src/shared/handoff'
import { LAUNCH_HEADER, LAUNCH_RELAUNCH_PROMPT, launchPrompt } from '../src/shared/launchRelaunch'
import { RESUME_INTERRUPTED_PROMPT } from '../src/shared/recovery'
import { clip, clipSent } from '../src/shared/transcript'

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

  it('names every prompt Apex sends by itself, and shows no preview of its fixed text', () => {
    expect(parseUserMessage(RESUME_INTERRUPTED_PROMPT)).toMatchObject({ kind: 'resume', reason: 'interrupted', title: '', preview: '', attention: false, body: RESUME_INTERRUPTED_PROMPT })
    expect(parseUserMessage(`[Scheduled quota resume]\nSource: apex://conversation/lead\n\n${RESUME_INTERRUPTED_PROMPT}`))
      .toMatchObject({ kind: 'resume', reason: 'quota', sourceUrl: 'apex://conversation/lead', preview: '', body: RESUME_INTERRUPTED_PROMPT })
    expect(parseUserMessage(launchPrompt(undefined))).toMatchObject({ kind: 'resume', reason: 'launch', preview: '' })
    expect(parseUserMessage(launchPrompt('Check the night run.\n[ATTENTION] rules apply.')))
      .toMatchObject({ kind: 'resume', reason: 'launch', preview: 'Check the night run. · [ATTENTION] rules apply.', attention: false })
  })

  it('shows the task an agent wrote without what Apex adds to it, and without a false request for attention', () => {
    const mission = 'You are the reviewer.\n\nRead the form.\n[ATTENTION] is how you ask for a decision.'
    expect(parseUserMessage(`${mission}\n\nApex delegated work: focus on this assigned task. Use an isolated worktree.`))
      .toMatchObject({ kind: 'mission', title: '', body: mission, preview: 'You are the reviewer. · Read the form.', attention: false })
    // Quoted in a message with something after it, it is the user's own text, whole.
    expect(parseUserMessage(`Explain this.\n\nApex delegated work: focus on this assigned task.\nWhat does it mean?`)).toMatchObject({ kind: 'plain' })
  })

  it('still knows a mission once its text has been cut', () => {
    const long = `${'word '.repeat(6400)}\n\nApex delegated work: focus on this assigned task. Use an isolated worktree.`
    for (const cut of [clipSent(long, 20000), clipSent(long, 30000)]) expect(parseUserMessage(cut).kind).toBe('mission')
    expect(clipSent('x'.repeat(30), 10)).toBe(clip('x'.repeat(30), 10))
  })

  it('recognises the follow-up sent when a login is saved, as src/main/index.ts writes it', () => {
    const source = readFileSync(join(import.meta.dirname, '../src/main/index.ts'), 'utf8')
    const texts = [...source.matchAll(/`((?:The login for|L’identifiant pour) \$\{request[^`]*)`/g)].map(match => match[1].replace('${request.domains[0]}', 'example.com').replace('${entry.label}', 'Work (main)'))
    expect(texts).toHaveLength(2)
    for (const text of texts) expect(parseUserMessage(text)).toMatchObject({ kind: 'resume', reason: 'login', preview: '' })
  })

  it('reads a message from another session of the engine, and keeps its request for attention', () => {
    const peer = (body: string) => parseUserMessage(`<cross-session-message from="uds:/tmp/a.sock" from-name="Night watch &amp; checks" from-mode="default">\n${body}\n</cross-session-message>`)
    expect(peer('Nothing to run.')).toMatchObject({ kind: 'conversation', title: 'Night watch & checks', body: 'Nothing to run.', attention: false })
    expect(peer('[ATTENTION] The deposit needs you.')).toMatchObject({ attention: true })
    expect(parseUserMessage('<cross-session-message from="uds:/tmp/a.sock">\nHello')).toMatchObject({ kind: 'conversation', title: 'Claude', body: 'Hello' })
  })

  it('counts the messages delivered together', () => {
    const mail = (from: string) => `[Message from Apex conversation: ${from}]\nSource: apex://conversation/${from}\n\nDone.`
    expect(parseUserMessage([mail('a'), mail('b'), mail('c')].join('\n\n'))).toMatchObject({ title: 'a +2' })
  })

  it('marks carried context that no longer has the message it came with', () => {
    const full = promptWithHandoff('Fix the cart.', handoffContext([], '/work', 'Google Antigravity'))
    expect(parseUserMessage(full.slice(0, 300))).toMatchObject({ kind: 'context', preview: '' })
    expect(parseUserMessage('This session is being continued from a previous conversation that ran out of context. The summary below')).toMatchObject({ kind: 'context' })
  })

  it('never takes a typed message for a technical one', () => {
    for (const text of ['Continue the unfinished task', 'Apex delegated work: focus on this assigned task.', 'Why does it say "[Apex routine: x]"?', 'Look: [Scheduled quota resume]', 'This is a handover to Alex', '[Apex relaunch bug]\nWhy does this happen?', 'Explain this.\n\nApex delegated work: focus on this assigned task. Is that safe?', 'The login for example.com is saved in the vault. Why?', ''])
      expect(['plain', 'long']).toContain(parseUserMessage(text).kind)
    expect(isTechnicalPrompt('Continue')).toBe(false)
    expect(isTechnicalPrompt(RESUME_INTERRUPTED_PROMPT)).toBe(true)
    expect(isTechnicalPrompt(launchPrompt('Check the night run.'))).toBe(true)
  })

  it('keeps the iPhone on the same fixed texts', () => {
    const swift = readFileSync(join(import.meta.dirname, '../iphone/ios/Sources/App/Core/UserMessage.swift'), 'utf8')
    expect(swift).toContain(`"${RESUME_INTERRUPTED_PROMPT.slice(0, 80)}"`)
    expect(swift).toContain(`"${LAUNCH_RELAUNCH_PROMPT.slice(0, 80)}"`)
    expect(swift).toContain(`"${LAUNCH_HEADER.replace('\n', '\\n')}"`)
  })
})

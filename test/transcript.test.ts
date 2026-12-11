import { describe, expect, it } from 'vitest'
import { applyPatches, clipValue, normalizeEntry, titleFromPrompt } from '../src/shared/transcript'
import type { Item } from '../src/shared/types'

const build = (entries: unknown[]): Item[] => {
  const items: Item[] = []
  const index = new Map<string, number>()
  for (const e of entries) applyPatches(items, index, normalizeEntry(e))
  return items
}

describe('normalizeEntry', () => {
  it('turns a prompt, a tool call, its result and the answer into four items', () => {
    const items = build([
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Liste les fichiers' } },
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'thinking', thinking: '', signature: 'x' }] } },
      { type: 'assistant', uuid: 'a2', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt\nb.txt' }] } },
      { type: 'assistant', uuid: 'a3', message: { id: 'm2', content: [{ type: 'text', text: 'Deux fichiers.' }] } }
    ])
    expect(items.map((i) => i.kind)).toEqual(['user', 'tool', 'text'])
    const tool = items[1] as Extract<Item, { kind: 'tool' }>
    expect(tool).toMatchObject({ id: 'toolu_1', name: 'Bash', done: true, result: 'a.txt\nb.txt', isError: false })
  })

  it('skips meta messages, sidechains, subagent messages and system reminders', () => {
    const items = build([
      { type: 'user', uuid: 'm', isMeta: true, message: { content: 'Base directory for this skill' } },
      { type: 'assistant', uuid: 's', isSidechain: true, message: { content: [{ type: 'text', text: 'side' }] } },
      { type: 'assistant', uuid: 'p', parent_tool_use_id: 'toolu_x', message: { content: [{ type: 'text', text: 'sub' }] } },
      { type: 'user', uuid: 'r', message: { content: '<system-reminder>hidden</system-reminder>' } }
    ])
    expect(items).toEqual([])
  })

  it('keeps human slash commands as user turns while interruptions and compaction are notices', () => {
    const items = build([
      { type: 'user', uuid: 'c', message: { content: '<command-name>/model</command-name> <command-message>model</command-message> <command-args>opus</command-args>' } },
      { type: 'user', uuid: 'i', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'system', uuid: 'b', subtype: 'compact_boundary', content: 'Conversation compacted' },
      { type: 'user', uuid: 's', isCompactSummary: true, message: { content: 'This session is being continued' } }
    ])
    expect(items[0]).toMatchObject({kind:'user',id:'c'})
    expect(items.map((i) => (i.kind === 'notice' || i.kind==='user' ? i.text : i.kind))).toEqual([
      '/model opus',
      'Interrompu',
      'Contexte compacté',
      'Contexte compacté : la suite repart d’un résumé de la conversation.'
    ])
  })

  it('shows a rate-limit message as an error notice, not as Claude speaking', () => {
    const items = build([
      {
        type: 'assistant',
        uuid: 'x',
        error: 'rate_limit',
        is_api_error_message: true,
        message: { id: 'y', model: '<synthetic>', content: [{ type: 'text', text: "You've hit your session limit · resets 2:10pm" }] }
      }
    ])
    expect(items).toEqual([{ id: 'x:0', kind: 'notice', tone: 'error', text: "You've hit your session limit · resets 2:10pm" }])
  })

  it('counts images in a prompt', () => {
    const items = build([
      {
        type: 'user',
        uuid: 'img',
        message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'regarde' }] }
      }
    ])
    expect(items).toEqual([{ id: 'img', kind: 'user', text: 'regarde', images: 1 }])
  })

  it('drops a tool result whose call is not in view (history cut)', () => {
    const items = build([{ type: 'user', uuid: 'u', message: { content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }] } }])
    expect(items).toEqual([])
  })

  it('never throws on garbage', () => {
    for (const g of [null, 1, 'x', {}, { type: 'assistant' }, { type: 'user', message: { content: 5 } }]) {
      expect(() => normalizeEntry(g)).not.toThrow()
    }
  })
})

describe('helpers', () => {
  it('clips long strings inside tool inputs', () => {
    const v = clipValue({ content: 'x'.repeat(10000), nested: [{ a: 'y'.repeat(7000) }] }) as any
    expect(v.content.length).toBeLessThan(6100)
    expect(v.nested[0].a.length).toBeLessThan(6100)
  })

  it('makes a short title from a prompt', () => {
    expect(titleFromPrompt('  Fais   un plan\npour <b>l’app</b> ')).toBe('Fais un plan pour l’app')
    expect(titleFromPrompt('a'.repeat(100)).length).toBeLessThanOrEqual(70)
    expect(titleFromPrompt('')).toBe('Sans titre')
  })
})

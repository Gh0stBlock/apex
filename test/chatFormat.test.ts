import {describe, expect, it} from 'vitest'
import {CHAT_FORMAT_INSTRUCTIONS} from '../src/shared/chatFormat'
import {sharedInstructions} from '../src/main/instructions'

describe('chat layout guidance', () => {
  it('steers agents away from dense nested bullets and backticked prose', () => {
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('compact table with one row per item')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('Nest at most one level')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('"|" separators')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('Use backticks only for code')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain("the user's and project's instructions on length, language and tone still apply")
    expect(CHAT_FORMAT_INSTRUCTIONS).not.toContain('\u2014')
  })

  it('teaches rich views and collapsible sections with their sandbox limits', () => {
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('fenced code block whose language is apex-view')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('no network, storage, navigation or access to Apex')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('Chart.js 4 is preloaded')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('var(--series-1)')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('<details><summary>Title</summary>')
    expect(CHAT_FORMAT_INSTRUCTIONS).toContain('Keep the key numbers and conclusion in the Markdown text')
  })

  it('reaches every engine through the shared instructions, once', () => {
    for (const household of [false, true]) {
      const text = sharedInstructions(household)
      expect(text.split('Chat layout in Apex:').length - 1).toBe(1)
      expect(text.indexOf('Chat layout in Apex:')).toBeLessThan(text.indexOf('Conversation naming:'))
    }
  })
})

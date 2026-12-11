import { describe, expect, it } from 'vitest'
import { newConversationCwd } from '../src/main/conversationCwd'

describe('newConversationCwd', () => {
  it('starts new conversations in ~/Claude, whatever folder was used last', () => {
    const exists = (path: string) => path === '/Users/alex/Claude' || path === '/Users/alex/Claude/code/review-worktree'
    expect(newConversationCwd('/Users/alex', exists, '/Users/alex/Claude/code/review-worktree')).toBe('/Users/alex/Claude')
  })

  it('falls back to the last folder on machines without ~/Claude', () => {
    expect(newConversationCwd('/Users/x', (path) => path === '/Users/x/work', '/Users/x/work')).toBe('/Users/x/work')
  })

  it('never proposes a folder that no longer exists, nor anything on a cold first run', () => {
    expect(newConversationCwd('/Users/x', () => false, '/Users/x/removed-worktree')).toBeNull()
    expect(newConversationCwd('/Users/x', () => false)).toBeNull()
  })
})

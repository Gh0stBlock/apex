// The working folder a new conversation starts in, unless a project or a manual choice sets another.
// It used to be the folder of the last conversation created by anyone (agents included), so new topics
// landed in unrelated repositories or temporary review worktrees. `~/Claude` is the neutral root whose
// CLAUDE.md maps every project: the agent goes to the right repository itself.

import { join } from 'node:path'

export function newConversationCwd(home: string, exists: (path: string) => boolean, lastCwd?: string): string | null {
  const root = join(home, 'Claude')
  if (exists(root)) return root
  // Machines without ~/Claude keep the previous behavior.
  return lastCwd && exists(lastCwd) ? lastCwd : null
}

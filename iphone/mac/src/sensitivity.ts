// What needs a fresh Face ID (SECURITY.md section 7), decided from the Mac's own records.

import type { PermissionMode, PermissionRequest, Provider } from '../../../src/shared/types'
import { providerMode } from '../../../src/shared/accountModels'

const RANK: Record<PermissionMode, number> = { plan: 0, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 }

/** Rank the engine's normalized mode, including Codex `auto` running as Manual. */
export function effectiveRank(mode: PermissionMode, provider: Provider): number {
  return RANK[providerMode(provider, mode)]
}

/** Whether going from one mode/provider to another loosens what the agent may do unasked. */
export function isRaise(from: { mode: PermissionMode; provider: Provider }, to: { mode: PermissionMode; provider: Provider }): boolean {
  return effectiveRank(to.mode, to.provider) > effectiveRank(from.mode, from.provider)
}

/**
 * Connector tools that only read. Empty in v1: every MCP approval asks for Face ID. In the user's
 * default mode (no approvals) the engine only asks before the guarded connector actions anyway.
 */
export const READ_ONLY_MCP = new Set<string>()

/** Allowing this request needs the sensitive key. */
export function approvalSensitive(req: PermissionRequest): boolean {
  // ACP describes diverse actions through a single tool name.
  if (req.provider === 'antigravity') return true
  if (req.toolName.startsWith('mcp__')) return !READ_ONLY_MCP.has(req.toolName)
  if (req.toolName === 'ExitPlanMode') return true
  if (req.provider === 'codex' && req.toolName === 'CodexPatch') return true
  // Shell commands and file writes act on the Mac with the user's authority: a fresh Face ID, never the lease alone.
  if (SHELL_OR_WRITE.has(req.toolName)) return true
  return false
}

/** Tools whose approval runs a command or writes files on the Mac. */
export const SHELL_OR_WRITE = new Set(['Bash', 'BashOutput', 'KillShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * Requests the phone may only deny. A Codex file approval carries only the granted root, not the
 * complete list of changed files and diffs (section 8): approving it happens on the Mac.
 */
export function antigravityOneTimeGrant(req: PermissionRequest) {
  const grants = req.options?.filter(option => option.kind === 'allow_once')
  return grants?.length === 1 ? grants[0] : undefined
}

export function remoteAllowForbidden(req: PermissionRequest): boolean {
  return (req.provider === 'codex' && req.toolName === 'CodexPatch') ||
    (req.provider === 'antigravity' && !antigravityOneTimeGrant(req))
}

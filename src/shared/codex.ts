// Codex v2 thread items and usage are different from Claude's stream-json transcript.
// Normalize only the public app-server fields; no dependency on ChatGPT's internal databases.

import { hideVaultPassword } from './passwordVault'
import { clip, clipSent, clipValue } from './transcript'
import type { ItemPatch, MessageImage, PermissionMode } from './types'
import {visibleProjectPrompt} from './projects'
import {decodeFilePrompt} from './fileAttachments'

export function codexPermissions(mode: PermissionMode, cwd: string): { approvalPolicy: string; sandbox: string; sandboxPolicy: Record<string, unknown> } {
  if (mode === 'bypassPermissions') return { approvalPolicy: 'never', sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' } }
  if (mode === 'plan') return { approvalPolicy: 'on-request', sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: true } }
  return { approvalPolicy: mode === 'default' ? 'untrusted' : 'on-request', sandbox: 'workspace-write', sandboxPolicy: { type: 'workspaceWrite', writableRoots: [cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false } }
}

export function codexItem(item: any, completed = true, image?: (block: unknown) => MessageImage | undefined,turnModel?:string): ItemPatch[] {
  if (!item?.id || typeof item.type !== 'string') return []
  const id = String(item.id)
  switch (item.type) {
    case 'userMessage': {
      const content = Array.isArray(item.content) ? item.content : []
      const attachments = content.filter((b: any) => b.type === 'image').flatMap((b: unknown) => {const preview = image?.(b); return preview ? [preview] : []}).slice(0, 8)
      const raw=content.filter((b:any)=>b.type==='text').map((b:any)=>b.text).join('\n\n'),files=decodeFilePrompt(raw).files
      return [{ id: item.clientId ?? id, kind: 'user', text: clipSent(visibleProjectPrompt(raw), 30000), images: content.filter((b: any) => b.type === 'image' || b.type === 'localImage').length || undefined, ...(attachments.length ? {attachments} : {}),...(files.length?{files}:{}) }]
    }
    case 'agentMessage':
    case 'plan':
      return item.text ? [{ id, kind: 'text', text: clip(String(item.text), 60000),...(typeof (item.model ?? turnModel)==='string' && (item.model ?? turnModel).length<=160?{model:item.model ?? turnModel}:{}), ...(item.phase === 'final_answer' ? {phase: 'final'} : item.phase === 'commentary' || item.type === 'plan' ? {phase: 'progress'} : {}) }] : []
    case 'reasoning': {
      const text = [...(item.summary ?? []), ...(item.content ?? [])].filter((s) => typeof s === 'string' && s).join('\n\n')
      return text ? [{ id, kind: 'thinking', text: clip(text, 20000) }] : []
    }
    case 'commandExecution':
      return [{ id, kind: 'tool', name: 'Bash', input: { command: item.command, description: 'Codex · commande' }, result: item.aggregatedOutput == null ? undefined : clip(String(item.aggregatedOutput), 12000), done: completed || item.status !== 'inProgress', isError: item.status === 'failed' || item.status === 'declined' || (item.exitCode != null && item.exitCode !== 0) }]
    case 'fileChange':
      return [{ id, kind: 'tool', name: 'CodexPatch', input: { changes: clipValue(item.changes ?? []) }, result: completed ? 'Modifications de fichiers' : undefined, done: completed, isError: item.status === 'failed' || item.status === 'declined' }]
    case 'mcpToolCall':
    case 'dynamicToolCall':
      return [{ id, kind: 'tool', name: item.server ? `mcp__${item.server}__${item.tool}` : item.tool, input: hideVaultPassword(clipValue(item.arguments ?? {})), done: completed, isError: !!item.error || item.success === false, result: item.error ? clip(JSON.stringify(item.error), 8000) : item.result ? clip(JSON.stringify(item.result.content ?? item.result), 12000) : undefined }]
    case 'webSearch':
      return [{ id, kind: 'tool', name: 'WebSearch', input: { query: item.query }, done: completed, result: completed ? 'Recherche terminée' : undefined }]
    case 'collabAgentToolCall':
      return [{ id, kind: 'tool', name: 'Agent', input: { description: item.prompt ?? item.tool, model: item.model }, done: completed }]
    case 'contextCompaction':
      return completed ? [{ id, kind: 'notice', tone: 'info', text: 'Contexte Codex compacté' }] : []
    default:
      return []
  }
}

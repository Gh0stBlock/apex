import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import type { PermissionRequest } from '../../../src/shared/types'
import { APPROVAL_TTL_MS, Approvals } from '../src/approvals'
import { projectApproval } from '../src/hub'
import { approvalSensitive } from '../src/sensitivity'

function setup() {
  const pending = new Map<string, PermissionRequest>()
  const clock = { t: 0 }
  const approvals = new Approvals({
    mono: () => clock.t,
    accountOf: () => 'acct-1',
    isSensitive: (_c, r) => r.toolName.startsWith('mcp__')
  })
  const ask = (requestId: string, toolName = 'Bash', input: Record<string, unknown> = { command: 'ls' }): PermissionRequest => {
    const request = { requestId, toolName, input }
    pending.set(requestId, request)
    approvals.observe({ type: 'session', sessionId: 'conv', event: { type: 'permission', request } })
    return request
  }
  const clear = (requestId: string) => {
    pending.delete(requestId)
    approvals.observe({ type: 'session', sessionId: 'conv', event: { type: 'permission-cleared', requestId } })
  }
  const current = (id: string) => pending.get(id)
  return { approvals, ask, clear, current, pending, clock }
}

describe('approvals', () => {
  it('never sends the phone a password an agent saves in the vault', () => {
    const { approvals, ask } = setup()
    const record = approvals.ensure('conv', ask('r', 'mcp__relais_browser__browser_vault_save', { site: 'example.com', vault_password: 'S3cret' }))
    expect(record.display.toString()).toContain('example.com')
    expect(record.display.toString() + JSON.stringify(projectApproval(record))).not.toContain('S3cret')
    expect(record.ref.input.vault_password).toBe('S3cret')
  })

  it('serves display bytes whose SHA-256 is the digest, and consumes once', () => {
    const { approvals, ask, current } = setup()
    ask('r1')
    const [rec] = approvals.pending('conv')
    expect(createHash('sha256').update(rec.display).digest('hex')).toBe(rec.digest)
    expect(JSON.parse(rec.display.toString())).toMatchObject({ toolName: 'Bash', input: { command: 'ls' }, sensitive: false })
    expect(approvals.consume('conv', rec.approvalId, rec.digest, current).ok).toBe(true)
    expect(approvals.consume('conv', rec.approvalId, rec.digest, current)).toEqual({ ok: false, code: 'not_found' })
  })

  it('refuses another digest, another conversation, a cleared request', () => {
    const { approvals, ask, clear, current } = setup()
    ask('r1')
    const [rec] = approvals.pending('conv')
    expect(approvals.consume('conv', rec.approvalId, 'f'.repeat(64), current)).toEqual({ ok: false, code: 'digest' })
    expect(approvals.consume('other', rec.approvalId, rec.digest, current)).toEqual({ ok: false, code: 'not_found' })
    clear('r1')
    expect(approvals.consume('conv', rec.approvalId, rec.digest, current)).toEqual({ ok: false, code: 'not_found' })
  })

  it('refuses a request id reused by another request object (Codex app-server restart)', () => {
    const { approvals, ask, current, pending } = setup()
    ask('7', 'Bash', { command: 'ls' })
    const [rec] = approvals.pending('conv')
    pending.set('7', { requestId: '7', toolName: 'Bash', input: { command: 'rm -rf ~' } }) // same key, new object, no event seen
    expect(approvals.consume('conv', rec.approvalId, rec.digest, current)).toEqual({ ok: false, code: 'replaced' })
  })

  it('a new permission event for the same request id revokes the previous approval id', () => {
    const { approvals, ask, current } = setup()
    ask('7', 'Bash', { command: 'ls' })
    const [old] = approvals.pending('conv')
    ask('7', 'Bash', { command: 'rm -rf ~' })
    expect(approvals.consume('conv', old.approvalId, old.digest, current).ok).toBe(false)
    const [fresh] = approvals.pending('conv')
    expect(JSON.parse(fresh.display.toString()).input.command).toBe('rm -rf ~')
  })

  it('expires after 10 minutes; the first page reissues a still-pending request under a new id', () => {
    const { approvals, ask, current, clock, clear } = setup()
    ask('r1')
    ask('r2')
    const [old1, old2] = approvals.pending('conv')
    clock.t += APPROVAL_TTL_MS + 1
    expect(approvals.get('conv', old1.approvalId)).toBeNull()
    clear('r2')
    const fresh = approvals.snapshot('conv', current)
    expect(fresh.length).toBe(1)
    expect(fresh[0].approvalId).not.toBe(old1.approvalId)
    expect(fresh[0].requestId).toBe('r1')
    expect(approvals.consume('conv', old1.approvalId, old1.digest, current).ok).toBe(false)
    expect(approvals.consume('conv', old2.approvalId, old2.digest, current).ok).toBe(false)
    expect(approvals.consume('conv', fresh[0].approvalId, fresh[0].digest, current).ok).toBe(true)
  })

  it('a record that expires between get and consume can still be reissued by the next page', () => {
    const { approvals, ask, current, clock } = setup()
    ask('r1')
    const [rec] = approvals.pending('conv')
    expect(approvals.get('conv', rec.approvalId)).not.toBeNull()
    clock.t += APPROVAL_TTL_MS + 1
    expect(approvals.consume('conv', rec.approvalId, rec.digest, current)).toEqual({ ok: false, code: 'stale' })
    const [again] = approvals.snapshot('conv', current)
    expect(again.requestId).toBe('r1')
    expect(again.approvalId).not.toBe(rec.approvalId)
  })

  it('marks sensitivity from the core, never from the client', () => {
    const { approvals, ask } = setup()
    ask('m1', 'mcp__claude_ai_Gmail__send_message', { to: 'x' })
    expect(approvals.pending('conv')[0].sensitive).toBe(true)
  })

  it('requires Face ID for every tool outside the read-only/question allowlist', () => {
    const req = (toolName: string, provider?: PermissionRequest['provider']): PermissionRequest => ({ requestId: 'r', toolName, input: {}, ...(provider ? { provider } : {}) })
    for (const tool of ['AskUserQuestion', 'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'WebFetch', 'TodoWrite']) {
      expect(approvalSensitive(req(tool))).toBe(false)
    }
    for (const tool of ['Bash', 'BashOutput', 'KillShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'ExitPlanMode', 'Monitor', 'PowerShell', 'Workflow', 'CronCreate', 'RemoteTrigger', 'UnknownFutureTool', '']) {
      expect(approvalSensitive(req(tool))).toBe(true)
    }
    // Connector tools, Antigravity and Codex rules stay unchanged
    expect(approvalSensitive(req('mcp__claude_ai_Gmail__read_email'))).toBe(true)
    expect(approvalSensitive(req('Read', 'antigravity'))).toBe(true)
    expect(approvalSensitive(req('AskUserQuestion', 'antigravity'))).toBe(true)
    expect(approvalSensitive(req('CodexPatch', 'codex'))).toBe(true)
    expect(approvalSensitive(req('Bash', 'codex'))).toBe(true)
    expect(approvalSensitive(req('AskUserQuestion', 'codex'))).toBe(false)
  })
})

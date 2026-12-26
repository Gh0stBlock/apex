// One running `claude -p --input-format stream-json --output-format stream-json` process: the same
// interface the official Agent SDK drives. Relais writes user messages and control requests on stdin
// and reads one JSON message per line on stdout.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type {Writable} from 'node:stream'
import type { Effort, PermissionMode } from '../shared/types'
import {LineBuffer} from './lineBuffer'
import {PendingCalls} from './engineRuntime'

export interface SpawnSpec {
  bin: string
  cwd: string
  env: NodeJS.ProcessEnv
  /** One-shot credential socket, consumed and closed by the CLI before tools. Never part of env/argv. */
  apiKey?:string
  sessionId: string
  /** Continue an existing transcript (`--resume`) instead of starting one (`--session-id`). */
  resume: boolean
  /** With resume: copy the conversation into `sessionId` and leave the original untouched. */
  forkFrom?: string
  model?: string
  effort?: Effort
  mode: PermissionMode
  /** Probe runs: nothing written to disk. */
  noPersist?: boolean
  /** Extra settings for this process only (flag layer, above ~/.claude/settings.json, which stays untouched). */
  settings?: Record<string, unknown>
  browserMcp?: Record<string, unknown> | string
  browserConversationId?: string
  commonInstructions?: string
}

/** Shared by Claude and Codex: the integrated browser is a full browser, use it before external automation. */
export const BROWSER_GUIDANCE = 'The integrated browser supports everything a person does in a desktop browser: trusted clicks on refs or on screenshot coordinates (right/double click, modifiers), hover, drag, any key or shortcut, typing, form values, file uploads, JavaScript, waits, viewport size, network and console logs, and screenshots even in the background. If a control is missing from browser_read, take a screenshot and click its coordinates. Refs eN belong to the current page; fN are controls inside another site\'s frame (payment or sign-in fields). If a page opens a file picker, answer it with browser_upload. If a site shows a phone layout, call browser_viewport with preset desktop. For website sign-ins, check browser_vault_list first and call browser_vault_fill with the matching entry_id (and submit:true) to sign in directly without exposing passwords or 2FA secrets in chat; if the site is not saved yet and the user already gave you this login in the conversation, or you create the account for them, save it directly yourself with browser_vault_save without any pop-up (generate:true creates a password you never see; optional notes and totp_secret are saved and redacted too); if the vault holds the same account under another address, or a password shared with this site (browser_vault_list with all:true), call browser_vault_request with its entry_id: the user only clicks once; otherwise call browser_vault_request right away with the site, a short name and the username if you know it: Apex opens a pop-up where the user only types the username and password, then you sign in with browser_vault_fill. Never ask for a password in chat, and never ask the user to type or paste again a login they already gave you or to add it in Settings. Prefer these tools over Playwright, Puppeteer, AppleScript or the user\'s own browser, which can open windows on the user\'s screen.'

/** The CLI flag takes `manual` where settings and the protocol say `default`. */
export function cliPermissionFlag(mode: PermissionMode): string {
  return mode === 'default' ? 'manual' : mode
}

export function buildArgs(s: SpawnSpec): string[] {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--append-system-prompt',
    `This session runs in Apex. Use only tools actually exposed in this session; skills mentioning Claude Desktop tools do not grant access. ${s.browserMcp ? `Integrated browser tools are available on the relais_browser MCP server. Always pass conversation_id=${JSON.stringify(s.browserConversationId ?? s.sessionId)}. For previews, start the project's dev server with Bash, then navigate the integrated browser to its localhost URL. ${BROWSER_GUIDANCE}` : 'No integrated browser tools are configured for this process.'}${s.commonInstructions ?? ''}`,
    '--include-partial-messages',
    '--permission-prompt-tool',
    'stdio',
    '--allow-dangerously-skip-permissions',
    '--permission-mode',
    cliPermissionFlag(s.mode)
  ]
  if (s.settings && Object.keys(s.settings).length) args.push('--settings', JSON.stringify(s.settings))
  if (s.browserMcp) args.push('--mcp-config', typeof s.browserMcp === 'string' ? s.browserMcp : JSON.stringify(s.browserMcp))
  if (s.model && s.model !== 'default') args.push('--model', s.model)
  if (s.effort) args.push('--effort', s.effort)
  if (s.noPersist) args.push('--no-session-persistence')
  else if (s.forkFrom) args.push('--resume', s.forkFrom, '--fork-session', '--session-id', s.sessionId)
  else if (s.resume) args.push('--resume', s.sessionId)
  else args.push('--session-id', s.sessionId)
  return args
}

export class ClaudeProcess extends EventEmitter {
  private redact(text:string):string {
    const origin=this.spec.env.ANTHROPIC_BASE_URL
    const key=this.spec.apiKey ?? (origin==='https://api.abliteration.ai'?this.spec.env.ANTHROPIC_AUTH_TOKEN:origin==='https://api.experientiallabs.ai'?this.spec.env.ANTHROPIC_API_KEY:undefined)
    return key?text.split(key).join('[API key redacted]'):text
  }
  private child: ChildProcessWithoutNullStreams | null = null
  private buf = new LineBuffer()
  private stderrTail = ''
  private pending = new PendingCalls<string, Record<string, unknown>>()
  private exited = false
  private stopRequested = false
  readonly startedAt = Date.now()

  constructor(readonly spec: SpawnSpec) {
    super()
  }

  get pid(): number | undefined {
    return this.child?.pid
  }

  /** The process exists (it may be shutting down). */
  get alive(): boolean {
    return !!this.child && !this.exited
  }

  /** The process can take new messages: alive and not asked to stop. */
  get usable(): boolean {
    return this.alive && !this.stopRequested
  }

  /** Relais asked it to stop (so its exit is not a crash). */
  get stopping(): boolean {
    return this.stopRequested
  }

  start(): void {
    const env={...this.spec.env}
    const key=this.spec.apiKey ?? (env.ANTHROPIC_BASE_URL==='https://api.abliteration.ai'?env.ANTHROPIC_AUTH_TOKEN:undefined)
    if(key) {
      for(const name of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','CLAUDE_CODE_REMOTE','NODE_CHANNEL_FD'])delete env[name]
      env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR='3'
    }
    const child = spawn(this.spec.bin, buildArgs(this.spec), {
      cwd: this.spec.cwd,
      env,
      stdio: key?['pipe','pipe','pipe','pipe']:['pipe', 'pipe', 'pipe']
    }) as ChildProcessWithoutNullStreams
    this.child = child
    if(key){const pipe=child.stdio[3] as Writable|undefined;pipe?.on('error',()=>{});pipe?.end(key+'\n')}
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => this.onStdout(d))
    child.stderr.on('data', (d: string) => {
      this.stderrTail = this.redact(this.stderrTail + d).slice(-4000)
    })
    child.stdin.on('error', () => {
      /* EPIPE after the process died: reported through 'exit' */
    })
    child.on('error', (err) => this.finish(null, null, err.message))
    // 'close' comes after stdout and stderr are fully read, so the CLI's last words are not lost.
    child.on('close', (code, signal) => this.finish(code, signal, null))
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, spawnError: string | null): void {
    if (this.exited) return
    this.exited = true
    const finalLine=this.buf.finish()
    if (finalLine.trim()) this.onLine(finalLine)
    this.pending.rejectAll(() => new Error('Le processus claude s’est arrêté'))
    this.emit('exit', { code, signal, stderr: spawnError ?? this.stderrTail })
  }

  private onStdout(chunk: string): void {
    this.buf.push(chunk,line=>{if(line.trim())this.onLine(line)})
  }

  private onLine(line: string): void {
    line=this.redact(line)
    let msg: Record<string, any>
    try {
      msg = JSON.parse(line)
    } catch {
      this.stderrTail = (this.stderrTail + '\n' + line).slice(-4000)
      return
    }
    if (msg.type === 'control_response' && msg.response?.request_id) {
      const { request_id: id, subtype, error, response } = msg.response
      this.pending.settle(id, subtype === 'error' ? new Error(String(error ?? 'erreur')) : undefined, (response ?? {}) as Record<string, unknown>)
      return
    }
    this.emit('message', msg)
  }

  write(obj: unknown): boolean {
    if (!this.child || this.exited || this.stopRequested || !this.child.stdin.writable) return false
    this.child.stdin.write(JSON.stringify(obj) + '\n')
    return true
  }

  request(subtype: string, extra: Record<string, unknown> = {}, timeoutMs = 30000): Promise<Record<string, unknown>> {
    const requestId = `relais-${randomUUID()}`
    const reply = this.pending.open(requestId, timeoutMs, () => new Error(`Pas de réponse de claude à « ${subtype} »`))
    if (!this.write({ type: 'control_request', request_id: requestId, request: { subtype, ...extra } })) {
      this.pending.settle(requestId, new Error('Le processus claude n’est pas lancé'))
    }
    return reply
  }

  respond(requestId: string, response: Record<string, unknown>): void {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
  }

  respondError(requestId: string, error: string): void {
    this.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error } })
  }

  /**
   * `skipSuggestion`: the CLI makes no request for a suggested reply when the turn of this message ends.
   * `now`: read at once. Tool calls that can go on without the turn move to the background; anything else is cut.
   */
  sendUser(content: string | unknown[], uuid: string, skipSuggestion = false, now = false): boolean {
    return this.write({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, session_id: '',
      ...(skipSuggestion ? { skip_prompt_suggestion: true } : {}), ...(now ? { priority: 'now', origin: { kind: 'human' } } : {}) })
  }

  /** Graceful stop: close stdin so the CLI ends after its turn, then signal if it lingers. */
  stop(graceMs = 4000): Promise<void> {
    this.stopRequested = true
    return new Promise((resolve) => {
      if (!this.child || this.exited) return resolve()
      const child = this.child
      const done = (): void => resolve()
      this.once('exit', done)
      try {
        child.stdin.end()
      } catch {
        /* already closed */
      }
      setTimeout(() => {
        if (!this.exited) child.kill('SIGTERM')
      }, graceMs)
      setTimeout(() => {
        if (!this.exited) child.kill('SIGKILL')
      }, graceMs + 3000)
    })
  }

  kill(): void {
    this.stopRequested = true
    if (this.child && !this.exited) this.child.kill('SIGTERM')
  }

  get stderr(): string {
    return this.redact(this.stderrTail)
  }
}

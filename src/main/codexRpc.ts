// OpenAI's app-server protocol over stdio. Codex owns OAuth, token storage and refresh.
// Only account metadata and the official login URL leave this module, never auth tokens.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { version } from '../../package.json'
import {LineBuffer} from './lineBuffer'
import {PendingCalls} from './engineRuntime'

/** Codex explicitly answered with a protocol error: the request was not accepted. */
export class CodexRejected extends Error {}
/** The request could not be written to the engine: it was never delivered. */
export class CodexNotSent extends Error {}

export interface CodexRpc {
  readonly alive: boolean
  readonly pid?: number
  /** Requests still waiting for their answer. */
  readonly waiting?: number
  start(): Promise<void>
  call(method: string, params?: unknown, timeoutMs?: number): Promise<any>
  respond(id: number | string, result: unknown): void
  reject(id: number | string, message: string): void
  stop(): Promise<void>
  on(event: string, listener: (...args: any[]) => void): this
}

export class CodexServer extends EventEmitter implements CodexRpc {
  private child: ChildProcessWithoutNullStreams | null = null
  private ready: Promise<void> | null = null
  private closed = false
  private stopping = false
  private sequence = 0
  private buffer = new LineBuffer()
  private pending = new PendingCalls<number, any>()

  constructor(private bin: string, private env: NodeJS.ProcessEnv, private extraArgs: string[] = []) { super() }

  get alive(): boolean { return !!this.child && !this.closed && !this.stopping }
  get pid(): number | undefined { return this.closed ? undefined : this.child?.pid }

  get waiting(): number { return this.pending.size }

  start(): Promise<void> {
    if (!this.ready) this.ready = this.launch()
    return this.ready
  }

  private async launch(): Promise<void> {
    this.child = spawn(this.bin, ['app-server', '-c', 'forced_login_method="chatgpt"', '-c', 'model_provider="openai"', ...this.extraArgs], {
      env: this.env, stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stderr.resume() // do not log potentially private provider diagnostics
    this.child.stdout.on('data', (chunk: string) => this.consume(chunk))
    this.child.stdin.on('error', () => undefined)
    this.child.once('error', () => this.finish())
    this.child.once('close', () => this.finish())
    try {
      await this.call('initialize', { clientInfo: { name: 'relais', title: 'Apex', version }, capabilities: null })
      this.write({ jsonrpc: '2.0', method: 'initialized', params: {} })
    } catch (e) {
      await this.stop()
      throw e
    }
  }

  private write(message: unknown): boolean {
    if (!this.alive || !this.child?.stdin.writable) return false
    this.child.stdin.write(JSON.stringify(message) + '\n')
    return true
  }

  private consume(chunk: string): void {
    this.buffer.push(chunk,line=>this.onLine(line))
  }

  private onLine(line:string):void {
    if(!line.trim())return
    let msg:any
    try { msg=JSON.parse(line) } catch { return }
    if(msg.method) {
      this.emit(msg.id!==undefined?'request':'notification',msg)
    } else if(typeof msg.id==='number') {
      this.pending.settle(msg.id,msg.error?new CodexRejected(String(msg.error.message ?? 'Erreur Codex')):undefined,msg.result)
    }
  }

  call(method: string, params: unknown = {}, timeoutMs = 45000): Promise<any> {
    const id = ++this.sequence
    const reply = this.pending.open(id, timeoutMs, () => new Error(`Codex ne répond pas à « ${method} »`))
    if (!this.write({ jsonrpc: '2.0', id, method, params })) this.pending.settle(id, new CodexNotSent('Le moteur Codex est arrêté'))
    return reply
  }

  respond(id: number | string, result: unknown): void { this.write({ jsonrpc: '2.0', id, result }) }
  reject(id: number | string, message: string): void { this.write({ jsonrpc: '2.0', id, error: { code: -32601, message } }) }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    this.buffer.finish() // The protocol only accepts newline-terminated messages.
    this.pending.rejectAll(() => new Error('Le moteur Codex s’est arrêté'))
    this.emit('exit')
  }

  async stop(): Promise<void> {
    if (!this.child || this.closed) return
    this.stopping = true
    const child = this.child
    await new Promise<void>((resolve) => {
      const term = setTimeout(() => child.kill('SIGTERM'), 1000)
      const kill = setTimeout(() => child.kill('SIGKILL'), 4000)
      this.once('exit', () => { clearTimeout(term); clearTimeout(kill); resolve() })
      child.stdin.end()
    })
  }
}

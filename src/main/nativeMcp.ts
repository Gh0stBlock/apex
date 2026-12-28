// One official CLI MCP connection. Authentication stays inside the provider binary.
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process'
import {childEnv, claudeBin, claudeHome} from './env'
import {LineBuffer} from './lineBuffer'
import {PendingCalls} from './engineRuntime'

const MAX_LINE_BYTES = 8 * 1024 * 1024

export class NativeMcpError extends Error {
  constructor(message: string, readonly dispatched = false) { super(message) }
}

export class NativeMcp {
  private child: ChildProcessWithoutNullStreams | null = null
  private sequence = 0
  private lines = new LineBuffer()
  private bufferedBytes = 0
  private pending = new PendingCalls<number, any>()
  private methods = new Map<number, string>()

  async start(bin: string, cwd: string, env: NodeJS.ProcessEnv,options:{disableHooks?:boolean}={}): Promise<void> {
    const child = spawn(bin, [...(options.disableHooks?['--settings','{"disableAllHooks":true}']:[]),'mcp', 'serve'], {cwd, env, stdio: ['pipe', 'pipe', 'pipe']})
    this.child = child
    this.bufferedBytes = 0
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      const lastNl = chunk.lastIndexOf('\n')
      if (lastNl < 0) {
        this.bufferedBytes += Buffer.byteLength(chunk)
        if (this.bufferedBytes > MAX_LINE_BYTES) {this.fail(); this.close(); return}
      } else {
        const firstNl = chunk.indexOf('\n')
        if (this.bufferedBytes + Buffer.byteLength(chunk.slice(0, firstNl)) > MAX_LINE_BYTES) {this.fail(); this.close(); return}
        this.bufferedBytes = Buffer.byteLength(chunk.slice(lastNl + 1))
        if (this.bufferedBytes > MAX_LINE_BYTES) {this.fail(); this.close(); return}
      }
      this.lines.push(chunk, (line) => {
        if (this.child !== child) return
        if (Buffer.byteLength(line) > MAX_LINE_BYTES) {this.fail(); this.close(); return}
        this.onLine(child, line)
      })
    })
    child.on('error', () => this.fail())
    child.on('close', () => this.fail())
    await this.request('initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'apex-routines',version:'0.5.4'}}, 20000)
    if (this.child === child && !child.killed && child.stdin.writable) {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n')
    }
  }

  private onLine(child: ChildProcessWithoutNullStreams, line: string): void {
    let message: any
    try {message = JSON.parse(line)} catch {return}
    if (message.method) {
      if (message.id !== undefined && !child.killed && child.stdin.writable) {
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Client request not supported'}})+'\n')
      }
      return
    }
    const method = this.methods.get(message.id)
    if (method === undefined) return
    this.methods.delete(message.id)
    if (message.error) {
      this.pending.settle(message.id, new NativeMcpError('Le CLI a refusé la requête de routine.', method === 'tools/call' && ![-32601,-32602].includes(message.error.code)))
    } else {
      this.pending.settle(message.id, undefined, message.result)
    }
  }

  request(method: string, params: Record<string, unknown>, timeout = 60000): Promise<any> {
    const child = this.child
    if (!child || child.killed || !child.stdin.writable) return Promise.reject(new NativeMcpError('Service de routines indisponible.'))
    const id = ++this.sequence
    this.methods.set(id, method)
    const reply = this.pending.open(id, timeout, () => {
      this.methods.delete(id)
      return new NativeMcpError('Le service de routines ne répond pas.', method === 'tools/call')
    })
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    return reply
  }

  private fail(): void {
    for (const [id, method] of [...this.methods]) {
      this.methods.delete(id)
      this.pending.settle(id, new NativeMcpError('La connexion au service de routines a été interrompue.', method === 'tools/call'))
    }
    this.pending.rejectAll(() => new NativeMcpError('La connexion au service de routines a été interrompue.'))
  }

  close(): void {
    const child = this.child
    this.child = null
    this.lines.finish()
    this.bufferedBytes = 0
    this.fail()
    if (!child) return
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGTERM'), 1000)
    const force = setTimeout(() => {if (child.exitCode === null) child.kill('SIGKILL')}, 5000)
    timer.unref()
    force.unref()
    child.once('close', () => {clearTimeout(timer); clearTimeout(force)})
  }
}

/** Runs one scoped `RemoteTrigger` CLI MCP session with isolated Claude env and guaranteed cleanup. */
export async function withRemoteTrigger<T>(
  configDir: string | null,
  fn: (client: NativeMcp) => Promise<T>,
  clients?: Set<NativeMcp>
): Promise<T> {
  const bin = await claudeBin()
  if (!bin) throw new Error('CLI Claude introuvable')
  const client = new NativeMcp()
  clients?.add(client)
  const env = await childEnv(configDir)
  for (const key of Object.keys(env)) if (/^(OPENAI_|CODEX_)/.test(key)) delete env[key]
  try {
    await client.start(bin, claudeHome(), env, {disableHooks:true})
    return await fn(client)
  } finally {
    clients?.delete(client)
    client.close()
  }
}

/** RemoteTrigger's MCP response wraps its JSON body as a string, not an object. */
export function remoteTriggerData(reply: any): {status: number; value: any} {
  if (reply?.isError) throw new NativeMcpError('Le service n’a pas confirmé cette action. Vérifie la liste et la connexion du compte.', true)
  const content = (reply?.content ?? []).filter((part: any) => part.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\n')
  let wrapper: any
  try {wrapper = JSON.parse(content)} catch {throw new NativeMcpError('Réponse de routine non confirmée.', true)}
  if (!wrapper || typeof wrapper.status !== 'number') throw new NativeMcpError('Réponse de routine non confirmée.', true)
  let value: any
  try {value = typeof wrapper.json === 'string' ? JSON.parse(wrapper.json) : wrapper.json} catch {throw new NativeMcpError('Réponse de routine non confirmée.', true)}
  return {status: wrapper.status, value}
}

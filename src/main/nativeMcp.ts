// One official CLI MCP connection. Authentication stays inside the provider binary.
import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process'

export class NativeMcpError extends Error {
  constructor(message: string, readonly dispatched = false) { super(message) }
}

export class NativeMcp {
  private child: ChildProcessWithoutNullStreams | null = null
  private sequence = 0
  private buffer = ''
  private pending = new Map<number, {resolve(value: any): void; reject(error: Error): void; timer: NodeJS.Timeout; method: string}>()

  async start(bin: string, cwd: string, env: NodeJS.ProcessEnv,options:{disableHooks?:boolean}={}): Promise<void> {
    const child = spawn(bin, [...(options.disableHooks?['--settings','{"disableAllHooks":true}']:[]),'mcp', 'serve'], {cwd, env, stdio: ['pipe', 'pipe', 'pipe']})
    this.child = child
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      if (this.buffer.length > 8 * 1024 * 1024) {this.fail(); this.close(); return}
      let newline: number
      while ((newline = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, newline); this.buffer = this.buffer.slice(newline + 1)
        let message: any
        try {message = JSON.parse(line)} catch {continue}
        if (message.method) {
          if (message.id !== undefined) child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32601,message:'Client request not supported'}})+'\n')
          continue
        }
        const call = this.pending.get(message.id)
        if (!call) continue
        this.pending.delete(message.id); clearTimeout(call.timer)
        if (message.error) call.reject(new NativeMcpError('Le CLI a refusé la requête de routine.', call.method === 'tools/call' && ![-32601,-32602].includes(message.error.code)))
        else call.resolve(message.result)
      }
    })
    child.on('error', () => this.fail())
    child.on('close', () => this.fail())
    await this.request('initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'apex-routines',version:'0.5.4'}}, 20000)
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n')
  }

  request(method: string, params: Record<string, unknown>, timeout = 60000): Promise<any> {
    const child = this.child
    if (!child || child.killed || !child.stdin.writable) return Promise.reject(new NativeMcpError('Service de routines indisponible.'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {this.pending.delete(id); reject(new NativeMcpError('Le service de routines ne répond pas.', method === 'tools/call'))}, timeout)
      this.pending.set(id, {resolve, reject, timer, method})
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n')
    })
  }

  private fail(): void {
    for (const call of this.pending.values()) {clearTimeout(call.timer); call.reject(new NativeMcpError('La connexion au service de routines a été interrompue.', call.method === 'tools/call'))}
    this.pending.clear()
  }

  close(): void {
    const child = this.child
    this.child = null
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

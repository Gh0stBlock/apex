// The network frontend (SECURITY.md section 3): raw TCP on the Mac's Tailscale address, admission
// decided by the core before TLS, TLS 1.3, strict HTTP limits, bodies read within their route's
// budget, NDJSON streams with backpressure. It moves bytes; it decides nothing on its own.

import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import type { WireRequest, WireResponse } from './core'
import type { CoreLink } from './link'

export interface FrontendConfig {
  ip: string
  port: number
  keyPem: string
  certPem: string
  /** Tests only: shorter deadlines. */
  timeouts?: { headersMs?: number; requestMs?: number; idleMs?: number; keepAliveMs?: number }
}

const KIB = 1024, MIB = 1024 * KIB, SMALL = 64 * KIB
const MAX_SOCKETS = 16, MAX_PER_NODE = 8, MAX_LARGE = 2, MAX_QUEUED = 64 * MIB
const STREAM_BUDGET = 4 * MIB, STREAM_MAX_MS = 30 * 60_000, HEARTBEAT_MS = 20_000
const PENDING_STREAM_LINES_MAX = 4_096

function compressAsync(body: Buffer, encoding: 'br' | 'gzip'): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null, out: Buffer) => (err ? reject(err) : resolve(out))
    if (encoding === 'br') brotliCompress(body, { params: { [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT, [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } }, cb)
    else gzip(body, { level: 3 }, cb)
  })
}

const ROUTE_LIMITS: Record<string, number> = { '/v1/call/start': 28 * MIB, '/v1/call/send': 28 * MIB, '/v1/stt': 25 * MIB, '/v1/pair': 4 * KIB, '/v1/diag': 200 * KIB }

/** Body limit for a route (section 3). */
export const bodyLimit = (method: string, target: string): number => (method !== 'POST' ? 0 : ROUTE_LIMITS[target.split('?')[0]] ?? SMALL)

interface Conn { scope: 'full' | 'pairing'; nodeId: string; address: string; raw: Socket }

export class Frontend {
  private tcp: TcpServer | null = null
  private https: HttpsServer | null = null
  private conns = new Map<string, Conn>()
  private large = 0
  private queued = 0
  private perNode = new Map<string, number>()
  private headerTimers = new WeakMap<object, NodeJS.Timeout>()
  private keepAliveWaiters = new WeakMap<object, { timer: NodeJS.Timeout; onData: () => void }>()
  private streams = new Map<string, ServerResponse>()
  private pendingStreamLines = new Map<string, { lines: (string | null)[]; overflowed: boolean; timer: NodeJS.Timeout }>()

  constructor(private cfg: FrontendConfig, private link: CoreLink) {
    link.onStream((streamId, line) => this.streamLine(streamId, line))
  }

  async start(): Promise<void> {
    const keepAliveMs = this.cfg.timeouts?.keepAliveMs ?? 65_000
    this.https = createHttpsServer({
      key: this.cfg.keyPem, cert: this.cfg.certPem, minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
      handshakeTimeout: 10_000, maxHeaderSize: 8 * KIB,
      requestTimeout: this.cfg.timeouts?.requestMs ?? 60_000, headersTimeout: this.cfg.timeouts?.headersMs ?? 10_000,
      keepAliveTimeout: keepAliveMs, connectionsCheckingInterval: 1_000
    }, (req, res) => void this.onRequest(req, res))
    this.https.on('tlsClientError', () => undefined)
    // This server never listens itself (sockets arrive after admission), so header and request deadlines
    // are enforced explicitly here and in readBody. 200 s covers whisper dictation on a busy Mac.
    this.https.setTimeout(this.cfg.timeouts?.idleMs ?? 200_000, (socket) => socket.destroy())
    this.https.on('secureConnection', (tls) => {
      this.armHeaderTimer(tls)
      tls.once('close', () => this.clearHeaderTimer(tls))
    })
    this.tcp = createTcpServer({ pauseOnConnect: true }, (socket) => void this.onConnection(socket))
    this.tcp.maxConnections = MAX_SOCKETS
    await new Promise<void>((resolve, reject) => {
      this.tcp!.once('error', reject)
      this.tcp!.listen(this.cfg.port, this.cfg.ip, () => { this.tcp!.off('error', reject); resolve() })
    })
  }

  get listening(): boolean { return this.tcp?.listening === true }

  saturated(): Promise<boolean> {
    const tcp = this.tcp
    return tcp ? new Promise((resolve) => tcp.getConnections((err, count) => resolve(!err && count >= MAX_SOCKETS))) : Promise.resolve(false)
  }

  /** Closes the listening socket and every connection (access off, Tailscale unhealthy, reset). */
  stop(): void {
    this.tcp?.close()
    this.tcp = null
    for (const p of this.pendingStreamLines.values()) clearTimeout(p.timer)
    this.pendingStreamLines.clear()
    for (const res of this.streams.values()) res.destroy()
    this.streams.clear()
    for (const c of this.conns.values()) c.raw.destroy()
    this.conns.clear()
    this.https?.close()
    this.https = null
  }

  /** Every request (first and keep-alive) must deliver headers within the deadline once bytes arrive. */
  private armHeaderTimer(socket: Socket): void {
    this.clearHeaderTimer(socket)
    if (!socket.destroyed) this.headerTimers.set(socket, setTimeout(() => socket.destroy(), this.cfg.timeouts?.headersMs ?? 10_000))
  }

  /** Allows `keepAliveMs` (65 s) idle silence between requests; arms `headersMs` (10 s) on the first byte. */
  private armKeepAliveWait(socket: Socket): void {
    this.clearHeaderTimer(socket)
    if (socket.destroyed) return
    const onData = () => { this.clearKeepAliveWait(socket); this.armHeaderTimer(socket) }
    const timer = setTimeout(() => {
      this.clearKeepAliveWait(socket)
      if (socket.destroyed) return
      // Graceful TLS close_notify + TCP FIN first so clients do not hit spurious RST (-1005),
      // with a short destroy fallback for half-open peers.
      socket.end()
      setTimeout(() => { if (!socket.destroyed) socket.destroy() }, 2_000).unref?.()
    }, this.cfg.timeouts?.keepAliveMs ?? 65_000)
    this.keepAliveWaiters.set(socket, { timer, onData })
    socket.once('data', onData)
  }

  private clearKeepAliveWait(socket: Socket): void {
    const waiter = this.keepAliveWaiters.get(socket)
    if (!waiter) return
    clearTimeout(waiter.timer)
    socket.off('data', waiter.onData)
    this.keepAliveWaiters.delete(socket)
  }

  private clearHeaderTimer(socket: Socket): void {
    this.clearKeepAliveWait(socket)
    const timer = this.headerTimers.get(socket)
    if (timer) clearTimeout(timer)
    this.headerTimers.delete(socket)
  }

  closeNode(nodeId: string): void {
    for (const c of [...this.conns.values()]) if (c.nodeId === nodeId) c.raw.destroy()
  }

  private key = (address: string | undefined, port: number | undefined): string => `${String(address).replace(/^::ffff:/, '')}:${port}`

  private async onConnection(socket: Socket): Promise<void> {
    socket.on('error', () => undefined)
    const address = String(socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const k = this.key(socket.remoteAddress, socket.remotePort)
    const admitted = await Promise.race([this.link.admit(address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 4_200))])
    const valid = !!admitted && (admitted.scope === 'full' || admitted.scope === 'pairing') && typeof admitted.nodeId === 'string' && admitted.nodeId.length > 0
    if (!valid || !this.https || socket.destroyed) { socket.destroy(); return }
    socket.setKeepAlive(true, 15_000)
    this.conns.set(k, { scope: admitted.scope, nodeId: admitted.nodeId, address, raw: socket })
    socket.once('close', () => this.conns.delete(k))
    this.https.emit('connection', socket)
    socket.resume()
  }

  private async send(res: ServerResponse, r: WireResponse, encoding: 'br' | 'gzip' | null): Promise<void> {
    if (res.headersSent || res.destroyed || res.writableEnded) return
    let body = Buffer.isBuffer(r.body) ? r.body : Buffer.from(JSON.stringify(r.body))
    const headers: Record<string, string | number> = { 'content-type': 'application/json', 'cache-control': 'no-store', ...(r.headers ?? {}) }
    if (encoding && body.length > 1024 && String(headers['content-type']).startsWith('application/json')) {
      try { body = await compressAsync(body, encoding); headers['content-encoding'] = encoding } catch { /* fall back uncompressed */ }
      if (res.headersSent || res.destroyed || res.writableEnded) return
    }
    headers['content-length'] = body.length
    res.writeHead(r.status, headers)
    res.end(body)
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const socket = req.socket as Socket
    this.clearHeaderTimer(socket)
    res.once('finish', () => this.armKeepAliveWait(socket))
    const conn = this.conns.get(this.key(req.socket.remoteAddress, req.socket.remotePort))
    if (!conn) return void req.socket.destroy()
    const acceptEnc = String(req.headers['accept-encoding'] ?? '')
    const encoding: 'br' | 'gzip' | null = /\bbr\b/.test(acceptEnc) ? 'br' : /\bgzip\b/.test(acceptEnc) ? 'gzip' : null
    const fail = (status: number, error: string) => void this.send(res, { status, body: { error } }, null)
    const method = String(req.method), target = String(req.url)
    if (req.headers['transfer-encoding']) return fail(411, 'length_required')
    const lengthText = req.headers['content-length']
    if (lengthText !== undefined && !/^\d{1,9}$/.test(lengthText)) return fail(400, 'bad_request')
    const length = lengthText === undefined ? 0 : Number(lengthText)
    if (length > bodyLimit(method, target)) return fail(413, 'too_large')
    const base: Omit<WireRequest, 'body'> = { method, target, rawHeaders: req.rawHeaders, address: conn.address, nodeId: conn.nodeId, scope: conn.scope }
    if (method === 'GET' && target.split('?')[0] === '/v1/events') return this.openStream(req, res, base, encoding)

    const inFlight = this.perNode.get(conn.nodeId) ?? 0
    if (inFlight >= MAX_PER_NODE) return fail(429, 'busy')
    this.perNode.set(conn.nodeId, inFlight + 1)
    const large = length > SMALL
    if (large) {
      if (this.large >= MAX_LARGE || this.queued + length > MAX_QUEUED) { this.releaseNode(conn.nodeId); return fail(503, 'busy') }
      this.large++
      this.queued += length
    }
    try {
      let admission: string | undefined
      if (large) {
        const pre = await this.link.preAdmit(base).catch(() => null)
        if (!pre) return fail(503, 'busy')
        if (!pre.ok) return void await this.send(res, pre.response, encoding)
        admission = pre.admission
      }
      let body: Buffer
      try { body = await readBody(req, length, this.cfg.timeouts?.requestMs ?? 60_000) }
      catch { return void req.socket.destroy() }
      const ac = new AbortController()
      const onClose = () => { if (!res.writableEnded) ac.abort() }
      res.once('close', onClose)
      try {
        if (res.destroyed || req.socket.destroyed) ac.abort()
        const response = await this.link.handle({ ...base, body, ...(admission ? { admission } : {}) }, ac.signal).catch(() => ({ status: 503, body: { error: 'busy' } }))
        if (!ac.signal.aborted) await this.send(res, response, encoding)
      } finally {
        res.off('close', onClose)
      }
    } finally {
      this.releaseNode(conn.nodeId)
      if (large) { this.large--; this.queued -= length }
    }
  }

  private releaseNode(nodeId: string): void {
    const n = (this.perNode.get(nodeId) ?? 1) - 1
    if (n > 0) this.perNode.set(nodeId, n)
    else this.perNode.delete(nodeId)
  }

  private async openStream(req: IncomingMessage, res: ServerResponse, base: Omit<WireRequest, 'body'>, encoding: 'br' | 'gzip' | null): Promise<void> {
    req.resume()
    res.on('error', () => undefined)
    let gone = false
    const markGone = () => { gone = true }
    res.once('close', markGone)
    const r = await this.link.openStream({ ...base, body: Buffer.alloc(0) }).catch(() => null)
    res.off('close', markGone)
    if (!r) return void await this.send(res, { status: 503, body: { error: 'busy' } }, null)
    if (!r.ok) return void await this.send(res, r.response, encoding)
    if (gone || res.destroyed) {
      this.dropPendingStream(r.streamId)
      this.link.closeStream(r.streamId)
      return
    }
    res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
    res.flushHeaders()
    this.streams.set(r.streamId, res)
    let heartbeat: NodeJS.Timeout | null = null
    let maxAge: NodeJS.Timeout | null = null
    const done = () => {
      if (heartbeat) clearInterval(heartbeat)
      if (maxAge) clearTimeout(maxAge)
      heartbeat = maxAge = null
      this.dropPendingStream(r.streamId)
      if (this.streams.delete(r.streamId)) this.link.closeStream(r.streamId)
    }
    heartbeat = setInterval(() => this.streamLine(r.streamId, JSON.stringify({ t: 'heartbeat' })), HEARTBEAT_MS)
    maxAge = setTimeout(() => { done(); res.end() }, STREAM_MAX_MS)
    res.on('close', done)
    res.on('finish', done)
    // Flush any early lines (hello/replay) that arrived over IPC before streams.set ran.
    // Note: never attach `req.on('close', done)` after `req.resume()`: on Node 22 an empty GET emits
    // `req` close as soon as the request finishes draining, not when the TCP socket disconnects.
    const { lines: pending, overflowed } = this.dropPendingStream(r.streamId)
    if (overflowed) {
      this.streamLine(r.streamId, JSON.stringify({ t: 'resync' }))
      done()
      res.end()
      return
    }
    for (const line of pending) this.streamLine(r.streamId, line)
  }

  private dropPendingStream(streamId: string): { lines: (string | null)[]; overflowed: boolean } {
    const entry = this.pendingStreamLines.get(streamId)
    if (!entry) return { lines: [], overflowed: false }
    clearTimeout(entry.timer)
    this.pendingStreamLines.delete(streamId)
    return { lines: entry.lines, overflowed: entry.overflowed }
  }

  /** Writes one line; drops consumers exceeding STREAM_BUDGET so memory stays bounded. */
  private streamLine(streamId: string, line: string | null): void {
    const res = this.streams.get(streamId)
    if (!res) {
      // Hold early lines briefly in case IPC delivered them ahead of openStream's promise tick.
      if (this.pendingStreamLines.size < 32) {
        let entry = this.pendingStreamLines.get(streamId)
        if (!entry) {
          const timer = setTimeout(() => this.pendingStreamLines.delete(streamId), 2_000)
          timer.unref?.()
          entry = { lines: [], overflowed: false, timer }
          this.pendingStreamLines.set(streamId, entry)
        }
        if (entry.lines.length < PENDING_STREAM_LINES_MAX) entry.lines.push(line)
        else entry.overflowed = true
      }
      return
    }
    if (line === null) { this.streams.delete(streamId); res.end(); return }
    if (res.destroyed || res.writableEnded || res.writableLength > STREAM_BUDGET) {
      this.streams.delete(streamId)
      this.link.closeStream(streamId)
      if (!res.destroyed) res.destroy()
      return
    }
    res.write(line + '\n')
  }
}

/** Reads exactly `length` bytes within `deadlineMs`, else rejects (the caller drops the socket). */
function readBody(req: IncomingMessage, length: number, deadlineMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('body too slow')); req.destroy() }, deadlineMs)
    const settle = <T>(fn: (v: T) => void) => (v: T) => { clearTimeout(timer); fn(v) }
    resolve = settle(resolve)
    reject = settle(reject)
    if (length === 0) {
      req.resume()
      req.once('end', () => resolve(Buffer.alloc(0)))
      req.once('error', reject)
      return
    }
    const buf = Buffer.allocUnsafe(length)
    let off = 0
    req.on('data', (chunk: Buffer) => {
      if (off + chunk.length > length) { reject(new Error('body longer than declared')); req.destroy(); return }
      chunk.copy(buf, off)
      off += chunk.length
    })
    req.once('end', () => (off === length ? resolve(buf) : reject(new Error('body shorter than declared'))))
    req.once('error', reject)
  })
}

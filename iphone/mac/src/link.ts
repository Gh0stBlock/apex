// The message link between the network frontend (utility process) and the core (main process).
// Requests and answers carry ids; stream lines flow from the core to the frontend. The same code
// runs over Electron's parent port and, in tests, over a Node MessageChannel.

import type { RemoteCore, WireRequest, WireResponse } from './core'

export interface Port {
  postMessage(message: unknown): void
  on(event: 'message', listener: (message: unknown) => void): void
}

/** What the frontend needs from the core. Implemented directly (tests, dev) or over a port. */
export interface CoreLink {
  admit(address: string): Promise<{ scope: 'full' | 'pairing'; nodeId: string } | null>
  preAdmit(req: Omit<WireRequest, 'body'>): Promise<{ ok: true; admission: string } | { ok: false; response: WireResponse }>
  handle(req: WireRequest, signal?: AbortSignal): Promise<WireResponse>
  openStream(req: WireRequest): Promise<{ ok: true; streamId: string } | { ok: false; response: WireResponse }>
  closeStream(streamId: string): void
  /** Lines for a stream; `null` closes it. Returns false when the frontend is over budget. */
  onStream(cb: (streamId: string, line: string | null) => void): void
}

const toBuffer = (b: unknown): Buffer => Buffer.isBuffer(b) ? b : Buffer.from((b as Uint8Array).buffer, (b as Uint8Array).byteOffset, (b as Uint8Array).byteLength)
const reviveResponse = (r: WireResponse): WireResponse => r.body instanceof Uint8Array ? { ...r, body: toBuffer(r.body) } : r
const reviveResult = <T extends { ok: true }>(r: T | { ok: false; response: WireResponse }): T | { ok: false; response: WireResponse } =>
  r.ok ? r : { ok: false, response: reviveResponse(r.response) }

/** Opens a core stream while buffering early lines (hello, replay) until the caller flushes them. */
function openBufferedStream(
  core: RemoteCore,
  req: WireRequest,
  streamId: string,
  streams: Map<string, { close(): void }>,
  deliver: (line: string | null) => void
): { ok: true; flush(): void } | { ok: false; response: WireResponse } {
  let early: (string | null)[] | null = []
  const out = (line: string | null) => (early ? early.push(line) : deliver(line))
  const r = core.openStream(req, (line) => { out(line); return true }, () => { streams.delete(streamId); out(null) })
  if (!r.ok) return r
  streams.set(streamId, r.subscriber)
  return {
    ok: true,
    flush: () => {
      const queued = early ?? []
      early = null
      for (const line of queued) deliver(line)
    }
  }
}

/** Core side: serves a frontend over `port`. */
export function serveCore(core: RemoteCore, port: Port): { closeStreamsOf(): void } {
  let seq = 0
  const streams = new Map<string, { close(): void }>()
  const inflight = new Map<number, AbortController>()
  port.on('message', async (raw) => {
    const m = raw as { id?: number; kind: string; payload?: unknown }
    const reply = (result: unknown) => port.postMessage({ id: m.id, result })
    try {
      switch (m.kind) {
        case 'admit':
          // Any failure is a refusal (never an error object the frontend could mistake for a pass).
          reply(await core.admitConnection(String(m.payload)).catch(() => null))
          break
        case 'preAdmit':
          reply(core.preAdmit(m.payload as Omit<WireRequest, 'body'>))
          break
        case 'handle': {
          const req = m.payload as WireRequest
          const ac = new AbortController()
          if (m.id !== undefined) inflight.set(m.id, ac)
          try {
            const result = await core.handle({ ...req, body: toBuffer(req.body) }, ac.signal)
            if (!ac.signal.aborted) reply(result)
          } finally {
            if (m.id !== undefined) inflight.delete(m.id)
          }
          break
        }
        case 'cancel':
          if (m.id !== undefined) inflight.get(m.id)?.abort()
          break
        case 'openStream': {
          const req = m.payload as WireRequest
          const streamId = `s${++seq}`
          const opened = openBufferedStream(core, { ...req, body: toBuffer(req.body) }, streamId, streams, (line) => port.postMessage({ kind: 'stream', streamId, line }))
          reply(opened.ok ? { ok: true, streamId } : opened)
          if (opened.ok) opened.flush()
          break
        }
        case 'closeStream':
          streams.get(String(m.payload))?.close()
          streams.delete(String(m.payload))
          break
      }
    } catch {
      const errResp = { status: 500, body: { error: 'failed' } }
      reply(m.kind === 'admit' ? null : m.kind === 'openStream' || m.kind === 'preAdmit' ? { ok: false, response: errResp } : errResp)
    }
  })
  return {
    closeStreamsOf: () => {
      for (const ac of inflight.values()) ac.abort()
      inflight.clear()
      for (const s of streams.values()) s.close()
      streams.clear()
    }
  }
}

/** How long an admission keeps its in-flight slot (the server gives up at 2.5 s). */
export const ADMIT_SLOT_MS = 5_000

/** Frontend side: a CoreLink over `port`, with a bound on requests in flight. */
export function linkOverPort(port: Port, maxInFlight = 64): CoreLink {
  let seq = 0
  const waiting = new Map<number, (result: unknown) => void>()
  let streamCb: (streamId: string, line: string | null) => void = () => undefined
  port.on('message', (raw) => {
    const m = raw as { id?: number; kind?: string; streamId?: string; line?: string | null; result?: unknown }
    if (m.kind === 'stream') { streamCb(String(m.streamId), m.line ?? null); return }
    if (m.id !== undefined) { waiting.get(m.id)?.(m.result); waiting.delete(m.id) }
  })
  const ask = <T>(kind: string, payload: unknown, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    if (waiting.size >= maxInFlight) return Promise.reject(new Error('busy'))
    const id = ++seq
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      const onAbort = () => {
        if (!waiting.delete(id)) return
        cleanup()
        port.postMessage({ kind: 'cancel', id })
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      // Longer than the slowest answer (dictation, 170 s on the Mac). Admission is raced at 2.5 s by the
      // server: a slow main process must not leave 64 abandoned admissions blocking every slot for minutes.
      const timer = setTimeout(() => {
        if (!waiting.delete(id)) return
        cleanup()
        if (kind === 'handle') port.postMessage({ kind: 'cancel', id })
        reject(new Error('timeout'))
      }, kind === 'admit' ? ADMIT_SLOT_MS : 200_000)
      signal?.addEventListener('abort', onAbort, { once: true })
      waiting.set(id, (r) => { cleanup(); resolve(r as T) })
      port.postMessage({ id, kind, payload })
    })
  }
  return {
    admit: (address) => ask('admit', address),
    preAdmit: (req) => ask<{ ok: true; admission: string } | { ok: false; response: WireResponse }>('preAdmit', req).then(reviveResult),
    handle: (req, signal) => ask<WireResponse>('handle', req, signal).then(reviveResponse),
    openStream: (req) => ask<{ ok: true; streamId: string } | { ok: false; response: WireResponse }>('openStream', req).then(reviveResult),
    closeStream: (streamId) => port.postMessage({ kind: 'closeStream', payload: streamId }),
    onStream: (cb) => { streamCb = cb }
  }
}

/** In-process CoreLink (development server and tests). */
export function directLink(core: RemoteCore): CoreLink {
  let seq = 0
  let streamCb: (streamId: string, line: string | null) => void = () => undefined
  const streams = new Map<string, { close(): void }>()
  return {
    admit: (address) => core.admitConnection(address),
    preAdmit: async (req) => core.preAdmit(req),
    handle: (req, signal) => core.handle(req, signal),
    openStream: async (req) => {
      const streamId = `s${++seq}`
      const opened = openBufferedStream(core, req, streamId, streams, (line) => streamCb(streamId, line))
      if (!opened.ok) return opened
      setImmediate(opened.flush)
      return { ok: true, streamId }
    },
    closeStream: (streamId) => { streams.get(streamId)?.close(); streams.delete(streamId) },
    onStream: (cb) => { streamCb = cb }
  }
}

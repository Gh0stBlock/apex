// End to end over real TLS: frontend + message link + core + fake Apex, with a pinned client.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { request, type RequestOptions } from 'node:https'
import { connect } from 'node:tls'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MessageChannel } from 'node:worker_threads'
import { gunzipSync } from 'node:zlib'
import { FakeApex } from '../dev/fake-apex'
import { RemoteCore } from '../src/core'
import { loadIdentity } from '../src/identity'
import { ADMIT_SLOT_MS, linkOverPort, serveCore } from '../src/link'
import { b64url } from '../src/protocol'
import { Frontend } from '../src/server'
import { FakePhone, FakeTailscale, pairPayload, privateTempDir, sleep, TEST_HOST, waitFor } from './helpers'

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) c() })

const probeTls = (port: number) => new Promise<string>((resolve) => {
  const s = connect({ host: '127.0.0.1', port, rejectUnauthorized: false })
  s.on('secureConnect', () => { resolve('tls'); s.destroy() })
  s.on('error', () => resolve('refused'))
  s.on('close', () => resolve('refused'))
})

async function setup(opts: { stt?: (audio: Buffer, type: string, lang: 'fr' | 'en' | 'auto', signal?: AbortSignal) => Promise<string> } = {}) {
  const { base, dir, cleanup } = privateTempDir('apex-srv-')
  cleanups.push(cleanup)
  const home = join(base, 'home')
  mkdirSync(join(home, 'Claude/code'), { recursive: true })
  const id = loadIdentity(dir, TEST_HOST)
  const apex = new FakeApex(home, { delayMs: 5 })
  const conv = apex.seed(join(home, 'Claude/code'), 'Hello')
  const ts = new FakeTailscale({ stableId: 'node-mac', userId: 'u' }, [['127.0.0.1', { stableId: 'node-phone', userId: 'u', tags: [], addresses: ['127.0.0.1/32'] }]])
  const port = 47000 + Math.floor(Math.random() * 900)
  const clock = { wall: () => Date.now(), mono: () => performance.now() }
  const core = new RemoteCore({ apex, tailscale: ts, dir, pin: id.pin, host: TEST_HOST, port, clock, ...(opts.stt ? { stt: opts.stt } : {}) })
  apex.emit = (e) => core.observe(e)
  core.enable()
  const ch = new MessageChannel()
  serveCore(core, ch.port1)
  const frontend = new Frontend({ ip: '127.0.0.1', port, keyPem: id.keyPem, certPem: id.certPem }, linkOverPort(ch.port2))
  await frontend.start()
  cleanups.push(() => { frontend.stop(); ch.port1.close(); ch.port2.close() })
  const phone = new FakePhone(clock, id.pin)
  let epoch = ''

  const fetchRaw = (method: string, target: string, body?: Buffer, headers: Record<string, string> = {}, opts: Partial<RequestOptions> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: Buffer }>((resolve, reject) => {
      const r = request({
        host: '127.0.0.1', port, method, path: target, servername: TEST_HOST, rejectUnauthorized: false, minVersion: 'TLSv1.3', agent: false,
        headers: { host: `${TEST_HOST}:${port}`, 'accept-encoding': 'gzip', ...(body ? { 'content-length': String(body.length) } : {}), ...headers }, ...opts
      }, (res) => {
        const cert = (res.socket as unknown as { getPeerX509Certificate(): X509Certificate }).getPeerX509Certificate()
        if (createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64url') !== id.pin) {
          reject(new Error('pin mismatch')); res.destroy(); return
        }
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          let b = Buffer.concat(chunks)
          if (res.headers['content-encoding'] === 'gzip') b = gunzipSync(b)
          resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, unknown>, body: b })
        })
      })
      r.on('error', reject); r.end(body)
    })
  const signed = (method: string, target: string, obj?: unknown, o: Parameters<FakePhone['headers']>[4] = {}) => {
    const body = obj === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(obj))
    return fetchRaw(method, target, obj === undefined ? undefined : body, { ...phone.headerMap(method, target, body, epoch, o), 'content-type': 'application/json' })
  }
  return { core, apex, conv, phone, id, port, ts, fetchRaw, signed, dir, frontend, setEpoch: (e: string) => { epoch = e }, get epoch() { return epoch } }
}

describe('frontend over TLS', () => {
  it('serves hello, refuses TLS 1.2, refuses a non-admitted address before TLS', async () => {
    const t = await setup()
    t.core.pairing.start()
    const hello = await t.fetchRaw('GET', '/v1/hello')
    expect(hello.status).toBe(200)
    expect(JSON.parse(hello.body.toString())).toMatchObject({ v: 1 })
    await expect(t.fetchRaw('GET', '/v1/hello', undefined, {}, { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' })).rejects.toThrow()
    t.ts.healthy = false
    t.core.tailscaleChanged()
    expect(await probeTls(t.port)).toBe('refused')
  })

  it('reports whether its port still listens (the main process counts a closed port as a silent ping)', async () => {
    const t = await setup()
    expect(t.frontend.listening).toBe(true)
    t.frontend.stop()
    expect(t.frontend.listening).toBe(false)
  })

  it('pairs, authenticates, streams events, and refuses bodies over the route limit', async () => {
    const t = await setup()
    const view = t.core.pairing.start() as { qr: string }
    t.setEpoch(JSON.parse((await t.fetchRaw('GET', '/v1/hello')).body.toString()).epoch)
    const p = pairPayload(view.qr, t.phone, 'iPhone')
    expect((await t.fetchRaw('POST', '/v1/pair', p.body, p.headerMap)).status).toBe(200)
    t.core.pairing.decide(true)
    t.phone.deviceId = t.core.devices()[0].id

    const boot = await t.signed('GET', '/v1/bootstrap')
    expect(boot.status).toBe(200)
    expect(boot.headers['content-encoding']).toBe('gzip')
    expect(JSON.parse(boot.body.toString()).sessions[0].id).toBe(t.conv)

    const lines: Record<string, unknown>[] = []
    const headers = { host: `${TEST_HOST}:${t.port}`, ...t.phone.headerMap('GET', '/v1/events', Buffer.alloc(0), t.epoch) }
    const streamReq = request({ host: '127.0.0.1', port: t.port, path: '/v1/events', servername: TEST_HOST, rejectUnauthorized: false, headers }, (res) => {
      res.setEncoding('utf8')
      let buf = ''
      res.on('data', (d: string) => {
        buf += d
        for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) lines.push(JSON.parse(buf.slice(0, i)))
      })
    })
    streamReq.end()
    cleanups.push(() => streamReq.destroy())
    await sleep(150)
    const leaseId = JSON.parse((await t.signed('POST', '/v1/lease', { operationId: b64url(randomBytes(16)), issuedEpoch: t.epoch }, { sensitive: true })).body.toString()).leaseId
    expect((await t.signed('POST', '/v1/call/send', { operationId: b64url(randomBytes(16)), issuedEpoch: t.epoch, leaseId, conversationId: t.conv, text: 'Bonjour' })).status).toBe(200)
    await waitFor(() => lines.some((l) => l.t === 'status' && l.status === 'idle'))
    expect(lines[0]).toMatchObject({ t: 'hello' })
    expect(lines.some((l) => l.t === 'status' && l.status === 'running')).toBe(true)
    expect((await t.fetchRaw('POST', '/v1/call/refresh', Buffer.alloc(70 * 1024, 32), { 'content-type': 'application/json' })).status).toBe(413)
    t.core.revoke(t.phone.deviceId)
    expect((await t.signed('GET', '/v1/bootstrap').catch(() => ({ status: 0 }))).status).not.toBe(200)
  })

  it('keeps the TLS key private and its pin stable across reloads', async () => {
    const t = await setup()
    expect(statSync(join(t.dir, 'tls-key.pem')).mode & 0o777).toBe(0o600)
    expect(loadIdentity(t.dir, TEST_HOST).pin).toBe(t.id.pin)
    const cert = new X509Certificate(t.id.certPem)
    expect(cert.subjectAltName).toContain(`DNS:${TEST_HOST}`)
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe('prime256v1')
  })
})

describe('frontend limits (code round 1)', () => {
  it('cuts a client that never finishes its headers, and refuses a malformed admission', async () => {
    const t = await setup()
    t.core.pairing.start()
    const ch = new MessageChannel()
    serveCore(t.core, ch.port1)
    const port = t.port + 1000
    const f = new Frontend({ ip: '127.0.0.1', port, keyPem: t.id.keyPem, certPem: t.id.certPem, timeouts: { headersMs: 800, idleMs: 3000 } }, linkOverPort(ch.port2))
    await f.start()
    cleanups.push(() => { f.stop(); ch.port1.close(); ch.port2.close() })
    const started = Date.now()
    const closedAfter = await new Promise<number>((resolve) => {
      const s = connect({ host: '127.0.0.1', port, rejectUnauthorized: false, servername: TEST_HOST }, () => s.write('GET /v1/hello HTTP/1.1\r\nHost: x\r\n'))
      s.on('close', () => resolve(Date.now() - started)); s.on('error', () => undefined)
    })
    expect(closedAfter).toBeLessThan(2500)

    const keptAlive = await new Promise<{ answered: boolean; after: number }>((resolve) => {
      let answered = false, t0 = 0, drip: NodeJS.Timeout | undefined
      const s = connect({ host: '127.0.0.1', port, rejectUnauthorized: false, servername: TEST_HOST }, () => s.write('GET /v1/hello HTTP/1.1\r\nHost: x\r\n\r\n'))
      s.on('data', () => {
        if (answered) return
        answered = true; t0 = Date.now()
        s.write('GET /v1/hello HTTP/1.1\r\nHost: x\r\nX-Slow: ')
        drip = setInterval(() => { if (!s.destroyed) s.write('a') }, 200)
      })
      s.on('close', () => { if (drip) clearInterval(drip); resolve({ answered, after: Date.now() - t0 }) })
      s.on('error', () => undefined)
    })
    expect(keptAlive.answered).toBe(true)
    expect(keptAlive.after).toBeGreaterThan(600)
    expect(keptAlive.after).toBeLessThan(2500)

    const bad = new Frontend({ ip: '127.0.0.1', port: port + 1, keyPem: t.id.keyPem, certPem: t.id.certPem }, { ...linkOverPort(new MessageChannel().port2), admit: async () => ({ status: 500, body: {} }) as never })
    await bad.start()
    cleanups.push(() => bad.stop())
    expect(await probeTls(port + 1)).toBe('refused')
  }, 15_000)

  it('never recreates the Mac identity while iPhones are paired', async () => {
    const t = await setup()
    t.core.pairing.start()
    writeFileSync(join(t.dir, 'devices.json'), JSON.stringify({ version: 1, devices: [{ id: 'x' }] }), { mode: 0o600 })
    rmSync(join(t.dir, 'tls-key.pem'))
    expect(() => loadIdentity(t.dir, TEST_HOST)).toThrow(/Reset access/)
    writeFileSync(join(t.dir, 'tls-key.pem'), '', { mode: 0o600 })
    expect(() => loadIdentity(t.dir, TEST_HOST)).toThrow(/empty/)
  })
})

describe('link admission slots', () => {
  it('an admission nobody answers frees its in-flight slot quickly, so a slow main process cannot block the link for minutes', async () => {
    vi.useFakeTimers()
    try {
      const sent: unknown[] = []
      const link = linkOverPort({ postMessage: (m) => sent.push(m), on: () => undefined }, 2)
      const a = link.admit('100.64.0.2').catch((e: Error) => e.message)
      const b = link.admit('100.64.0.3').catch((e: Error) => e.message)
      await expect(link.admit('100.64.0.4')).rejects.toThrow('busy')
      await vi.advanceTimersByTimeAsync(ADMIT_SLOT_MS)
      expect(await a).toBe('timeout'); expect(await b).toBe('timeout')
      const c = link.admit('100.64.0.5').catch((e: Error) => e.message)
      expect(sent).toHaveLength(3)
      await vi.advanceTimersByTimeAsync(ADMIT_SLOT_MS)
      expect(await c).toBe('timeout')
    } finally { vi.useRealTimers() }
  })

  it('delivers early stream lines even if IPC delivers them before openStream resolves', async () => {
    const t = await setup()
    t.core.pairing.start()
    const port = t.port + 1100
    let onStreamCb: ((id: string, line: string | null) => void) | null = null
    const earlyLink = {
      admit: async () => ({ scope: 'full' as const, nodeId: 'node-phone' }),
      preAdmit: async () => ({ ok: false as const, response: { status: 404, body: { error: 'not_found' } } }),
      handle: async () => ({ status: 200, body: { ok: true } }),
      openStream: async () => {
        // Simulate IPC delivering the hello line synchronously before openStream's promise resumes.
        onStreamCb?.('s-early', JSON.stringify({ t: 'hello', seq: 7 }))
        return { ok: true as const, streamId: 's-early' }
      },
      closeStream: () => undefined,
      onStream: (cb: (id: string, line: string | null) => void) => { onStreamCb = cb }
    }
    const f = new Frontend({ ip: '127.0.0.1', port, keyPem: t.id.keyPem, certPem: t.id.certPem }, earlyLink)
    await f.start()
    cleanups.push(() => f.stop())
    const firstLine = await new Promise<string>((resolve, reject) => {
      const r = request({
        host: '127.0.0.1', port, path: '/v1/events', servername: TEST_HOST, rejectUnauthorized: false, minVersion: 'TLSv1.3',
        headers: { host: `${TEST_HOST}:${port}` }
      }, (res) => {
        res.setEncoding('utf8')
        let buf = ''
        res.on('data', (chunk: string) => {
          buf += chunk
          const nl = buf.indexOf('\n')
          if (nl >= 0) { resolve(buf.slice(0, nl)); r.destroy() }
        })
      })
      r.on('error', reject)
      r.end()
    })
    expect(JSON.parse(firstLine)).toEqual({ t: 'hello', seq: 7 })
  })

  it('delivers >256 early replay lines without dropping and emits resync on overflow', async () => {
    const t = await setup()
    t.core.pairing.start()
    const port = t.port + 1101
    let onStreamCb: ((id: string, line: string | null) => void) | null = null
    const closed: string[] = []
    const replayLink = {
      admit: async () => ({ scope: 'full' as const, nodeId: 'node-phone' }),
      preAdmit: async () => ({ ok: false as const, response: { status: 404, body: { error: 'not_found' } } }),
      handle: async () => ({ status: 200, body: { ok: true } }),
      openStream: async (req: { target: string }) => {
        const sid = req.target.includes('overflow') ? 's-over' : 's-big'
        const count = sid === 's-over' ? 4_120 : 350
        for (let i = 1; i <= count; i++) onStreamCb?.(sid, JSON.stringify({ t: 'status', seq: i }))
        return { ok: true as const, streamId: sid }
      },
      closeStream: (id: string) => { closed.push(id) },
      onStream: (cb: (id: string, line: string | null) => void) => { onStreamCb = cb }
    }
    const f = new Frontend({ ip: '127.0.0.1', port, keyPem: t.id.keyPem, certPem: t.id.certPem }, replayLink)
    await f.start()
    cleanups.push(() => f.stop())

    const lines = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const out: Record<string, unknown>[] = []
      const r = request({
        host: '127.0.0.1', port, path: '/v1/events', servername: TEST_HOST, rejectUnauthorized: false, minVersion: 'TLSv1.3',
        headers: { host: `${TEST_HOST}:${port}` }
      }, (res) => {
        res.setEncoding('utf8')
        let buf = ''
        res.on('data', (chunk: string) => {
          buf += chunk
          for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) out.push(JSON.parse(buf.slice(0, i)))
          if (out.length >= 350) { r.destroy(); resolve(out) }
        })
      })
      r.on('error', reject); r.end()
    })
    expect(lines).toHaveLength(350)
    expect(lines[349]).toEqual({ t: 'status', seq: 350 })

    const overflowLines = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
      const out: Record<string, unknown>[] = []
      const r = request({
        host: '127.0.0.1', port, path: '/v1/events?overflow=1', servername: TEST_HOST, rejectUnauthorized: false, minVersion: 'TLSv1.3',
        headers: { host: `${TEST_HOST}:${port}` }
      }, (res) => {
        res.setEncoding('utf8')
        let buf = ''
        res.on('data', (chunk: string) => {
          buf += chunk
          for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) out.push(JSON.parse(buf.slice(0, i)))
        })
        res.on('end', () => resolve(out))
      })
      r.on('error', reject); r.end()
    })
    expect(overflowLines).toEqual([{ t: 'resync' }])
    expect(closed).toContain('s-over')
  })

  it('aborts a running Mac dictation over IPC when the iPhone cancels or drops the request', async () => {
    let started = false
    let aborted = false
    let calls = 0
    const t = await setup({
      stt: (_audio, _type, _lang, signal) => new Promise((resolve, reject) => {
        calls++
        if (calls <= 2) {
          started = true
          if (signal?.aborted) { aborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return }
          signal?.addEventListener('abort', () => {
            aborted = true
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          }, { once: true })
        } else {
          resolve('fresh transcript')
        }
      })
    })
    const view = t.core.pairing.start() as { qr: string }
    t.setEpoch(JSON.parse((await t.fetchRaw('GET', '/v1/hello')).body.toString()).epoch)
    const p = pairPayload(view.qr, t.phone, 'iPhone')
    expect((await t.fetchRaw('POST', '/v1/pair', p.body, p.headerMap)).status).toBe(200)
    t.core.pairing.decide(true)
    t.phone.deviceId = t.core.devices()[0].id

    const audio = Buffer.from('fake-audio-payload')
    const sttHeaders = { host: `${TEST_HOST}:${t.port}`, 'content-type': 'audio/mp4', 'content-length': String(audio.length), ...t.phone.headerMap('POST', '/v1/stt?lang=fr', audio, t.epoch) }
    // Fire two concurrent STT requests, then cancel/drop the first two so both Mac engines abort and free both slots.
    for (let i = 0; i < 2; i++) {
      started = false; aborted = false
      const req = request({ host: '127.0.0.1', port: t.port, method: 'POST', path: '/v1/stt?lang=fr', servername: TEST_HOST, rejectUnauthorized: false, minVersion: 'TLSv1.3', agent: false, headers: { ...sttHeaders, ...t.phone.headerMap('POST', '/v1/stt?lang=fr', audio, t.epoch) } })
      req.on('error', () => undefined)
      req.end(audio)
      await waitFor(() => started, 2000)
      req.destroy()
      await waitFor(() => aborted, 2000)
      expect(aborted).toBe(true)
    }
    // Concurrency slots are freed: a new dictation immediately succeeds instead of hitting 429 busy.
    const next = await t.fetchRaw('POST', '/v1/stt?lang=fr', audio, { 'content-type': 'audio/mp4', ...t.phone.headerMap('POST', '/v1/stt?lang=fr', audio, t.epoch) })
    expect(next.status).toBe(200)
    expect(JSON.parse(next.body.toString())).toEqual({ text: 'fresh transcript' })
  })
})

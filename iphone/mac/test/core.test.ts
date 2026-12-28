import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FakeApex } from '../dev/fake-apex'
import { RemoteCore, RemoteObserver, type TailscaleView, type WireRequest } from '../src/core'
import { DeviceRegistry } from '../src/devices'
import { DRAFT_MS } from '../src/hub'
import { shortAuthString } from '../src/keys'
import { b64url, type Clock } from '../src/protocol'
import { applyDictionary, cleanTranscript, clearOldRecordings, dictationDictionary, dictationPrompt, runSttCommand, trustedExecutable } from '../src/stt'
import { FundingApprovals } from '../../../src/main/fundingApprovals'
import type { PermissionDecision, PermissionRequest } from '../../../src/shared/types'
import { FakePhone, FakeTailscale, p256, pairPayload, privateTempDir, sleep, TEST_HOST, TEST_PIN, TEST_PORT, waitFor } from './helpers'

class RealClock implements Clock {
  offset = 0
  wall(): number { return Date.now() + this.offset }
  mono(): number { return performance.now() + this.offset }
}

const cleanups: (() => void)[] = []
afterEach(() => { for (const c of cleanups.splice(0)) c() })

async function setup(opts: { pair?: boolean } = { pair: true }) {
  const { base, dir, cleanup } = privateTempDir('apex-core-')
  cleanups.push(cleanup)
  const home = join(base, 'home')
  mkdirSync(join(home, 'Claude/code/app'), { recursive: true })
  mkdirSync(join(home, 'Library/x'), { recursive: true })
  const apex = new FakeApex(home, { delayMs: 5 })
  const conv = apex.seed(join(home, 'Claude/code/app'), 'Corriger le bandeau')
  const clock = new RealClock(), ts = new FakeTailscale(), notes: string[] = [], closedNodes: string[] = []
  const core = new RemoteCore({ apex, tailscale: ts, dir, pin: TEST_PIN, host: TEST_HOST, port: TEST_PORT, clock, macNotify: (_t, b) => notes.push(b), closeNode: (n) => closedNodes.push(n) })
  apex.emit = (e) => core.observe(e)
  core.enable()
  const phone = new FakePhone(clock, TEST_PIN)
  let epoch = ''
  const host = ['Host', `${TEST_HOST}:${TEST_PORT}`]
  const raw = (method: string, target: string, body: Buffer, o: Parameters<FakePhone['headers']>[4] = {}) => [...host, ...phone.headers(method, target, body, epoch, o).slice(2)]
  const req = (method: string, target: string, body?: unknown, o: Parameters<FakePhone['headers']>[4] = {}, extra: Partial<WireRequest> = {}): WireRequest => {
    const buf = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
    return { method, target, body: buf, rawHeaders: raw(method, target, buf, o), address: '100.64.0.2', nodeId: 'node-phone', scope: 'full', ...extra }
  }
  const call = async (method: string, target: string, body?: unknown, o: Parameters<FakePhone['headers']>[4] = {}, extra: Partial<WireRequest> = {}) => {
    const r = await core.handle(req(method, target, body, o, extra))
    const isJson = !r.headers?.['content-type'] || r.headers['content-type'].startsWith('application/json')
    return { status: r.status, body: (Buffer.isBuffer(r.body) ? (isJson ? JSON.parse(r.body.toString()) : {}) : r.body) as Record<string, any>, headers: r.headers ?? {}, raw: r.body }
  }
  const op = () => b64url(randomBytes(16))
  const opCall = (name: string, fields: Record<string, unknown>, o: Parameters<FakePhone['headers']>[4] = {}) =>
    call('POST', `/v1/call/${name}`, { operationId: op(), issuedEpoch: epoch, ...fields }, o)
  const startCall = (leaseId: string, extra: Record<string, unknown> = {}, o: Parameters<FakePhone['headers']>[4] = { sensitive: true }) =>
    opCall('start', { leaseId, accountId: 'acct-j', cwd: '~/Claude/code/app', model: 'claude-opus-5-5', effort: 'xhigh', permissionMode: 'bypassPermissions', text: 'Go', ...extra }, o)
  const hello = async () => {
    const r = await core.handle({ method: 'GET', target: '/v1/hello', body: Buffer.alloc(0), rawHeaders: host, address: '100.64.0.2', nodeId: 'node-phone', scope: 'pairing' })
    epoch = String((r.body as Record<string, unknown>).epoch)
    return r
  }
  await hello()

  async function pair(): Promise<void> {
    const view = core.pairing.start() as { qr: string }
    const p = pairPayload(view.qr, phone)
    expect(p.q.get('k')).toBe(TEST_PIN)
    expect(p.q.get('d')).toBe(TEST_HOST)
    const admitted = await core.admitConnection('100.64.0.2')
    expect(admitted?.nodeId).toBe('node-phone')
    const r = await core.handle({ method: 'POST', target: '/v1/pair', body: p.body, address: '100.64.0.2', nodeId: 'node-phone', scope: 'pairing', rawHeaders: [...host, ...p.rawHeaders] })
    expect(r.status).toBe(200)
    const a = r.body as { H: string; nMac: string }
    const code = shortAuthString(p.psk, TEST_PIN, p.pid, a.H, a.nMac)
    expect(core.pairing.view()).toMatchObject({ phase: 'confirm', code })
    core.pairing.decide(true)
    const target = `/v1/pair/status?i=${p.pid}`
    const st = await core.handle({ method: 'GET', target, body: Buffer.alloc(0), address: '100.64.0.2', nodeId: 'node-phone', scope: 'pairing',
      rawHeaders: [...host, ...phone.headers('GET', target, Buffer.alloc(0), epoch, { prefix: 'APEX-PAIR-STATUS-1', keyId: p.pid }).slice(2)] })
    expect(st.body).toMatchObject({ state: 'allowed' })
    phone.deviceId = String((st.body as Record<string, unknown>).deviceId)
  }
  if (opts.pair !== false) await pair()

  const lease = async () => {
    const r = await call('POST', '/v1/lease', { operationId: op(), issuedEpoch: epoch }, { sensitive: true })
    expect(r.status).toBe(200)
    return String(r.body.leaseId)
  }
  const stream = (target = '/v1/events') => {
    const lines: Record<string, any>[] = []
    let closed = false
    const r = core.openStream(req('GET', target), (l) => { lines.push(JSON.parse(l)); return true }, () => { closed = true })
    return { r, lines, get closed() { return closed } }
  }
  return { core, apex, phone, conv, home, dir, clock, ts, notes, closedNodes, call, op, opCall, startCall, lease, stream, waitFor, req, hello, get epoch() { return epoch }, set epoch(v: string) { epoch = v }, pair }
}

describe('remote funding authorization', () => {
  it('requires a fresh sensitive signature and consumes only the shown request once', async () => {
    const t = await setup(), manager = new FundingApprovals(), leaseId = await t.lease()
    Object.assign(t.apex, { fundingList: (id: string) => manager.list(id), fundingDecide: (id: string, digest: string, allow: boolean, valid: () => boolean) => manager.decide(id, digest, allow, valid) })
    const pending = manager.open({ requestId: 'funding_123', conversationId: t.conv, context: 'Test', network: 'Arbitrum', chainId: 42161, asset: 'USDC', amount: '10', from: '0xsource', to: '0xtarget', purpose: 'test', maxFee: '0.01 ETH', transactionHash: '0xabc' }, () => true)
    const list = await t.call('GET', `/v1/funding/${t.conv}`)
    expect(list.status).toBe(200)
    expect(JSON.parse(list.body.approvals[0].display).preview.amount).toBe('10')
    const body = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, conversationId: t.conv, approvalId: pending.approval.approvalId, digest: pending.approval.digest, behavior: 'allow' }
    expect((await t.call('POST', '/v1/call/fundingDecision', body)).body.error).toBe('sensitive')
    expect((await t.call('POST', '/v1/call/fundingDecision', { ...body, digest: '0'.repeat(64) }, { sensitive: true })).body.error).toBe('approval_gone')
    expect((await t.call('POST', '/v1/call/fundingDecision', body, { sensitive: true })).status).toBe(200)
    const authorization = await pending.result
    expect(authorization.approved).toBe(true)
    expect(authorization.valid()).toBe(true)
    // The authorization dies with the lease it was granted under, not only with remote access.
    ;(t.core as unknown as { leases: { endDevice(id: string): void } }).leases.endDevice(t.phone.deviceId)
    expect(authorization.valid()).toBe(false)
    t.core.disable()
    expect(authorization.valid()).toBe(false)
    t.core.enable()
    expect((await t.call('POST', '/v1/call/fundingDecision', { ...body, operationId: t.op() }, { sensitive: true })).body.error).toBe('approval_gone')
  })
})

describe('admission', () => {
  it('admits only the user’s own untagged nodes on their own address, and unknown nodes only while pairing', async () => {
    const t = await setup({ pair: false })
    for (const ip of ['100.64.0.1', '100.64.0.3', '100.64.0.4', '100.64.0.5', '100.64.0.6']) expect(await t.core.admitConnection(ip)).toBeNull()
    t.core.pairing.start()
    t.core.tailscaleChanged()
    expect(await t.core.admitConnection('100.64.0.6')).toEqual({ scope: 'pairing', nodeId: 'node-laptop' })
    t.ts.healthy = false
    expect(await t.core.admitConnection('100.64.0.6')).toBeNull()
  })

  it('gives full access to a paired node, nothing when access is off', async () => {
    const t = await setup()
    expect(await t.core.admitConnection('100.64.0.2')).toEqual({ scope: 'full', nodeId: 'node-phone' })
    t.core.disable()
    expect(await t.core.admitConnection('100.64.0.2')).toBeNull()
  })

  it('refuses browser-ish and malformed requests before anything else', async () => {
    const t = await setup()
    expect((await t.call('GET', '/v1/bootstrap', undefined, {}, { rawHeaders: ['Host', 'evil.example:47390'] })).status).toBe(421)
    const r = t.req('GET', '/v1/bootstrap')
    r.rawHeaders.push('Origin', 'https://evil.example')
    expect((await t.core.handle(r)).status).toBe(403)
    expect((await t.core.handle(t.req('GET', '/v1/bootstrap', undefined, {}, { scope: 'pairing' }))).status).toBe(404)
  })
})

describe('reads and projections', () => {
  it('bootstrap carries projected data only', async () => {
    const t = await setup()
    const r = await t.call('GET', '/v1/bootstrap')
    expect(r.status).toBe(200)
    const text = JSON.stringify(r.body)
    for (const f of ['alex.test@example.com', 'alex@example.test', '/tmp/x', t.home, 'guardConnectors', 'configDir']) expect(text).not.toContain(f)
    expect(r.body.sessions[0]).toMatchObject({ id: t.conv, folder: '~/Claude/code/app', category: expect.any(String) })
    expect(r.body.accounts.map((a: { letter: string }) => a.letter)).toEqual(['A', 'W', 'G'])
    expect(r.body.wallet).toEqual({ address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' })
    expect(r.body.prefs.collapsedCategories).toEqual({})
  })

  it('pages, cursors and full items', async () => {
    const t = await setup()
    const first = await t.call('GET', `/v1/conv/${t.conv}?limit=4`)
    expect(first.status).toBe(200)
    expect(first.body.items.length).toBe(5)
    expect(first.body.items[0].kind).toBe('user')
    expect(first.body.cursor).toBeTruthy()
    const tool = first.body.items.find((i: { kind: string }) => i.kind === 'tool')
    expect(tool.h).toBeTruthy()
    const mid = await t.call('GET', `/v1/conv/${t.conv}?cursor=${first.body.cursor}&limit=2`)
    expect(mid.body.items.map((i: { kind: string }) => i.kind)).toEqual(['user', 'thinking', 'tool', 'tool', 'text'])
    const older = await t.call('GET', `/v1/conv/${t.conv}?cursor=${mid.body.cursor}&limit=100`)
    expect(older.body.items.length).toBe(5)
    expect(older.body.cursor).toBeNull()
    expect((await t.call('GET', `/v1/conv/${t.conv}/item/${tool.h}`)).body.item.id).toBe(tool.id)
    await sleep(600)
    expect((await t.call('GET', `/v1/conv/${t.conv}?cursor=nope`)).status).toBe(410)
    expect((await t.call('GET', `/v1/conv/..%2F..%2Fetc`)).status).toBe(404)
    expect((await t.call('GET', `/v1/conv/not-a-conversation`)).status).toBe(404)
  })

  it('projects, unread state and manual order reach the phone; reading marks read; start in a project', async () => {
    const t = await setup()
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.projects).toEqual([{ id: '11111111-2222-4333-8444-555555555555', name: 'Garden' }])
    expect(boot.body.prefs.conversationOrders).toEqual({})
    t.apex.setUnread(t.conv, true)
    expect((await t.call('GET', '/v1/bootstrap')).body.sessions.find((x: { id: string }) => x.id === t.conv).unread).toBe(true)
    await t.call('POST', '/v1/call/setActive', { conversationId: t.conv, foreground: true })
    expect(t.apex.calls).toContain(`read ${t.conv}`)
    const leaseId = await t.lease()
    const ok = await t.startCall(leaseId, { text: 'Dans Garden', projectId: '11111111-2222-4333-8444-555555555555' })
    expect(ok.status).toBe(200)
    expect(t.apex.summaries().find((x) => x.id === ok.body.conversationId)?.projectId).toBe('11111111-2222-4333-8444-555555555555')
    expect((await t.startCall(leaseId, { text: 'Dans Garden', projectId: '99999999-2222-4333-8444-555555555555' })).status).toBe(400)
  })

  it('serves a message image to its conversation only, never another one or an unknown hash', async () => {
    const t = await setup(), sha = FakeApex.IMAGE_SHA
    t.apex.addUserImages(t.conv, [sha])
    const page = await t.call('GET', `/v1/conv/${t.conv}?limit=100`)
    expect(page.body.items.find((i: { id: string }) => i.id === `${t.conv}-img`).attachments).toEqual([{ id: sha, width: 1, height: 1 }])
    expect(JSON.stringify(page.body)).not.toContain('apex-image://')
    const img = await t.call('GET', `/v1/conv/${t.conv}/image/${sha}`)
    expect(img.status).toBe(200)
    expect(img.headers?.['content-type']).toBe('image/png')
    expect(Buffer.isBuffer(img.raw) && img.raw.equals(FakeApex.IMAGE_PNG)).toBe(true)
    const other = t.apex.seed(join(t.home, 'Claude/code/app'), 'Autre')
    expect((await t.call('GET', `/v1/conv/${other}/image/${sha}`)).status).toBe(404)
    expect((await t.call('GET', `/v1/conv/${t.conv}/image/${'b'.repeat(64)}`)).status).toBe(404)
    expect((await t.call('GET', `/v1/conv/${t.conv}/image/../../etc`)).status).not.toBe(200)
    expect((await t.call('GET', `/v1/conv/${t.conv}/image/${sha}?x=1`)).status).toBe(400)
  })

  it('lists folders inside home only', async () => {
    const t = await setup()
    expect((await t.call('GET', '/v1/dirs?path=~')).body.dirs.map((d: { path: string }) => d.path)).toEqual(['~/Claude'])
    expect((await t.call('GET', '/v1/dirs?path=~/Claude')).body).toMatchObject({ dirs: [{ path: '~/Claude/code' }] })
    expect((await t.call('GET', '/v1/dirs?path=~/Library')).status).toBe(404)
    expect((await t.call('GET', '/v1/dirs?path=/etc')).status).toBe(404)
  })
})

describe('commands', () => {
  it('projects the Gemini catalog and starts Carbon from the signed iPhone composer', async () => {
    const t = await setup()
    const model = { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)', efforts: ['medium', 'xhigh'] as ('medium' | 'xhigh')[] }
    t.apex.account_list.push({ id: 'google', provider: 'antigravity', label: 'Google', letter: 'G', color: '#4a7fc1', kind: 'profile', configDir: null, loggedIn: true, models: [model], defaultModel: model.value, defaultEffort: 'xhigh' })
    t.apex.prefs_.antigravityDefaultMode = 'default'
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.accounts).toContainEqual(expect.objectContaining({ provider: 'antigravity', models: [model], defaultModel: model.value }))
    expect(boot.body.prefs.antigravityDefaultMode).toBe('default')
    const leaseId = await t.lease()
    const start = (patch: Record<string, unknown>) => t.startCall(leaseId, { accountId: 'google', model: model.value, effort: 'xhigh', permissionMode: 'default', text: 'Bonjour Gemini', ...patch }, {})
    expect((await start({ model: 'gemini-unknown' })).body).toEqual({ error: 'model' })
    expect((await start({ effort: 'max' })).body).toEqual({ error: 'effort' })
    expect((await start({ permissionMode: 'bypassPermissions' })).body).toEqual({ error: 'sensitive' })
    const started = await start({})
    expect(started.status).toBe(200)
    const conversationId = started.body.conversationId
    expect(t.apex.summaries().find((s) => s.id === conversationId)).toMatchObject({ provider: 'antigravity', model: model.value, effort: 'xhigh' })
    await t.waitFor(() => t.apex.summaries().find((s) => s.id === conversationId)?.status === 'idle')
    expect((await t.opCall('send', { leaseId, conversationId, text: 'Suite' })).status).toBe(200)
    await t.waitFor(() => t.apex.summaries().find((s) => s.id === conversationId)?.status === 'idle')
    const update = (patch: Record<string, unknown>) => t.opCall('update', { leaseId, conversationId: t.conv, accountId: 'google', model: model.value, ...patch })
    expect((await update({})).body).toEqual({ error: 'confirm_handover' })
    expect((await update({ confirmHandover: true })).status).toBe(200)
    expect(t.apex.summaries().find((s) => s.id === t.conv)).toMatchObject({ provider: 'antigravity', model: model.value, permissionMode: 'default' })
  })

  it('needs a lease opened with Face ID for prompts, and keeps it bound to its id', async () => {
    const t = await setup()
    const send = (leaseId: string) => t.opCall('send', { leaseId, conversationId: t.conv, text: 'Bonjour' })
    expect((await send(t.op())).body).toEqual({ error: 'lease' })
    expect((await t.call('POST', '/v1/lease', { operationId: t.op(), issuedEpoch: t.epoch })).body).toEqual({ error: 'sensitive' })
    const leaseId = await t.lease()
    expect((await send(leaseId)).status).toBe(200)
    await t.waitFor(() => t.apex.summaries()[0].status === 'idle' && t.apex.calls.includes(`send ${t.conv}`))
    await t.call('POST', '/v1/call/setActive', { conversationId: t.conv, foreground: false, leaseId })
    expect((await send(leaseId)).body).toEqual({ error: 'lease' })
  })

  it('runs an operation once, answers retries from the record, refuses a changed body', async () => {
    const t = await setup(), leaseId = await t.lease()
    const body = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, conversationId: t.conv, text: 'Une fois' }
    const [a, b] = await Promise.all([t.call('POST', '/v1/call/send', body), t.call('POST', '/v1/call/send', body)])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect((await t.call('POST', '/v1/call/send', body)).status).toBe(200)
    expect(t.apex.calls.filter((c) => c === `send ${t.conv}`).length).toBe(1)
    expect((await t.call('POST', '/v1/call/send', { ...body, text: 'Autre' })).body).toEqual({ error: 'conflict' })
    expect((await t.call('POST', '/v1/call/send', { ...body, operationId: t.op(), issuedEpoch: t.op() })).status).toBe(400)
  })

  it('organizes like the Mac sidebar without a lease: read state, folder, manual order, group', async () => {
    const t = await setup()
    expect((await t.call('GET', '/v1/bootstrap')).body.capabilities.organize).toBe(true)
    const other = t.apex.seed(join(t.apex.home, 'Claude/code/app'), 'Deuxième', 'acct-j', 1, 10)
    const third = t.apex.seed(join(t.apex.home, 'Claude/code/app'), 'Troisième', 'acct-j', 1, 20)
    const org = (change: Record<string, unknown>, id = t.conv) => t.opCall('organize', { conversationId: id, ...change })
    const summary = (id: string) => t.apex.summaries().find((s) => s.id === id)
    expect((await org({ action: 'unread' })).status).toBe(200); expect(summary(t.conv)?.unread).toBe(true)
    expect((await org({ action: 'read' })).status).toBe(200); expect(summary(t.conv)?.unread).toBe(false)
    expect((await org({ action: 'move', targetId: third, placement: 'after' })).status).toBe(200)
    const [[key, order]] = Object.entries(t.apex.prefs().conversationOrders ?? {})
    expect(order).toEqual([other, third, t.conv])
    expect((await t.call('GET', '/v1/bootstrap')).body.prefs.conversationOrders[key]).toEqual([other, third, t.conv])
    expect((await org({ action: 'folder', folder: 'operation' }, other)).status).toBe(200); expect(summary(other)?.categoryOverride).toBe('operation')
    expect((await org({ action: 'move', targetId: other, placement: 'before' })).body).toEqual({ error: 'organize_refused' })
    expect((await org({ action: 'group', organizerId: t.conv }, third)).status).toBe(200); expect(summary(third)?.coordinatorId).toBe(t.conv)
    expect((await org({ action: 'group', organizerId: null }, third)).status).toBe(200); expect(summary(third)?.coordinatorId).toBeUndefined()
    expect((await org({ action: 'fork' })).status).toBe(400)
    expect((await org({ action: 'read', leaseId: t.op() })).status).toBe(400)
    const wirePin = async () => (await t.call('GET', '/v1/bootstrap')).body.sessions.find((s: { id: string }) => s.id === third)?.pinnedInFolder
    expect((await org({ action: 'pinInFolder' }, third)).status).toBe(200); expect(summary(third)).toMatchObject({ pinned: false, pinnedInFolder: true }); expect(await wirePin()).toBe(true)
    expect((await org({ action: 'unpinInFolder' }, third)).status).toBe(200); expect(summary(third)?.pinnedInFolder).toBe(false); expect(await wirePin()).toBeUndefined()
    expect((await org({ action: 'pinInFolder' }, third)).status).toBe(200)
    expect((await org({ action: 'pin' }, third)).status).toBe(200); expect(summary(third)).toMatchObject({ pinned: true, pinnedInFolder: false })
    expect((await org({ action: 'unpin' }, third)).status).toBe(200); expect(summary(third)?.pinned).toBe(false)
    expect((await org({ action: 'archive' }, third)).status).toBe(200); expect(summary(third)?.archived).toBe(true)
    expect((await org({ action: 'unarchive' }, third)).status).toBe(200); expect(summary(third)?.archived).toBe(false)
    expect((await org({ action: 'rename', title: 'Nouveau titre' }, third)).status).toBe(200); expect(summary(third)?.title).toBe('Nouveau titre')
    expect((await org({ action: 'folder', folder: 'marketing' }, third)).status).toBe(200); expect(summary(third)?.categoryOverride).toBe('marketing')
    expect((await org({ action: 'autoFolder' }, third)).status).toBe(200); expect(summary(third)?.categoryOverride).toBeUndefined()
    const body = { operationId: t.op(), issuedEpoch: t.epoch, conversationId: t.conv, action: 'unread' }
    expect((await t.call('POST', '/v1/call/organize', body)).status).toBe(200)
    expect((await t.call('POST', '/v1/call/organize', body)).status).toBe(200)
    expect(t.apex.calls.filter((c) => c === `organize ${t.conv} unread`).length).toBe(2)
  })

  it('manages sidebar folders bidirectionally without a lease and syncs prefs events', async () => {
    const t = await setup()
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.capabilities).toMatchObject({ organize: true, conversationManage: true, manageFolders: true, deleteConversation: true })
    expect(boot.body.prefs.systemFolders.map((f: { id: string }) => f.id)).toContain('marketing')
    const s = t.stream()
    const folderCall = (change: Record<string, unknown>) => t.opCall('folders', change)
    const created = await folderCall({ action: 'create', name: 'Campagnes' })
    expect(created.status).toBe(200)
    const fid = created.body.folder.id as string
    expect(fid).toMatch(/^folder:/)
    expect(created.body.folder.name).toBe('Campagnes')
    expect(s.lines.some((l) => l.t === 'prefs' && l.prefs.customFolders.some((f: { id: string }) => f.id === fid))).toBe(true)
    expect((await folderCall({ action: 'create', name: 'campagnes' })).body).toEqual({ error: 'folder_exists' })
    expect((await folderCall({ action: 'create', name: 'Marketing' })).body).toEqual({ error: 'folder_exists' })
    expect((await t.opCall('organize', { conversationId: t.conv, action: 'folder', folder: fid })).status).toBe(200)
    const renamed = await folderCall({ action: 'rename', folderId: fid, name: 'Lancements' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.folder).toEqual({ id: fid, name: 'Lancements' })
    expect((await folderCall({ action: 'resetOrder', folderId: fid, archived: false })).status).toBe(200)
    const rmBody = { operationId: t.op(), issuedEpoch: t.epoch, action: 'remove', folderId: fid }
    expect((await t.call('POST', '/v1/call/folders', rmBody)).status).toBe(200)
    expect((await t.call('POST', '/v1/call/folders', rmBody)).status).toBe(200)
    expect(t.apex.prefs().customFolders).toEqual([])
    expect(t.apex.summaries().find((x) => x.id === t.conv)?.categoryOverride).toBeUndefined()
  })

  it('deletes a conversation only with a live command lease, idempotently, and emits removed', async () => {
    const t = await setup()
    const target = t.apex.seed(join(t.apex.home, 'Claude/code/app'), 'À supprimer')
    const s = t.stream()
    expect((await t.opCall('delete', { leaseId: t.op(), conversationId: target })).body).toEqual({ error: 'lease' })
    const leaseId = await t.lease()
    expect((await t.opCall('delete', { leaseId, conversationId: target })).body).toEqual({ error: 'sensitive' })
    expect(t.apex.calls).not.toContain(`remove ${target}`)
    const delBody = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, conversationId: target }
    expect((await t.call('POST', '/v1/call/delete', delBody, { sensitive: true })).status).toBe(200)
    expect((await t.call('POST', '/v1/call/delete', delBody, { sensitive: true })).status).toBe(200)
    expect(t.apex.calls.filter((c) => c === `remove ${target}`).length).toBe(1)
    expect(t.apex.summaries().some((x) => x.id === target)).toBe(false)
    expect(s.lines.some((l) => l.t === 'removed' && l.c === target)).toBe(true)
    expect((await t.opCall('delete', { leaseId, conversationId: target })).status).toBe(404)
  })

  it('an older Apex without organizing, folder management or delete keeps capabilities off', async () => {
    const t = await setup()
    Object.assign(t.apex, { organize: undefined, manageFolder: undefined, remove: undefined })
    expect((await t.call('GET', '/v1/bootstrap')).body.capabilities).toMatchObject({ organize: false, conversationManage: false, manageFolders: false, deleteConversation: false })
    expect((await t.opCall('organize', { conversationId: t.conv, action: 'read' })).status).toBe(404)
    expect((await t.opCall('folders', { action: 'create', name: 'Test' })).status).toBe(404)
    expect((await t.opCall('delete', { leaseId: await t.lease(), conversationId: t.conv })).status).toBe(404)
  })

  it('starts a conversation in a folder given as ~/path, never elsewhere', async () => {
    const t = await setup(), leaseId = await t.lease()
    expect((await t.startCall(leaseId, { cwd: '~/Claude/code/app', text: 'Nouveau' })).status).toBe(200)
    expect(t.core.leases.presentOn(t.phone.deviceId)).toBeNull()
    for (const cwd of ['~/Library/x', t.home + '/Claude/code/app', '~']) expect((await t.startCall(leaseId, { cwd, text: 'Nouveau' })).status).toBe(400)
  })

  it('starts in the category of the heading whose + was used, and refuses an unknown one', async () => {
    const t = await setup(), leaseId = await t.lease()
    const ok = await t.startCall(leaseId, { text: 'Dans une catégorie', category: 'productivite' })
    expect(ok.status).toBe(200)
    expect((await t.call('GET', '/v1/bootstrap')).body.sessions.find((s: { id: string }) => s.id === ok.body.conversationId)).toMatchObject({ category: 'productivite' })
    expect((await t.startCall(leaseId, { category: 'admin' })).status).toBe(400)
    expect((await t.startCall(leaseId, { category: null })).status).toBe(400)
  })

  it('projects custom Mac folders and starts in one of them; an unknown folder id is refused', async () => {
    const t = await setup(), folder = 'folder:0cf63a32-2587-451e-b0de-3d70c77e48a0'
    t.apex.prefs_.customFolders = [{ id: folder, name: 'each other' }]
    const leaseId = await t.lease()
    const ok = await t.startCall(leaseId, { text: 'Dans un dossier', category: folder })
    expect(ok.status).toBe(200)
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.prefs.customFolders).toEqual([{ id: folder, name: 'each other' }])
    expect(boot.body.sessions.find((s: { id: string }) => s.id === ok.body.conversationId)).toMatchObject({ folderId: folder, category: expect.stringMatching(/^(dev|operation|productivite|autre)$/) })
    expect((await t.startCall(leaseId, { category: 'folder:11111111-2222-4333-8444-555555555555' })).status).toBe(400)
    expect((await t.startCall(leaseId, { category: 'folder:../x' })).status).toBe(400)
  })

  it('update needs the lease; a looser mode needs Face ID; a handover needs confirmation', async () => {
    const t = await setup(), leaseId = await t.lease()
    const up = (patch: Record<string, unknown>, o = {}) => t.opCall('update', { leaseId, conversationId: t.conv, ...patch }, o)
    expect((await t.opCall('update', { conversationId: t.conv, effort: 'max' })).status).toBe(400)
    expect((await up({ permissionMode: 'default' })).status).toBe(200)
    expect((await up({ permissionMode: 'bypassPermissions' })).body).toEqual({ error: 'sensitive' })
    expect((await up({ permissionMode: 'bypassPermissions' }, { sensitive: true })).status).toBe(200)
    expect((await up({ accountId: 'acct-g', model: 'gpt-6-astra' })).body).toEqual({ error: 'confirm_handover' })
    expect((await up({ accountId: 'acct-g', model: 'gpt-6-astra', confirmHandover: true })).status).toBe(200)
  })

  it('Claude · Auto: starts with Apex routing, and an update picks the account the Mac would', async () => {
    const t = await setup(), leaseId = await t.lease()
    const started = await t.startCall(leaseId, { accountRouting: 'auto', text: 'Auto' })
    expect(started.status).toBe(200)
    expect(t.apex.summaries().find((s) => s.id === started.body.conversationId)?.accountRouting).toBe('auto')
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.capabilities.accountRouting).toBe(true)
    expect(boot.body.sessions.find((s: { id: string }) => s.id === started.body.conversationId).accountRouting).toBe('auto')
    const up = (patch: Record<string, unknown>, id = t.conv) => t.opCall('update', { leaseId, conversationId: id, ...patch })
    expect((await up({ accountId: 'acct-n', accountRouting: 'auto' })).status).toBe(200)
    expect(t.apex.calls).toContain(`update ${t.conv} {"accountId":"acct-j","accountRouting":"auto"}`)
    expect((await up({ accountId: 'acct-n', accountRouting: 'manual' })).status).toBe(200)
    expect(t.apex.summaries().find((s) => s.id === t.conv)).toMatchObject({ accountId: 'acct-n', accountRouting: 'manual' })
    expect((await up({ accountId: 'acct-g', accountRouting: 'auto', model: 'gpt-6-astra', confirmHandover: true })).body).toEqual({ error: 'account' })
    const codex = t.apex.seed(join(t.home, 'Claude/code/app'), 'Sur ChatGPT', 'acct-g')
    expect((await up({ accountId: 'acct-n', accountRouting: 'auto' }, codex)).body).toEqual({ error: 'confirm_handover' })
    expect((await up({ accountId: 'acct-n', accountRouting: 'auto', confirmHandover: true }, codex)).status).toBe(200)
    expect(t.apex.summaries().find((s) => s.id === codex)).toMatchObject({ provider: 'claude', accountId: 'acct-j', accountRouting: 'auto' })
  })

  it('refuses remote setting changes on an unguarded process (423), even with Face ID', async () => {
    const t = await setup(), leaseId = await t.lease()
    t.apex.unguardedIds.add(t.conv)
    const r = await t.opCall('update', { leaseId, conversationId: t.conv, permissionMode: 'bypassPermissions' }, { sensitive: true })
    expect(r.body).toEqual({ error: 'unguarded' })
    expect(r.status).toBe(423)
    expect(t.apex.calls.some((c) => c.startsWith(`update ${t.conv}`))).toBe(false)
  })

  it('refuses bypass while the engine reports a pending request, even before the phone saw it', async () => {
    const t = await setup(), leaseId = await t.lease()
    Object.assign(t.apex, { hasPendingRequests: (id: string) => id === t.conv })
    expect((await t.opCall('update', { leaseId, conversationId: t.conv, permissionMode: 'bypassPermissions' }, { sensitive: true })).body).toEqual({ error: 'pending_approval' })
    expect((await t.opCall('update', { leaseId, conversationId: t.conv, permissionMode: 'default' })).status).toBe(200)
  })

  it('a new conversation in bypass mode always needs Face ID, whatever the Mac default', async () => {
    const t = await setup(), leaseId = await t.lease()
    expect((await t.startCall(leaseId, {}, {})).body).toEqual({ error: 'sensitive' })
    expect(t.apex.calls.some((c) => c.startsWith('start '))).toBe(false)
  })

  it('redacts account identities from lock-screen push lines', async () => {
    const t = await setup(), sent: { title: string; excerpt: string }[] = []
    ;(t.core as unknown as { o: { push?: unknown } }).o.push = { register: () => ({ ok: true, configured: true }), unregister: () => undefined, send: (_d: string, m: { title: string; excerpt: string }) => { sent.push(m) } }
    t.core.push(t.conv, 'Mail alex.test@example.com', 'Sent from alex@example.test')
    expect(sent).toHaveLength(1)
    expect(JSON.stringify(sent)).not.toMatch(/alex\.test|example\.com|example\.test/)
  })

  it('refuses prompts to a conversation whose process lacks the connector guard', async () => {
    const t = await setup(), leaseId = await t.lease()
    t.apex.unguardedIds.add(t.conv)
    expect((await t.opCall('send', { leaseId, conversationId: t.conv, text: 'x' })).status).toBe(423)
  })
})

describe('approvals', () => {
  it('grants only a one-time Google permission after a sensitive iPhone signature', async () => {
    const t = await setup(), leaseId = await t.lease()
    const persistent = { id: 'always', label: 'Always allow', kind: 'allow_always' } as const
    const request: PermissionRequest = {
      requestId: 'google-request', provider: 'antigravity', toolName: 'Antigravity', input: { details: 'Run a check' },
      options: [persistent, { id: 'once', label: 'Allow once', kind: 'allow_once' }]
    }
    const decisions: PermissionDecision[] = []
    t.apex.pendingRequest = () => request
    t.apex.respond = (_id, _requestId, decision) => { decisions.push(decision) }
    const present = async () => {
      t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'permission', request } })
      return (await t.call('GET', `/v1/conv/${t.conv}`)).body.approvals[0]
    }
    const respond = async (approvalId: string, sensitive: boolean) => {
      const detail = await t.call('GET', `/v1/conv/${t.conv}/request/${approvalId}`)
      return t.opCall('respond', { leaseId, conversationId: t.conv, approvalId, digest: detail.headers['x-apex-digest'], behavior: 'allow' }, { sensitive })
    }
    const approval = await present()
    expect(approval.sensitive).toBe(true)
    expect((await respond(approval.approvalId, false)).body).toEqual({ error: 'sensitive' })
    expect((await respond(approval.approvalId, true)).status).toBe(200)
    expect(decisions).toEqual([{ behavior: 'allow', updatedInput: { optionId: 'once' } }])
    request.options = [persistent]
    const macOnly = await present()
    expect(macOnly.macOnly).toBe(true)
    expect((await respond(macOnly.approvalId, true)).body).toEqual({ error: 'mac_only' })
    expect(decisions).toHaveLength(1)
  })

  async function ask(t: Awaited<ReturnType<typeof setup>>, text: string) {
    const s = t.stream()
    expect(s.r.ok).toBe(true)
    const leaseId = await t.lease()
    await t.call('POST', '/v1/call/setActive', { conversationId: t.conv, foreground: true, leaseId })
    await t.opCall('send', { leaseId, conversationId: t.conv, text })
    await t.waitFor(() => s.lines.some((l) => l.t === 'permission'))
    const approval = s.lines.find((l) => l.t === 'permission')!.approval
    const req = await t.call('GET', `/v1/conv/${t.conv}/request/${approval.approvalId}`)
    const respond = (body: Record<string, unknown>, o = {}) => t.opCall('respond', { conversationId: t.conv, approvalId: approval.approvalId, digest: req.headers['x-apex-digest'], ...body }, o)
    return { s, leaseId, approval, req, respond }
  }

  it('binds the decision to the shown bytes and needs the lease to allow', async () => {
    const t = await setup(), a = await ask(t, 'approval please')
    expect(JSON.stringify(a.approval)).not.toContain('requestId')
    expect(createHash('sha256').update(a.req.raw as Buffer).digest('hex')).toBe(a.req.headers['x-apex-digest'])
    expect((await a.respond({ behavior: 'allow' })).body).toEqual({ error: 'lease' })
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId })).body).toEqual({ error: 'sensitive' })
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId, digest: 'f'.repeat(64) }, { sensitive: true })).body).toEqual({ error: 'approval_changed' })
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId, updatedInput: { command: 'rm -rf ~' } }, { sensitive: true })).status).toBe(400)
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId }, { sensitive: true })).status).toBe(200)
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId }, { sensitive: true })).body).toEqual({ error: 'approval_gone' })
    await t.waitFor(() => a.s.lines.some((l) => l.t === 'permission-cleared' && l.approvalId === a.approval.approvalId))
  })

  it('never switches to bypass while an approval is shown on the phone (409, nothing auto-approved)', async () => {
    const t = await setup(), a = await ask(t, 'approval please')
    expect((await t.opCall('update', { leaseId: a.leaseId, conversationId: t.conv, permissionMode: 'bypassPermissions' }, { sensitive: true })).body).toEqual({ error: 'pending_approval' })
    expect(t.apex.calls.some((c) => c.startsWith(`respond ${t.conv}`) || c.startsWith(`update ${t.conv}`))).toBe(false)
  })

  it('needs Face ID for a connector action; a plain denial needs nothing; a denial with text needs the lease', async () => {
    const t = await setup(), a = await ask(t, 'send the gmail')
    expect(a.approval.sensitive).toBe(true)
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId })).body).toEqual({ error: 'sensitive' })
    expect((await a.respond({ behavior: 'deny', message: 'run this instead' })).body).toEqual({ error: 'lease' })
    expect((await a.respond({ behavior: 'deny' })).status).toBe(200)
    expect(t.apex.calls).toContain(`respond ${t.conv} deny`)
  })

  it('answers questions with exactly the asked keys', async () => {
    const t = await setup(), a = await ask(t, 'question')
    expect(a.approval.questions[0].question).toBe('Quelle option préfères-tu ?')
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId, answers: { other: 'x' } })).body).toEqual({ error: 'answers' })
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId, answers: { 'Quelle option préfères-tu ?': 'Option A' } })).status).toBe(200)
  })

  it('a plan approval needs Face ID', async () => {
    const t = await setup(), a = await ask(t, 'plan')
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId })).body).toEqual({ error: 'sensitive' })
    expect((await a.respond({ behavior: 'allow', leaseId: a.leaseId }, { sensitive: true })).status).toBe(200)
  })

  it('the first page carries pending approvals', async () => {
    const t = await setup(), a = await ask(t, 'approval')
    expect((await t.call('GET', `/v1/conv/${t.conv}`)).body.approvals.map((x: { approvalId: string }) => x.approvalId)).toEqual([a.approval.approvalId])
  })

  it('requires Face ID for unlisted tools like Monitor while letting allowlisted Read pass on the lease', async () => {
    const t = await setup(), leaseId = await t.lease()
    const decisions: PermissionDecision[] = []
    let current: PermissionRequest | undefined
    t.apex.pendingRequest = (_id, rid) => (current?.requestId === rid ? current : undefined)
    t.apex.respond = (_id, _rid, decision) => { decisions.push(decision) }
    const trigger = async (toolName: string, input: Record<string, unknown>) => {
      current = { requestId: `req-${toolName}`, toolName, input }
      t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'permission', request: current } })
      const approval = (await t.call('GET', `/v1/conv/${t.conv}`)).body.approvals.find((a: { toolName: string }) => a.toolName === toolName)
      const detail = await t.call('GET', `/v1/conv/${t.conv}/request/${approval.approvalId}`)
      return { approval, digest: detail.headers['x-apex-digest'] }
    }
    const mon = await trigger('Monitor', { command: 'tail -f /tmp/log' })
    expect(mon.approval.sensitive).toBe(true)
    expect((await t.opCall('respond', { leaseId, conversationId: t.conv, approvalId: mon.approval.approvalId, digest: mon.digest, behavior: 'allow' })).body).toEqual({ error: 'sensitive' })
    expect((await t.opCall('respond', { leaseId, conversationId: t.conv, approvalId: mon.approval.approvalId, digest: mon.digest, behavior: 'allow' }, { sensitive: true })).status).toBe(200)
    const rd = await trigger('Read', { file_path: '/tmp/a.txt' })
    expect(rd.approval.sensitive).toBe(false)
    expect((await t.opCall('respond', { leaseId, conversationId: t.conv, approvalId: rd.approval.approvalId, digest: rd.digest, behavior: 'allow' })).status).toBe(200)
    expect(decisions).toEqual([{ behavior: 'allow' }, { behavior: 'allow' }])
  })
})

describe('events', () => {
  it('streams status to everyone, content only to the conversation on screen, and replays', async () => {
    const t = await setup(), s = t.stream(), leaseId = await t.lease()
    expect(s.lines[0]).toMatchObject({ t: 'hello' })
    await t.opCall('send', { leaseId, conversationId: t.conv, text: 'sans écran' })
    await t.waitFor(() => s.lines.some((l) => l.t === 'status' && l.status === 'idle'))
    expect(s.lines.some((l) => l.t === 'items' || l.t === 'draft')).toBe(false)
    await t.call('POST', '/v1/call/setActive', { conversationId: t.conv, foreground: true, leaseId })
    // Ensure the simulated stream outlives the DRAFT_MS throttle window deterministically.
    t.apex.delayMs = 40
    await t.opCall('send', { leaseId, conversationId: t.conv, text: 'à l’écran' })
    await t.waitFor(() => s.lines.filter((l) => l.t === 'status' && l.status === 'idle').length >= 2)
    await sleep(DRAFT_MS + 50)
    expect(s.lines.some((l) => l.t === 'items')).toBe(true)
    expect(s.lines.some((l) => l.t === 'draft')).toBe(true)
    expect(JSON.stringify(s.lines)).not.toContain('example.com')
    const since = s.lines.filter((l) => l.seq)[2]!.seq
    expect(t.stream(`/v1/events?since=${since}`).r.ok).toBe(true)
  })

  it('closes streams and refuses requests after revocation; a new epoch invalidates old signatures', async () => {
    const t = await setup(), s = t.stream()
    t.core.revoke(t.phone.deviceId)
    expect(s.closed).toBe(true)
    expect(t.closedNodes).toEqual(['node-phone'])
    expect((await t.call('GET', '/v1/bootstrap')).status).toBe(401)
    const u = await setup(), old = u.epoch
    u.core.epoch.rotate('test')
    expect((await u.call('GET', '/v1/bootstrap')).body).toEqual({ error: 'epoch' })
    await u.hello()
    expect(u.epoch).not.toBe(old)
    expect((await u.call('GET', '/v1/bootstrap')).status).toBe(200)
  })

  it('closes streams, sockets, leases and push even when devices.json cannot be written, and retries on second click', async () => {
    const t = await setup(), s = t.stream(), leaseId = await t.lease()
    const unregistered: string[] = []
    ;(t.core as unknown as { o: { push?: unknown } }).o.push = {
      register: () => ({ ok: true, configured: true }),
      unregister: (id: string) => { unregistered.push(id) },
      send: () => undefined
    }
    chmodSync(t.dir, 0o500)
    try {
      expect(() => t.core.revoke(t.phone.deviceId)).toThrow()
      expect(s.closed).toBe(true)
      expect(t.closedNodes).toEqual(['node-phone'])
      expect(t.core.leases.check(t.phone.deviceId, leaseId)).toBe('none')
      expect(unregistered).toEqual([t.phone.deviceId])
      const beforeLines = s.lines.length
      t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'status', status: 'running' } })
      expect(s.lines.length).toBe(beforeLines)
      expect((await t.call('GET', '/v1/bootstrap')).status).toBe(401)
      expect(t.core.devices().map((d) => d.id)).toEqual([t.phone.deviceId])
    } finally {
      chmodSync(t.dir, 0o700)
    }
    expect(() => t.core.revoke(t.phone.deviceId)).not.toThrow()
    expect(t.core.devices()).toEqual([])
    const reloaded = new DeviceRegistry(join(t.dir, 'devices.json'), TEST_PIN)
    reloaded.load()
    expect(reloaded.list()).toEqual([])

    // revokeAll follows the same rule
    const u = await setup(), s2 = u.stream(), lease2 = await u.lease()
    const unreg2: string[] = []
    ;(u.core as unknown as { o: { push?: unknown } }).o.push = {
      register: () => ({ ok: true, configured: true }),
      unregister: (id: string) => { unreg2.push(id) },
      send: () => undefined
    }
    chmodSync(u.dir, 0o500)
    try {
      expect(() => u.core.revokeAll()).toThrow()
      expect(s2.closed).toBe(true)
      expect(u.closedNodes).toEqual(['node-phone'])
      expect(u.core.leases.check(u.phone.deviceId, lease2)).toBe('none')
      expect(unreg2).toEqual([u.phone.deviceId])
      expect((await u.call('GET', '/v1/bootstrap')).status).toBe(401)
    } finally {
      chmodSync(u.dir, 0o700)
    }
    expect(() => u.core.revokeAll()).not.toThrow()
    expect(u.core.devices()).toEqual([])
    const reloaded2 = new DeviceRegistry(join(u.dir, 'devices.json'), TEST_PIN)
    reloaded2.load()
    expect(reloaded2.list()).toEqual([])
  })

  it('continueOn after a limit: another account of the same provider, not limited', async () => {
    const t = await setup(), s = t.stream(), leaseId = await t.lease()
    await t.opCall('send', { leaseId, conversationId: t.conv, text: 'limit test' })
    await t.waitFor(() => s.lines.some((l) => l.t === 'limit' && l.limit))
    const cont = (accountId: string) => t.opCall('continueOn', { leaseId, conversationId: t.conv, accountId })
    expect((await cont('acct-j')).body).toEqual({ error: 'account' })
    expect((await cont('acct-n')).body).toEqual({ error: 'account_limited' })
    expect((await cont('acct-g')).body).toEqual({ error: 'account' })
    t.apex.account_list[1].usage = undefined
    expect((await cont('acct-n')).status).toBe(200)
  })
})

describe('large bodies', () => {
  it('admits on signed headers, then checks the received bytes', async () => {
    const t = await setup(), leaseId = await t.lease()
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(200_000)]).toString('base64')
    const body = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, conversationId: t.conv, text: 'photo', images: [{ base64: png }] }
    const r = t.req('POST', '/v1/call/send', body)
    const adm = t.core.preAdmit({ ...r })
    expect(adm.ok).toBe(true)
    if (!adm.ok) return
    expect((await t.core.handle({ ...r, body: Buffer.from(JSON.stringify({ ...body, text: 'autre' })), admission: adm.admission })).status).toBe(401)
    expect(t.core.preAdmit({ ...r }).ok).toBe(false)
  })
})

describe('conversation media reads', () => {
  it('advertises capability, issues reply handles and serves conversation-scoped bytes without a lease', async () => {
    const t = await setup(), file = join(t.home, 'Claude/code/app/clip.mp4')
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.from('synthetic-video-bytes')])
    writeFileSync(file, bytes)
    const old = t.apex.snapshot.bind(t.apex)
    t.apex.snapshot = async (id) => ({ ...(await old(id)), items: [{ id: 'answer-media', kind: 'text', text: '[Clip](clip.mp4)' }] })
    expect((await t.call('GET', '/v1/bootstrap')).body.capabilities).toEqual({
      conversationMedia: true, accountRouting: true, organize: true, conversationManage: true, folderPins: true,
      manageFolders: true, deleteConversation: true, fundingApprovals: false,
      deltaBootstrap: true, conditionalConv: true, draftDelta: true, fundingEvents: true,
      aiSearch: false, textSearch: false, agentChat: false
    })
    const handle = (await t.call('GET', `/v1/conv/${t.conv}`)).body.items[0].h
    expect(typeof handle).toBe('string')
    const ref = (await t.call('GET', `/v1/conv/${t.conv}/item/${handle}/media`)).body.items[0]
    expect(ref).toMatchObject({ kind: 'video', name: 'clip.mp4', size: bytes.length })
    const binary = await t.call('GET', `/v1/conv/${t.conv}/media/${ref.id}?offset=0&length=12`)
    expect(binary.status).toBe(200)
    expect(binary.raw).toEqual(bytes.subarray(0, 12))
    expect(binary.headers['x-apex-media-size']).toBe(String(bytes.length))
    expect(binary.headers['x-apex-media-offset']).toBe('0')
    expect((await t.call('GET', `/v1/conv/${t.conv}/media/${ref.id}?offset=0&length=12&path=~/secret`)).status).toBe(400)
    const other = t.apex.seed(join(t.home, 'Claude/code/app'), 'Other')
    expect((await t.call('GET', `/v1/conv/${other}/media/${ref.id}?offset=0&length=12`)).status).toBe(404)
    expect((await t.call('GET', `/v1/conv/${other}/item/${handle}/media`)).status).toBe(404)
    t.core.revoke(t.phone.deviceId)
    expect((await t.call('GET', `/v1/conv/${t.conv}/media/${ref.id}?offset=0&length=12`)).status).toBe(401)
  })
})

describe('conversation media: client-authored text never grants files', () => {
  it('serves nothing a user message merely names, even inside the conversation folder', async () => {
    const t = await setup()
    writeFileSync(join(t.home, 'Claude/code/app/notes.txt'), 'private notes')
    const old = t.apex.snapshot.bind(t.apex)
    t.apex.snapshot = async (id) => ({ ...(await old(id)), items: [{ id: 'phone-typed', kind: 'user', text: '[Notes](notes.txt) ~/Claude/code/app/notes.txt' }] })
    const handle = (await t.call('GET', `/v1/conv/${t.conv}`)).body.items[0].h
    const manifest = await t.call('GET', `/v1/conv/${t.conv}/item/${handle}/media`)
    expect(manifest.status).toBe(200)
    expect(manifest.body.items).toEqual([])
  })
})

describe('dictation engine trust', () => {
  it('runs only a real, owned, non-writable-by-others executable, never a symlink', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-stt-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const bin = join(dir, 'whisper-cli'); writeFileSync(bin, '#!/bin/sh\n'); chmodSync(bin, 0o755)
    expect(trustedExecutable(bin)).toBe(true)
    const link = join(dir, 'link'); symlinkSync(bin, link)
    expect(trustedExecutable(link)).toBe(false)
    chmodSync(bin, 0o777); expect(trustedExecutable(bin)).toBe(false)
    chmodSync(bin, 0o755)
    if (process.getuid?.() === 0) chownSync(bin, 1, 1)
    expect(trustedExecutable(bin, (process.getuid?.() ?? 0) + 12345)).toBe(false)
    expect(trustedExecutable(join(dir, 'missing'))).toBe(false)
  })

  it('kills a running dictation subprocess promptly when its AbortSignal fires', async () => {
    const ac = new AbortController()
    const startedAt = Date.now()
    setTimeout(() => ac.abort(), 80)
    await expect(runSttCommand('/bin/sleep', ['30'], 25_000, ac.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - startedAt).toBeLessThan(3_000)
  })
})

describe('dictation text', () => {
  const dictionary = dictationDictionary({
    vocabulary: [{ term: 'Vercel' }, 'Tailscale', { term: 42 }, { term: 'x'.repeat(200) }],
    replacements: [
      { sources: ['cloud', 'clode'], replacement: 'Claude' },
      { sources: ['cloud code'], replacement: 'Claude Code' },
      { sources: ['poule request', '$1'], replacement: 'pull request $&' },
      { sources: 'broken', replacement: 'no' }, { sources: ['x'], replacement: 7 }, null
    ],
    settings: { ignored: true }
  })

  it('writes the user words the way their dictionary does, whole words only and longest first', () => {
    expect(applyDictionary('Ouvre Cloud  code, puis clode et le cloudflare', dictionary)).toBe('Ouvre Claude Code, puis Claude et le cloudflare')
    expect(applyDictionary('merge la poule request', dictionary)).toBe('merge la pull request $&')
    expect(applyDictionary('l’été éclode', dictionary)).toBe('l’été éclode')
    const nested = dictationDictionary({ replacements: [{ sources: ['north'], replacement: 'North Star' }, { sources: ['north star'], replacement: 'North Star' }] })
    expect(applyDictionary('north and north star', nested)).toBe('North Star and North Star')
  })

  it('corrects nothing without a usable dictionary', () => {
    for (const raw of [undefined, null, 'text', [], { vocabulary: 'x', replacements: {} }]) {
      expect(applyDictionary('cloud', dictationDictionary(raw))).toBe('cloud')
    }
  })

  it('gives the engine the user terms that fit its prompt', () => {
    expect(dictationPrompt(dictionary)).toMatch(/Xcode, Vercel, Tailscale\.$/)
    const long = dictationDictionary({ vocabulary: Array.from({ length: 300 }, (_, i) => `Term${i}`) })
    expect(dictationPrompt(long).length).toBeLessThanOrEqual(620)
  })

  it('erases recordings an interrupted transcription left, and nothing else', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-stt-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    for (const name of ['0123456789abcdef.m4a', '0123456789abcdef.16k.wav', 'other.txt']) writeFileSync(join(dir, name), 'x')
    clearOldRecordings(dir); expect(readdirSync(dir)).toHaveLength(3)
    clearOldRecordings(dir, Date.now() + 11 * 60_000); expect(readdirSync(dir)).toEqual(['other.txt'])
  })

  it('returns nothing when the engine invented text over a silence', () => {
    for (const noise of ['', ' . ', '...', "Sous-titres réalisés par la communauté d'Amara.org", '[Musique]']) expect(cleanTranscript(noise)).toBe('')
    expect(cleanTranscript(' Ajoute\nun  bouton. ')).toBe('Ajoute un bouton.')
  })
})

describe('observer lifetime', () => {
  it('keeps approvals and limits raised before access was switched on', async () => {
    const { base, dir, cleanup } = privateTempDir('apex-obs-')
    cleanups.push(cleanup)
    const home = join(base, 'home')
    mkdirSync(join(home, 'Claude/code/app'), { recursive: true })
    const apex = new FakeApex(home, { delayMs: 5 })
    const conv = apex.seed(join(home, 'Claude/code/app'), 'Avant')
    const observer = new RemoteObserver(apex)
    apex.emit = (e) => observer.observe(e)
    void apex.send(conv, 'approval needed', [])
    await waitFor(() => apex.summaries()[0].status.startsWith('waiting'))
    expect(observer.approvals.pending(conv).length).toBe(1)
    const core = new RemoteCore({ apex, tailscale: new FakeTailscale(), dir, pin: TEST_PIN, host: TEST_HOST, port: TEST_PORT, observer })
    core.enable()
    expect(core.approvals.pending(conv).length).toBe(1)
    core.detach()
    expect(observer.presence('anyone')).toBeNull()
  })
})

describe('review fixes (code round 1)', () => {
  it('requires fresh sensitive authorization when Codex raises its effective Auto default to Accept edits', async () => {
    const t = await setup(), leaseId = await t.lease()
    t.apex.prefs_.defaultMode = 'auto'
    const body = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, accountId: 'acct-g', cwd: '~/Claude/code/app', model: 'gpt-6-astra', effort: 'xhigh', permissionMode: 'acceptEdits', text: 'Synthetic mode regression', images: [] }
    expect((await t.call('POST', '/v1/call/start', body)).body).toEqual({ error: 'sensitive' })
    expect((await t.call('POST', '/v1/call/start', body, { sensitive: true })).status).toBe(200)
    await sleep(30)
    t.core.detach()
  })

  it('a Claude account without a provider field still counts as Claude for the mode rule', async () => {
    const t = await setup(), leaseId = await t.lease()
    t.apex.account_list[0].provider = undefined
    await t.opCall('update', { leaseId, conversationId: t.conv, accountId: 'acct-g', model: 'gpt-6-astra', permissionMode: 'auto', confirmHandover: true }, { sensitive: true })
    expect((await t.opCall('update', { leaseId, conversationId: t.conv, accountId: 'acct-j', confirmHandover: true })).body).toEqual({ error: 'sensitive' })
  })

  it('re-pairing the same node ends the old registration’s streams', async () => {
    const t = await setup(), s = t.stream(), old = t.phone.deviceId
    t.phone.use = p256(); t.phone.sens = p256()
    await t.pair()
    expect(t.phone.deviceId).not.toBe(old)
    expect(s.closed).toBe(true)
  })

  it('an admission that throws is a refusal', async () => {
    const t = await setup()
    t.ts.whois = async () => { throw new Error('boom') }
    t.core.tailscaleChanged()
    expect(await t.core.admitConnection('100.64.0.7')).toBeNull()
    const broken = new RemoteCore({ apex: t.apex, tailscale: null as unknown as TailscaleView, dir: join(t.home, '..', 'remote'), pin: TEST_PIN, host: TEST_HOST, port: TEST_PORT })
    broken.enable()
    expect(await broken.admitConnection('100.64.0.2')).toBeNull()
  })

  it('a retried operation answers from its record even after the conversation changed', async () => {
    const t = await setup(), leaseId = await t.lease()
    const body = { operationId: t.op(), issuedEpoch: t.epoch, leaseId, conversationId: t.conv, text: 'une fois' }
    expect((await t.call('POST', '/v1/call/send', body)).status).toBe(200)
    await t.waitFor(() => t.apex.summaries()[0].status === 'idle' && t.apex.calls.includes(`send ${t.conv}`))
    t.apex.emit({ type: 'session-removed', sessionId: t.conv })
    ;(t.apex as unknown as { convs: Map<string, unknown> }).convs.delete(t.conv)
    expect((await t.call('POST', '/v1/call/send', body)).status).toBe(200)
  })

  it('a late Allow (after two minutes) refuses the pairing', async () => {
    const t = await setup({ pair: false })
    const p = pairPayload((t.core.pairing.start() as { qr: string }).qr, t.phone, 'iPhone')
    await t.core.handle({ method: 'POST', target: '/v1/pair', body: p.body, address: '100.64.0.2', nodeId: 'node-phone', scope: 'pairing', rawHeaders: ['Host', `${TEST_HOST}:${TEST_PORT}`, ...p.rawHeaders] })
    t.clock.offset += 2 * 60_000 + 1000
    t.core.pairing.decide(true)
    expect(t.core.devices()).toEqual([])
  })

  it('throttles diagnostics uploads per device', async () => {
    const t = await setup()
    expect((await t.call('POST', '/v1/diag', { lines: ['a'] })).status).toBe(200)
    expect((await t.call('POST', '/v1/diag', { lines: ['b'] })).status).toBe(429)
  })

  it('refuses unknown query parameters on every route', async () => {
    const t = await setup()
    expect((await t.call('POST', '/v1/lease?x=1', { operationId: t.op(), issuedEpoch: t.epoch }, { sensitive: true })).status).toBe(400)
    expect((await t.call('POST', '/v1/diag?x=1', { lines: [] })).status).toBe(400)
  })

  it('a stream asking from the future is told to resync', async () => {
    const t = await setup()
    expect(t.stream('/v1/events?since=999999').lines.map((l) => l.t)).toEqual(['hello', 'resync'])
  })
})

describe('v3.13 delta sync, search and Agent Chat', () => {
  it('supports conditional bootstrap, conditional conv fetch, draft-delta frames and funding events', async () => {
    const t = await setup()
    const full = await t.call('GET', '/v1/bootstrap'), seq0 = full.body.seq as number
    expect(full.status).toBe(200)
    const unchanged = await t.call('GET', `/v1/bootstrap?since=${seq0}&epoch=${t.epoch}`)
    expect(unchanged.status).toBe(200)
    expect(unchanged.body).toMatchObject({ unchanged: true, delta: false, seq: seq0 })
    expect(unchanged.body.sessions).toBeUndefined()
    const wrongEpoch = await t.call('GET', `/v1/bootstrap?since=${seq0}&epoch=stale-epoch`)
    expect(wrongEpoch.status).toBe(200)
    expect(Array.isArray(wrongEpoch.body.sessions)).toBe(true)

    const snapSpy = vi.spyOn(t.apex, 'snapshot')
    const p1 = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    expect(p1.status).toBe(200); expect(snapSpy).toHaveBeenCalledTimes(1)
    const p2 = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${p1.body.seq}`)
    expect(p2.status).toBe(200); expect(p2.body.unchanged).toBe(true); expect(snapSpy).toHaveBeenCalledTimes(1)

    const s = t.stream(`/v1/events?since=${seq0}&deltas=1`)
    expect(s.r.ok).toBe(true)
    const leaseId = await t.lease()
    await t.call('POST', '/v1/call/setActive', { conversationId: t.conv, foreground: true, leaseId })
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'draft', text: 'Hello', thinking: false } })
    expect(s.lines.some((l) => l.t === 'draft' && l.text === 'Hello')).toBe(true)
    await sleep(DRAFT_MS + 30)
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'draft', text: 'Hello world', thinking: false } })
    expect(s.lines.some((l) => l.t === 'draft-delta' && l.append === ' world')).toBe(true)

    t.core.hub.notifyFunding(t.conv)
    expect(s.lines.some((l) => l.t === 'funding' && l.c === t.conv)).toBe(true)
    const p3 = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${p1.body.seq}`)
    expect(p3.body.unchanged).toBeUndefined(); expect(snapSpy).toHaveBeenCalledTimes(2)
  })

  it('answers unchanged only for a page that holds every change, unsent, lost or in-flight ones included', async () => {
    const t = await setup()
    const boot = await t.call('GET', '/v1/bootstrap')
    const seq0 = boot.body.seq as number
    const origSnap = t.apex.snapshot.bind(t.apex)
    const snapSpy = vi.spyOn(t.apex, 'snapshot')

    // Unwatched conversation receives items: hub.seq stays seq0, convMutatedSeq becomes seq0 + 1
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'items', patches: [{ id: 'unwatched-1', kind: 'text', text: 'First' }] } })
    expect(t.core.hub.seq).toBe(seq0)

    const p1 = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    expect(p1.status).toBe(200)
    expect(p1.body.seq).toBe(seq0)
    expect(snapSpy).toHaveBeenCalledTimes(1)

    // The answer may never have reached the phone, which then asks again with the page before it: it gets the item.
    const p2 = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${seq0}`)
    expect(p2.body.unchanged).toBeUndefined()
    expect(p2.body.items.at(-1).id).toBe(p1.body.items.at(-1).id)
    expect(snapSpy).toHaveBeenCalledTimes(2)

    // Once anything moved the sequence on, a page read after the change is current: not read again.
    t.core.observe({ type: 'prefs', prefs: t.apex.prefs() })
    const p2b = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    expect((await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${p2b.body.seq}`)).body.unchanged).toBe(true)
    expect(snapSpy).toHaveBeenCalledTimes(3)

    // Another unwatched mutation on the same conversation invalidates that ifSeq
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'items', patches: [{ id: 'unwatched-2', kind: 'text', text: 'Second' }] } })
    const p3 = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${p2b.body.seq}`)
    expect(p3.body.unchanged).toBeUndefined()
    expect(snapSpy).toHaveBeenCalledTimes(4)

    // In-flight mutation arriving while apex.snapshot() runs must NOT be hidden by the next ifSeq
    let injected = false
    snapSpy.mockImplementation(async (id: string) => {
      const res = await origSnap(id)
      if (!injected) {
        injected = true
        t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'items', patches: [{ id: 'unwatched-race', kind: 'text', text: 'During load' }] } })
      }
      return res
    })
    const p4 = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    expect(p4.status).toBe(200)
    const p5 = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${p4.body.seq}`)
    expect(p5.body.unchanged).toBeUndefined()
    expect(snapSpy).toHaveBeenCalledTimes(6)
  })

  it('serves read-only aiSearch and textSearch with membership filtering and redaction', async () => {
    const t = await setup()
    t.apex.aiSearch = async (query) => ({
      query, provider: 'claude', model: 'claude-sonnet-5-5',
      hits: [{ sessionId: t.conv, reason: 'Talks about alex.secret@example.com in /Users/alex/code' }, { sessionId: 'unknown-conv', reason: 'Should be filtered out' }]
    })
    t.apex.textSearch = async () => ({
      hits: [{ sessionId: t.conv, itemId: 'i1', kind: 'text', snippet: 'Matched /Users/alex/secret', anchor: 'Matched' }, { sessionId: 'ghost', kind: 'user', snippet: 'Dropped', anchor: 'Dropped' }],
      checked: 1, total: 1, limited: false
    })
    expect((await t.call('GET', '/v1/bootstrap')).body.capabilities).toMatchObject({ aiSearch: true, textSearch: true })
    const ai = await t.call('POST', '/v1/call/aiSearch', { query: 'flight map', language: 'fr' })
    expect(ai.status).toBe(200); expect(ai.body.hits).toHaveLength(1); expect(ai.body.hits[0].sessionId).toBe(t.conv)
    expect(ai.body.hits[0].reason).not.toContain('example.com'); expect(ai.body.hits[0].reason).not.toContain('/Users/alex')
    expect((await t.call('POST', '/v1/call/aiSearch', { query: 'too fast' })).status).toBe(429)
    const txt = await t.call('POST', '/v1/call/search', { query: 'Matched' })
    expect(txt.status).toBe(200); expect(txt.body.hits).toHaveLength(1); expect(txt.body.hits[0].snippet).not.toContain('/Users/alex')
  })

  it('uses apex.listed for direct conversation lookups instead of slicing summaries on every hit', async () => {
    const t = await setup()
    const baseSummaries = t.apex.summaries.bind(t.apex)
    const summariesSpy = vi.fn(() => baseSummaries().slice())
    const listedSpy = vi.fn((id: string) => baseSummaries().find((s) => s.id === id))
    t.apex.summaries = summariesSpy
    Object.assign(t.apex, { listed: listedSpy })
    t.apex.textSearch = async () => ({
      hits: Array.from({ length: 20 }, (_, i) => ({ sessionId: t.conv, itemId: `i${i}`, kind: 'text' as const, snippet: `Hit ${i}`, anchor: `Hit ${i}` })),
      checked: 1, total: 1, limited: false
    })
    const res = await t.call('POST', '/v1/call/search', { query: 'Hit' })
    expect(res.status).toBe(200)
    expect(res.body.hits).toHaveLength(20)
    expect(summariesSpy).toHaveBeenCalledTimes(0)
    expect(listedSpy).toHaveBeenCalledTimes(20)
    // Missing conversation also goes through listed() directly without scanning summaries
    expect((await t.call('GET', '/v1/conv/does-not-exist')).status).toBe(404)
    expect(summariesSpy).toHaveBeenCalledTimes(0)
    expect(listedSpy).toHaveBeenLastCalledWith('does-not-exist')
    // Fallback when listed() is not provided
    Object.assign(t.apex, { listed: undefined })
    expect((await t.call('GET', `/v1/conv/${t.conv}?limit=5`)).status).toBe(200)
    expect(summariesSpy).toHaveBeenCalled()
  })

  it('gates Agent Chat behind module toggle, lease for askAgent/clearAttention, and Face ID for reply', async () => {
    const t = await setup(), actions: unknown[] = []
    t.apex.prefs_.modules = { delivery: false, githubBridge: true, testWallet: false, jarvis: false, design: false, apexChats: false, loadManager: false }
    t.apex.agentChatState = () => ({
      room: {
        id: 'room-1', ref: { owner: 'acme-org', repo: 'agent-threads', repository: 'acme-org/agent-threads', number: 1, kind: 'issue', url: 'https://github.com/acme-org/agent-threads/issues/1' },
        title: 'Team Room', sessionId: t.conv, agentLabel: 'Alex', autoReply: true, maxAutoTurns: 40, autoTurnsUsed: 1, status: 'idle', unreadCount: 1, lastActivityAt: Date.now(),
        watcher: { live: true }, attention: [{ id: 'att-1', topic: 'Budget', summary: 'Need approval', sourceSessionId: t.conv, createdAt: Date.now() }],
        comments: [{ id: 10, author: 'teammate', body: 'Hello from /Users/alex/file', createdAt: Date.now(), url: 'https://github.com/acme-org/agent-threads/issues/1#issuecomment-10', origin: 'peer-human', unread: true }]
      },
      bridges: [], totalUnread: 1, activeCount: 1, attentionCount: 1
    })
    t.apex.agentChatAction = async (change) => { actions.push(change) }
    const boot = await t.call('GET', '/v1/bootstrap')
    expect(boot.body.capabilities.agentChat).toBe(true)
    expect(boot.body.agentChat.room.id).toBe('room-1')
    expect(boot.body.agentChat.room.comments[0].body).not.toContain('/Users/alex')
    const got = await t.call('GET', '/v1/agent-chat')
    expect(got.status).toBe(200); expect(got.body.snapshot.attentionCount).toBe(1)

    const leaseId = await t.lease()
    expect((await t.opCall('agentChat', { action: 'markRead', bridgeId: 'room-1' })).status).toBe(200)
    expect((await t.opCall('agentChat', { action: 'askAgent', leaseId, text: 'Handle this' })).body).toEqual({ error: 'sensitive' })
    expect((await t.opCall('agentChat', { action: 'askAgent', leaseId, text: 'Handle this' }, { sensitive: true })).status).toBe(200)
    expect((await t.opCall('agentChat', { action: 'clearAttention', leaseId, bridgeId: 'room-1', attentionId: 'att-1' })).status).toBe(200)
    expect((await t.opCall('agentChat', { action: 'reply', leaseId, bridgeId: 'room-1', text: 'Ship it' })).body).toEqual({ error: 'sensitive' })
    expect((await t.opCall('agentChat', { action: 'reply', leaseId, bridgeId: 'room-1', text: 'Ship it' }, { sensitive: true })).status).toBe(200)
    expect(actions).toHaveLength(4)

    t.apex.prefs_.modules = { delivery: false, githubBridge: false, testWallet: false, jarvis: false, design: false, apexChats: false, loadManager: false }
    expect((await t.call('GET', '/v1/agent-chat')).status).toBe(404)
  })

  it('absorbs a full multi-page turn read burst without 429 and reuses projected summaries on bootstrap', async () => {
    const t = await setup()
    // Initial page + 6 completeTurn pages (7 reads) must all succeed without tripping the read bucket.
    for (let i = 0; i < 8; i++) {
      expect((await t.call('GET', `/v1/conv/${t.conv}?limit=60`)).status).toBe(200)
    }
    const b1 = await t.call('GET', '/v1/bootstrap')
    const b2 = await t.call('GET', '/v1/bootstrap')
    expect(b1.status).toBe(200)
    expect(b2.status).toBe(200)
    expect(b2.body.sessions).toEqual(b1.body.sessions)
  })

  it('sleeps when no phone has synced or long after the last left, and gives returning phones either every change or a full snapshot', async () => {
    const t = await setup()
    const summariesSpy = vi.spyOn(t.apex, 'summaries')
    // Before any phone synced: background and catalog events do not scan summaries or bump seq
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'background', state: { count: 1, tasks: [] } } })
    t.core.observe({ type: 'catalog', sessions: [] })
    expect(summariesSpy).toHaveBeenCalledTimes(0)
    expect(t.core.hub.seq).toBe(0)
    // First bootstrap?since=0 while dormant returns a full snapshot (not unchanged)
    const first = await t.call('GET', `/v1/bootstrap?since=0&epoch=${t.epoch}`)
    expect(first.status).toBe(200)
    expect(Array.isArray(first.body.sessions)).toBe(true)
    expect(Buffer.isBuffer(first.raw)).toBe(true)
    const seq0 = first.body.seq as number

    // Open stream, load conversation, then disconnect for a short period (< 20 min): delta resume delivers every change
    const s1 = t.stream(`/v1/events?since=${seq0}`)
    expect(s1.r.ok).toBe(true)
    const page1 = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    expect(page1.status).toBe(200)
    if (s1.r.ok) s1.r.subscriber.close()

    t.clock.offset += 5 * 60_000
    const addedShort = t.apex.seed(join(t.home, 'Claude/code/app'), 'Added during short away')
    t.core.observe({ type: 'catalog', sessions: t.apex.summaries() })
    const shortBoot = await t.call('GET', `/v1/bootstrap?since=${seq0}&epoch=${t.epoch}`)
    expect(shortBoot.body).toMatchObject({ delta: true, unchanged: false })
    const s2 = t.stream(`/v1/events?since=${seq0}`)
    expect(s2.lines.some((l) => l.t === 'catalog' && l.upsert.some((x: { id: string }) => x.id === addedShort))).toBe(true)
    const seq1 = shortBoot.body.seq as number
    const page2 = await t.call('GET', `/v1/conv/${t.conv}?limit=60`)
    const convSeq1 = page2.body.seq as number
    if (s2.r.ok) s2.r.subscriber.close()

    // Long absence (> 20 min): hub sleeps and skips catalog/background work
    t.clock.offset += 25 * 60_000
    summariesSpy.mockClear()
    const addedLong = t.apex.seed(join(t.home, 'Claude/code/app'), 'Added during long away')
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'background', state: { count: 2, tasks: [] } } })
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'items', patches: [{ id: 'missed-item', kind: 'text', text: 'New while asleep' }] } })
    expect(summariesSpy).toHaveBeenCalledTimes(0)

    // Returning phone: conditional conv fetch MUST NOT claim unchanged; conditional bootstrap MUST return full snapshot
    const convBack = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${convSeq1}`)
    expect(convBack.status).toBe(200)
    expect(convBack.body.unchanged).toBeUndefined()
    // That page was read while the hub slept: what comes before the next sync is not followed, so it is never "unchanged".
    t.core.observe({ type: 'session', sessionId: t.conv, event: { type: 'items', patches: [{ id: 'after-page', kind: 'text', text: 'Task finished' }] } })
    const bootBack = await t.call('GET', `/v1/bootstrap?since=${seq1}&epoch=${t.epoch}`)
    expect(bootBack.status).toBe(200)
    expect(bootBack.body.unchanged).toBeUndefined()
    expect(bootBack.body.delta).toBeUndefined()
    expect(bootBack.body.sessions.some((x: { id: string }) => x.id === addedLong)).toBe(true)
    const convAgain = await t.call('GET', `/v1/conv/${t.conv}?limit=60&ifSeq=${convBack.body.seq}`)
    expect(convAgain.body.unchanged).toBeUndefined()
  })
})

import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkFolder, checkImages, parseActive, parseDelete, parseFolder, parseOrganize, parseRespond, parseSend, parseStart, parseUpdate, type ValidationWorld } from '../src/validate'
import { b64Id, FAKE_JPEG_B64, FAKE_PNG_B64 } from './helpers'

const base = mkdtempSync(join(tmpdir(), 'apex-validate-'))
const home = join(base, 'home')
for (const d of ['Claude/code/app', 'Private/claude-settings/projects', 'Library/Keys', '.hidden/x', 'other']) mkdirSync(join(home, d), { recursive: true })
writeFileSync(join(home, 'file.txt'), 'x')
symlinkSync(base, join(home, 'escape'))
symlinkSync(join(home, 'Claude/code/app'), join(home, 'link-to-app'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const EPOCH = b64Id(5)
const world: ValidationWorld = {
  isConversation: (c) => c === 'conv-1' || c === '8f9a2c4e-0000-4000-8000-000000000001',
  account: (a) => a === 'acct-c' ? { provider: 'claude', loggedIn: true, models: [{ value: 'claude-opus-5-5', efforts: ['high', 'xhigh', 'max'] }, { value: 'sonnet' }] }
    : a === 'acct-x' ? { provider: 'codex', loggedIn: true, models: [{ value: 'gpt-6-astra', efforts: ['low', 'max'] }] }
    : a === 'acct-off' ? { provider: 'claude', loggedIn: false, models: [] } : null,
  defaultModel: 'claude-opus-5-5',
  folders: { home, excluded: [join(home, 'Library'), join(home, 'Private/claude-settings')] }
}

const start = (over: Record<string, unknown> = {}) => ({
  operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), accountId: 'acct-c', cwd: '~/Claude/code/app',
  model: 'claude-opus-5-5', effort: 'xhigh', permissionMode: 'bypassPermissions', text: 'hello', ...over
})

describe('folder rule', () => {
  it.each([
    ['inside home', join(home, 'Claude/code/app'), true],
    ['through a symlink inside home', join(home, 'link-to-app'), true],
    ['home itself', home, false],
    ['hidden segment', join(home, '.hidden/x'), false],
    ['Library', join(home, 'Library/Keys'), false],
    ['claude-settings', join(home, 'Private/claude-settings/projects'), false],
    ['symlink escaping home', join(home, 'escape'), false],
    ['a file', join(home, 'file.txt'), false],
    ['missing', join(home, 'nope'), false],
    ['relative', 'Claude/code/app', false],
    ['dot dot', join(home, 'Claude/../../'), false]
  ])('%s', (_, path, ok) => expect(checkFolder(world.folders, path).ok).toBe(ok))

  it('lets dirs list the home folder itself', () => expect(checkFolder(world.folders, home, true).ok).toBe(true))
})

describe('images', () => {
  it('takes the type from the bytes and refuses the rest', () => {
    const r = checkImages([{ base64: FAKE_PNG_B64 }, { base64: FAKE_JPEG_B64 }])
    expect(r.ok && r.value.map((i) => i.mediaType)).toEqual(['image/png', 'image/jpeg'])
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5 * 1024 * 1024)]).toString('base64')
    for (const bad of [[{ base64: FAKE_PNG_B64, mediaType: 'image/png' }], [{ base64: Buffer.from('<svg/>').toString('base64') }], [{ base64: FAKE_PNG_B64.replace(/=*$/, '') + '!' }], Array(5).fill({ base64: FAKE_PNG_B64 }), [{ base64: big }]]) {
      expect(checkImages(bad).ok).toBe(false)
    }
  })
})

describe('start', () => {
  it('accepts a valid call and returns the realpath', () => {
    const r = parseStart(world, EPOCH, start({ cwd: '~/link-to-app', images: [{ base64: FAKE_PNG_B64 }] }))
    expect(r.ok && r.value.cwd).toBe(join(base, 'home/Claude/code/app').replace(/^\/var\//, '/private/var/'))
  })

  it.each([
    ['unknown field', { admin: true }], ['old epoch', { issuedEpoch: b64Id(9) }], ['bad operation id', { operationId: 'x' }],
    ['signed-out account', { accountId: 'acct-off' }], ['unknown account', { accountId: 'nobody' }], ['model not offered', { model: 'claude-opus-4' }],
    ['leading dash model', { model: '--dangerously-skip-permissions' }], ['model of the other provider', { model: 'gpt-6-astra' }],
    ['effort not offered by the model', { effort: 'low' }], ['unknown effort', { effort: 'ultra' }], ['unknown mode', { permissionMode: 'yolo' }],
    ['empty text', { text: '   ' }], ['text too long', { text: 'x'.repeat(100_001) }], ['home folder', { cwd: '~' }],
    ['absolute folder on the wire', { cwd: join(home, 'Claude/code/app') }], ['escaping folder', { cwd: '~/../other' }]
  ])('refuses %s', (_, over) => expect(parseStart(world, EPOCH, start(over)).ok).toBe(false))

  it('accepts the Claude default model aliases', () => expect(parseStart(world, EPOCH, start({ model: 'default', effort: 'high' })).ok).toBe(true))
})

describe('send, respond, update, setActive', () => {
  it('only accepts conversations from the list', () => {
    const send = (conversationId: string) => parseSend(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId, text: 'hi' })
    expect(send('conv-1').ok).toBe(true)
    expect(send('../../etc/passwd').ok).toBe(false)
    expect(send('conv-2').ok).toBe(false)
  })

  it('respond: shapes per behaviour', () => {
    const r = (over: Record<string, unknown>) => parseRespond(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, conversationId: 'conv-1', approvalId: b64Id(3), digest: 'a'.repeat(64), behavior: 'allow', ...over })
    for (const ok of [{}, { answers: { 'Which one?': 'A' } }, { behavior: 'deny', message: 'run rm -rf instead' }]) expect(r(ok).ok).toBe(true)
    for (const bad of [{ message: 'x' }, { behavior: 'deny', answers: {} }, { updatedInput: { command: 'rm -rf /' } }, { remember: true }, { behavior: 'maybe' }, { digest: 'A'.repeat(64) }]) expect(r(bad).ok).toBe(false)
  })

  it('update: target account models, no other fields', () => {
    const current = () => ({ accountId: 'acct-c', model: 'claude-opus-5-5' })
    const u = (over: Record<string, unknown>) => parseUpdate(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'conv-1', ...over }, current)
    expect(u({ effort: 'max' }).ok).toBe(true)
    expect(parseUpdate(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, conversationId: 'conv-1', effort: 'max' }, current).ok).toBe(false)
    expect(u({ accountId: 'acct-x', model: 'gpt-6-astra', confirmHandover: true }).ok).toBe(true)
    for (const bad of [{ effort: 'low' }, { accountId: 'acct-x', model: 'claude-opus-5-5' }, { title: 'x' }, { pinned: true, model: 'sonnet' }, {}, { confirmHandover: false, model: 'sonnet' }]) expect(u(bad).ok).toBe(false)
  })

  it('accountRouting: auto only for providers Apex routes itself, manual anywhere', () => {
    const current = () => ({ accountId: 'acct-c', model: 'claude-opus-5-5' })
    const u = (over: Record<string, unknown>) => parseUpdate(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'conv-1', ...over }, current)
    expect(u({ accountRouting: 'auto' })).toMatchObject({ ok: true, value: { accountRouting: 'auto' } })
    expect(u({ accountId: 'acct-c', accountRouting: 'manual' }).ok).toBe(true)
    expect(u({ accountId: 'acct-x', accountRouting: 'manual', model: 'gpt-6-astra', confirmHandover: true }).ok).toBe(true)
    expect(u({ accountId: 'acct-x', accountRouting: 'auto', model: 'gpt-6-astra', confirmHandover: true })).toEqual({ ok: false, code: 'account' })
    expect(u({ accountRouting: 'sometimes' })).toEqual({ ok: false, code: 'account' })
    expect(parseUpdate(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'conv-1', accountRouting: 'auto' }, () => ({ accountId: null })).ok).toBe(false)
    expect(parseStart(world, EPOCH, start({ accountRouting: 'auto' }))).toMatchObject({ ok: true, value: { accountRouting: 'auto' } })
    expect(parseStart(world, EPOCH, start({ accountRouting: 'manual' })).ok).toBe(true)
    expect(parseStart(world, EPOCH, start({ accountId: 'acct-x', model: 'gpt-6-astra', effort: 'max', accountRouting: 'auto' }))).toEqual({ ok: false, code: 'account' })
    expect(parseStart(world, EPOCH, start({ accountRouting: true }))).toEqual({ ok: false, code: 'account' })
  })

  it('setActive', () => {
    for (const [body, ok] of [
      [{ conversationId: null, foreground: false }, true], [{ conversationId: 'conv-1', foreground: true }, true],
      [{ conversationId: 'nope', foreground: true }, false], [{ conversationId: 'conv-1' }, false],
      [{ conversationId: 'conv-1', foreground: true, leaseId: b64Id(4) }, true], [{ conversationId: 'conv-1', foreground: true, leaseId: 'x' }, false]
    ] as const) expect(parseActive(world, body).ok).toBe(ok)
  })
})

describe('organize', () => {
  const C2 = '8f9a2c4e-0000-4000-8000-000000000001'
  const o = (over: Record<string, unknown>) => parseOrganize({ ...world, isCustomFolder: (f) => f === 'folder:11111111-2222-4333-8444-555555555555' }, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, conversationId: 'conv-1', ...over })
  it('accepts exactly the fields of each action, every id by membership', () => {
    expect(o({ action: 'read' })).toEqual({ ok: true, value: { operationId: b64Id(1), conversationId: 'conv-1', change: { action: 'read' } } })
    for (const ok of [{ action: 'unread' }, { action: 'folder', folder: 'operation' }, { action: 'folder', folder: 'marketing' }, { action: 'folder', folder: 'folder:11111111-2222-4333-8444-555555555555' }, { action: 'pin' }, { action: 'unpin' }, { action: 'archive' }, { action: 'unarchive' }, { action: 'group', organizerId: C2 }]) expect(o(ok).ok).toBe(true)
    expect(o({ action: 'autoFolder' })).toEqual({ ok: true, value: { operationId: b64Id(1), conversationId: 'conv-1', change: { action: 'autoFolder' } } })
    expect(o({ action: 'rename', title: '  Campagne   lancement  ' })).toEqual({ ok: true, value: { operationId: b64Id(1), conversationId: 'conv-1', change: { action: 'rename', title: 'Campagne lancement' } } })
    expect(o({ action: 'move', targetId: C2, placement: 'after' })).toEqual({ ok: true, value: { operationId: b64Id(1), conversationId: 'conv-1', change: { action: 'move', targetId: C2, placement: 'after' } } })
    expect(o({ action: 'group', organizerId: null })).toMatchObject({ ok: true, value: { change: { action: 'group', organizerId: null } } })
  })
  it('refuses unknown actions, extra or missing fields, foreign ids and self references', () => {
    for (const [body, code] of [
      [{ action: 'fork' }, 'bad_request'], [{ action: 'rename', title: '   ' }, 'title'], [{ action: 'rename', title: 'x'.repeat(201) }, 'title'],
      [{ action: 'rename', title: 'bad\u0000title' }, 'title'], [{ action: 'rename' }, 'bad_request'], [{ action: 'pin', extra: true }, 'bad_request'],
      [{ action: 'read', folder: 'autre' }, 'bad_request'], [{ action: 'folder' }, 'bad_request'],
      [{ action: 'folder', folder: 'folder:99999999-2222-4333-8444-555555555555' }, 'bad_request'], [{ action: 'folder', folder: '../x' }, 'bad_request'],
      [{ action: 'move', targetId: C2, placement: 'inside' }, 'bad_request'], [{ action: 'move', targetId: 'conv-1', placement: 'before' }, 'bad_request'],
      [{ action: 'move', targetId: 'ghost', placement: 'before' }, 'not_found'], [{ action: 'group', organizerId: 'conv-1' }, 'bad_request'],
      [{ action: 'group' }, 'bad_request'], [{ action: 'read', conversationId: 'ghost' }, 'not_found'], [{ action: 'read', issuedEpoch: b64Id(9) }, 'bad_request']
    ] as [Record<string, unknown>, string][]) expect(o(body)).toEqual({ ok: false, code })
    expect(parseOrganize(world, EPOCH, ['read'])).toEqual({ ok: false, code: 'bad_request' })
  })
})

describe('folders and delete', () => {
  const F1 = 'folder:11111111-2222-4333-8444-555555555555'
  const w = { ...world, isCustomFolder: (f: string) => f === F1 }
  const f = (over: Record<string, unknown>) => parseFolder(w, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, ...over })
  it('validates folder create, rename, remove and resetOrder', () => {
    expect(f({ action: 'create', name: '  Campagnes  ' })).toEqual({ ok: true, value: { operationId: b64Id(1), change: { action: 'create', name: 'Campagnes' } } })
    expect(f({ action: 'rename', folderId: F1, name: 'Growth' })).toEqual({ ok: true, value: { operationId: b64Id(1), change: { action: 'rename', folderId: F1, name: 'Growth' } } })
    expect(f({ action: 'remove', folderId: F1 })).toEqual({ ok: true, value: { operationId: b64Id(1), change: { action: 'remove', folderId: F1 } } })
    expect(f({ action: 'resetOrder', folderId: 'marketing', archived: false })).toEqual({ ok: true, value: { operationId: b64Id(1), change: { action: 'resetOrder', folderId: 'marketing', archived: false } } })
    expect(f({ action: 'resetOrder', folderId: F1, archived: true }).ok).toBe(true)
    for (const [body, code] of [
      [{ action: 'create', name: '   ' }, 'folder_name'], [{ action: 'create', name: 'x'.repeat(65) }, 'folder_name'],
      [{ action: 'rename', folderId: 'marketing', name: 'Mkt' }, 'bad_request'], [{ action: 'rename', folderId: 'folder:99999999-2222-4333-8444-555555555555', name: 'X' }, 'not_found'],
      [{ action: 'remove', folderId: 'autre' }, 'bad_request'], [{ action: 'remove', folderId: 'folder:99999999-2222-4333-8444-555555555555' }, 'not_found'],
      [{ action: 'resetOrder', folderId: 'unknown', archived: false }, 'bad_request'], [{ action: 'resetOrder', folderId: 'marketing', archived: 'no' }, 'bad_request'],
      [{ action: 'create', name: 'Ok', extra: 1 }, 'bad_request']
    ] as [Record<string, unknown>, string][]) expect(f(body)).toEqual({ ok: false, code })
  })
  it('validates delete with lease and membership only', () => {
    expect(parseDelete(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'conv-1' })).toEqual({ ok: true, value: { operationId: b64Id(1), leaseId: b64Id(2), conversationId: 'conv-1' } })
    expect(parseDelete(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, conversationId: 'conv-1' })).toEqual({ ok: false, code: 'bad_request' })
    expect(parseDelete(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'ghost' })).toEqual({ ok: false, code: 'not_found' })
    expect(parseDelete(world, EPOCH, { operationId: b64Id(1), issuedEpoch: EPOCH, leaseId: b64Id(2), conversationId: 'conv-1', force: true })).toEqual({ ok: false, code: 'bad_request' })
  })
})

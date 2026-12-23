// Validation of remote calls (SECURITY.md section 8). The remote layer never hands a client object
// to Apex: it checks every field here, then builds the arguments itself. Unknown fields are refused.

import { realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { AccountRouting, Effort, ImageAttachment, PermissionMode, Provider } from '../../../src/shared/types'
import { supportsAutoRouting } from '../../../src/shared/quota'
import { BIDI_CTRL_RE, CTRL_RE, HEX64, capMap, compact, exactKeys, fromB64url, isRecord } from './protocol'
import { conversationFolderName, isConversationCategory, isCustomFolderId, type ConversationFolderId, type CustomFolderId } from '../../../src/shared/categories'

export const MODES: PermissionMode[] = ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions']
export const BASE_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const MAX_TEXT = 100_000
export const MAX_IMAGES = 4
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024
export const MAX_ANSWER = 2_000

export type Checked<T> = { ok: true; value: T } | { ok: false; code: string }
const ok = <T>(value: T): Checked<T> => ({ ok: true, value })
const bad = (code: string): { ok: false; code: string } => ({ ok: false, code })

/** What validation needs to know about Apex, through a narrow read-only view. */
export interface ValidationWorld {
  isConversation(id: string): boolean
  isProject?(id: string): boolean
  isCustomFolder?(id: string): boolean
  account(id: string): { provider: Provider; loggedIn: boolean; models: { value: string; efforts?: Effort[] }[] } | null
  defaultModel: string
  folders: FolderRule
}

export interface FolderRule {
  home: string
  /** Realpaths under which nothing may be chosen (Library, the Claude settings folder, Apex data, remote keys). */
  excluded: string[]
}

type Json = Record<string, unknown>

const isId = (v: unknown): v is string => !!fromB64url(v, 16)
const isCleanStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !CTRL_RE.test(v)

/** Validates an operation envelope (`operationId`, `issuedEpoch`, optional `leaseId`) with exact keys. */
function opBody(b: unknown, epoch: string, required: readonly string[], optional: readonly string[] = [], leased = false): Json | null {
  const req = ['operationId', 'issuedEpoch', ...(leased ? ['leaseId'] : []), ...required]
  if (!exactKeys(b, req, optional) || !isId(b.operationId) || b.issuedEpoch !== epoch) return null
  return !leased || isId(b.leaseId) ? b : null
}

/** Conversation ids come from Apex's own list: membership, never a pattern. */
function conversation(world: ValidationWorld, v: unknown): Checked<string> {
  return typeof v === 'string' && v.length > 0 && v.length <= 200 && world.isConversation(v) ? ok(v) : bad('not_found')
}

function opConv(world: ValidationWorld, epoch: string, body: unknown, required: readonly string[] = [], optional: readonly string[] = [], leased = false): Checked<{ b: Json; id: string }> {
  const b = opBody(body, epoch, ['conversationId', ...required], optional, leased)
  if (!b) return bad('bad_request')
  const c = conversation(world, b.conversationId)
  return c.ok ? ok({ b, id: c.value }) : c
}

function account(world: ValidationWorld, v: unknown) {
  const a = typeof v === 'string' ? world.account(v) : null
  return a?.loggedIn ? a : null
}

/** `auto` lets Apex pick among the provider's accounts (Claude, Google), as the Mac composer does. */
function checkRouting(world: ValidationWorld, accountId: string | null, v: unknown): boolean {
  if (v === undefined || v === 'manual') return true
  const a = accountId ? world.account(accountId) : null
  return v === 'auto' && !!a && supportsAutoRouting(a.provider)
}

/** Built-in category or existing custom folder of the Mac (membership, never a pattern alone). */
const isFolderId = (world: ValidationWorld, v: unknown): v is ConversationFolderId =>
  isConversationCategory(v) || (isCustomFolderId(v) && !!world.isCustomFolder?.(v))

/** A model offered by the target account (Claude also `default` and the Mac's default model). */
export function checkModel(world: ValidationWorld, accountId: string, model: unknown): boolean {
  const a = world.account(accountId)
  if (!a || typeof model !== 'string' || model.length > 100 || !/^[A-Za-z0-9][\w.\-[\]:]*$/.test(model)) return false
  return a.models.some((m) => m.value === model) || (a.provider === 'claude' && (model === 'default' || model === world.defaultModel))
}

export function checkEffort(world: ValidationWorld, accountId: string, model: string, effort: unknown): effort is Effort {
  const listed = world.account(accountId)?.models.find((m) => m.value === model)?.efforts
  return typeof effort === 'string' && (listed?.length ? listed : BASE_EFFORTS).includes(effort as Effort)
}

export const checkMode = (v: unknown): v is PermissionMode => typeof v === 'string' && MODES.includes(v as PermissionMode)
export const checkText = (v: unknown, allowEmpty = false): v is string => typeof v === 'string' && v.length <= MAX_TEXT && (allowEmpty || v.trim().length > 0)

const MAGIC: [string, (b: Buffer) => boolean][] = [
  ['image/jpeg', (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/png', (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))],
  ['image/gif', (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1'))],
  ['image/webp', (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP']
]

/** At most 4 images of 5 MB, strict base64; the type comes from the bytes, never from the client. */
export function checkImages(v: unknown): Checked<ImageAttachment[]> {
  if (v === undefined) return ok([])
  if (!Array.isArray(v) || v.length > MAX_IMAGES) return bad('images')
  const out: ImageAttachment[] = []
  for (const item of v) {
    if (!exactKeys(item, ['base64'])) return bad('images')
    const text = item.base64
    if (typeof text !== 'string' || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return bad('images')
    const bytes = Buffer.from(text, 'base64')
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== text) return bad('images')
    const type = MAGIC.find(([, test]) => test(bytes))?.[0]
    if (!type) return bad('images')
    out.push({ mediaType: type, base64: text })
  }
  return ok(out)
}

const realpathCache = new Map<string, { value: string; at: number }>()

function cachedRealpath(path: string, fallback = false): string {
  const now = Date.now(), hit = realpathCache.get(path)
  if (hit && now - hit.at < 30_000) return hit.value
  try {
    const value = realpathSync(path)
    realpathCache.set(path, { value, at: now })
    capMap(realpathCache, 128)
    return value
  } catch (e) {
    if (fallback) return path
    throw e
  }
}

/**
 * The folder rule (section 8): an existing directory strictly inside the home folder, compared by
 * realpath, no segment starting with a dot, outside the excluded trees. `allowHome` is for `dirs`.
 */
export function checkFolder(rule: FolderRule, v: unknown, allowHome = false): Checked<string> {
  if (typeof v !== 'string' || !isAbsolute(v) || v.length > 1024 || v.includes('\u0000')) return bad('folder')
  let real: string
  try {
    real = realpathSync(v)
    if (!statSync(real).isDirectory()) return bad('folder')
  } catch { return bad('folder') }
  const home = cachedRealpath(rule.home)
  if (real === home) return allowHome ? ok(real) : bad('folder')
  const rel = relative(home, real)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).some((s) => s.startsWith('.'))) return bad('folder')
  for (const path of rule.excluded) {
    const r = relative(cachedRealpath(path, true), real)
    if (!r || (!r.startsWith('..') && !isAbsolute(r))) return bad('folder')
  }
  return ok(real)
}

/** Folders travel as `~/<relative>` (section 8); `~` alone only where the home folder is allowed. */
export function fromWireFolder(rule: FolderRule, v: unknown, allowHome = false): Checked<string> {
  if (typeof v !== 'string' || v.length > 1024) return bad('folder')
  if (v === '~') return allowHome ? checkFolder(rule, rule.home, true) : bad('folder')
  return v.startsWith('~/') && v.length >= 3 ? checkFolder(rule, join(rule.home, v.slice(2)), allowHome) : bad('folder')
}

/** The wire form of an absolute folder inside the home folder (plain or resolved path), or null. */
export function toWireFolder(home: string, abs: string): string | null {
  const inside = (base: string) => { const rel = relative(base, abs); return rel.startsWith('..') || isAbsolute(rel) ? null : rel }
  let rel = inside(home)
  if (rel === null) try { rel = inside(cachedRealpath(home)) } catch { rel = null }
  return rel === null ? null : rel ? `~/${rel.split(sep).join('/')}` : '~'
}

// ---- method bodies ----

/** (v3.11/v3.12) The Mac sidebar's organizing gestures, from the phone: no agent prompt, no execution. */
export type OrganizeChange =
  | { action: 'read' | 'unread' | 'pin' | 'unpin' | 'pinInFolder' | 'unpinInFolder' | 'archive' | 'unarchive' | 'autoFolder' }
  | { action: 'folder'; folder: ConversationFolderId }
  | { action: 'move'; targetId: string; placement: 'before' | 'after' }
  | { action: 'group'; organizerId: string | null }
  | { action: 'rename'; title: string }

/** (v3.12) Sidebar folder management from the phone: navigation metadata only, never touches files or conversations. */
export type FolderChange =
  | { action: 'create'; name: string }
  | { action: 'rename'; folderId: CustomFolderId; name: string }
  | { action: 'remove'; folderId: CustomFolderId }
  | { action: 'resetOrder'; folderId: ConversationFolderId; archived: boolean }

/** (v3.13) Agent Chat remote actions. `reply` posts externally and requires Face ID + lease. */
export type AgentChatAction =
  | { action: 'markRead'; bridgeId?: string }
  | { action: 'refresh'; bridgeId?: string }
  | { action: 'clearAttention'; bridgeId: string; attentionId?: string; leaseId: string }
  | { action: 'askAgent'; text: string; attentionId?: string; leaseId: string }
  | { action: 'reply'; bridgeId: string; text: string; leaseId: string }

export function parseStart(world: ValidationWorld, epoch: string, body: unknown) {
  const b = opBody(body, epoch, ['accountId', 'cwd', 'model', 'effort', 'permissionMode', 'text'], ['images', 'category', 'projectId', 'accountRouting'], true)
  if (!b) return bad('bad_request')
  if (b.projectId !== undefined && (typeof b.projectId !== 'string' || !world.isProject?.(b.projectId))) return bad('bad_request')
  if (b.category !== undefined && !isFolderId(world, b.category)) return bad('bad_request')
  if (!account(world, b.accountId)) return bad('account')
  const accountId = b.accountId as string
  if (!checkRouting(world, accountId, b.accountRouting)) return bad('account')
  const folder = fromWireFolder(world.folders, b.cwd)
  if (!folder.ok) return folder
  if (!checkModel(world, accountId, b.model)) return bad('model')
  if (!checkEffort(world, accountId, b.model as string, b.effort)) return bad('effort')
  if (!checkMode(b.permissionMode)) return bad('mode')
  const images = checkImages(b.images)
  if (!images.ok) return images
  if (!checkText(b.text, images.value.length > 0)) return bad('text')
  return ok(compact({
    operationId: b.operationId as string, leaseId: b.leaseId as string, accountId, cwd: folder.value,
    model: b.model as string, effort: b.effort, permissionMode: b.permissionMode, text: b.text, images: images.value,
    category: b.category as ConversationFolderId | undefined, projectId: b.projectId as string | undefined, accountRouting: b.accountRouting as AccountRouting | undefined
  }))
}

export function parseSend(world: ValidationWorld, epoch: string, body: unknown) {
  const env = opConv(world, epoch, body, ['text'], ['images'], true)
  if (!env.ok) return env
  const { b, id } = env.value
  const images = checkImages(b.images)
  if (!images.ok) return images
  if (!checkText(b.text, images.value.length > 0)) return bad('text')
  return ok({ operationId: b.operationId as string, leaseId: b.leaseId as string, conversationId: id, text: b.text, images: images.value })
}

export function parseInterrupt(world: ValidationWorld, epoch: string, body: unknown) {
  const env = opConv(world, epoch, body)
  return env.ok ? ok({ operationId: env.value.b.operationId as string, conversationId: env.value.id }) : env
}

export function parseDelete(world: ValidationWorld, epoch: string, body: unknown) {
  const env = opConv(world, epoch, body, [], [], true)
  return env.ok ? ok({ operationId: env.value.b.operationId as string, leaseId: env.value.b.leaseId as string, conversationId: env.value.id }) : env
}

export function parseRespond(world: ValidationWorld, epoch: string, body: unknown) {
  const env = opConv(world, epoch, body, ['approvalId', 'digest', 'behavior'], ['leaseId', 'answers', 'message'])
  if (!env.ok) return env
  const { b, id } = env.value
  if (!isId(b.approvalId) || typeof b.digest !== 'string' || !HEX64.test(b.digest)) return bad('bad_request')
  if ((b.leaseId !== undefined && !isId(b.leaseId)) || (b.behavior !== 'allow' && b.behavior !== 'deny')) return bad('bad_request')
  if ((b.behavior === 'allow' && b.message !== undefined) || (b.behavior === 'deny' && b.answers !== undefined)) return bad('bad_request')
  if (b.message !== undefined && (typeof b.message !== 'string' || !b.message.trim() || b.message.length > MAX_ANSWER)) return bad('bad_request')
  let answers: Record<string, string> | undefined
  if (b.answers !== undefined) {
    if (!isRecord(b.answers)) return bad('bad_request')
    answers = {}
    for (const [k, v] of Object.entries(b.answers)) {
      if (typeof v !== 'string' || v.length > MAX_ANSWER || k.length > 2_000) return bad('bad_request')
      answers[k] = v
    }
  }
  return ok(compact({
    operationId: b.operationId as string, conversationId: id, approvalId: b.approvalId as string, digest: b.digest,
    behavior: b.behavior as 'allow' | 'deny', leaseId: b.leaseId as string | undefined, answers, message: b.message as string | undefined
  }))
}

export function parseFundingDecision(world: ValidationWorld, epoch: string, body: unknown) {
  const b = opBody(body, epoch, ['leaseId', 'conversationId', 'approvalId', 'digest', 'behavior'])
  if (!b || !conversation(world, b.conversationId).ok || !isId(b.approvalId) || typeof b.digest !== 'string' || !HEX64.test(b.digest) || (b.behavior !== 'allow' && b.behavior !== 'deny')) {
    return bad('bad_request')
  }
  return ok({ operationId: b.operationId as string, leaseId: b.leaseId, conversationId: b.conversationId as string, approvalId: b.approvalId, digest: b.digest, behavior: b.behavior as 'allow' | 'deny' })
}

export function parseUpdate(world: ValidationWorld, epoch: string, body: unknown, current: (id: string) => { accountId: string | null; model?: string }) {
  const env = opConv(world, epoch, body, [], ['accountId', 'accountRouting', 'model', 'effort', 'permissionMode', 'confirmHandover'], true)
  if (!env.ok) return env
  const { b, id } = env.value
  if (b.accountId === undefined && b.accountRouting === undefined && b.model === undefined && b.effort === undefined && b.permissionMode === undefined) return bad('bad_request')
  if (b.confirmHandover !== undefined && b.confirmHandover !== true) return bad('bad_request')
  if (b.accountId !== undefined && !account(world, b.accountId)) return bad('account')
  const now = current(id), target = (b.accountId as string | undefined) ?? now.accountId
  if (((b.model !== undefined || b.effort !== undefined) && !target) || !checkRouting(world, target, b.accountRouting)) return bad('account')
  if (b.model !== undefined && !checkModel(world, target!, b.model)) return bad('model')
  if (b.effort !== undefined && !checkEffort(world, target!, (b.model as string | undefined) ?? now.model ?? '', b.effort)) return bad('effort')
  if (b.permissionMode !== undefined && !checkMode(b.permissionMode)) return bad('mode')
  return ok(compact({
    operationId: b.operationId as string, leaseId: b.leaseId as string, conversationId: id,
    accountId: b.accountId as string | undefined, accountRouting: b.accountRouting as AccountRouting | undefined,
    model: b.model as string | undefined, effort: b.effort as Effort | undefined,
    permissionMode: b.permissionMode as PermissionMode | undefined, confirmHandover: b.confirmHandover ? true as const : undefined
  }))
}

export function parseContinue(world: ValidationWorld, epoch: string, body: unknown) {
  const env = opConv(world, epoch, body, ['accountId'], ['confirmHandover'], true)
  if (!env.ok) return env
  const { b, id } = env.value
  if (b.confirmHandover !== undefined && b.confirmHandover !== true) return bad('bad_request')
  if (!account(world, b.accountId)) return bad('account')
  return ok(compact({ operationId: b.operationId as string, leaseId: b.leaseId as string, conversationId: id, accountId: b.accountId as string, confirmHandover: b.confirmHandover ? true as const : undefined }))
}

export function parseActive(world: ValidationWorld, b: unknown) {
  if (!exactKeys(b, ['conversationId', 'foreground'], ['leaseId']) || typeof b.foreground !== 'boolean' || (b.leaseId !== undefined && !isId(b.leaseId))) return bad('bad_request')
  const leaseId = b.leaseId as string | undefined
  if (b.conversationId === null) return ok(compact({ conversationId: null as string | null, foreground: b.foreground, leaseId }))
  const c = conversation(world, b.conversationId)
  return c.ok ? ok(compact({ conversationId: c.value as string | null, foreground: b.foreground, leaseId })) : c
}

const SIMPLE_ORGANIZE = new Set<string>(['read', 'unread', 'pin', 'unpin', 'pinInFolder', 'unpinInFolder', 'archive', 'unarchive', 'autoFolder'])
const ORGANIZE_EXTRA: Record<string, readonly string[]> = { folder: ['folder'], move: ['targetId', 'placement'], group: ['organizerId'], rename: ['title'] }

function otherConversation(world: ValidationWorld, selfId: string, v: unknown): Checked<string> {
  const t = conversation(world, v)
  return !t.ok ? t : t.value === selfId ? bad('bad_request') : t
}

/** Exact fields per action; every conversation id and folder is checked by membership in Apex's own lists. */
export function parseOrganize(world: ValidationWorld, epoch: string, body: unknown) {
  const action = isRecord(body) && typeof body.action === 'string' ? body.action : ''
  const isSimple = SIMPLE_ORGANIZE.has(action)
  const extra = isSimple ? [] : ORGANIZE_EXTRA[action]
  if (!extra) return bad('bad_request')
  const env = opConv(world, epoch, body, ['action', ...extra])
  if (!env.ok) return env
  const { b, id } = env.value
  const done = (change: OrganizeChange) => ok({ operationId: b.operationId as string, conversationId: id, change })
  if (isSimple) return done({ action: action as Extract<OrganizeChange, { action: 'read' }>['action'] })
  if (action === 'rename') {
    if (typeof b.title !== 'string' || BIDI_CTRL_RE.test(b.title)) return bad('title')
    const title = b.title.trim().replace(/\s+/g, ' ').replace(/\u2014/g, '-')
    return title && title.length <= 200 ? done({ action: 'rename', title }) : bad('title')
  }
  if (action === 'folder') return isFolderId(world, b.folder) ? done({ action, folder: b.folder }) : bad('bad_request')
  if (action === 'move') {
    if (b.placement !== 'before' && b.placement !== 'after') return bad('bad_request')
    const t = otherConversation(world, id, b.targetId)
    return t.ok ? done({ action, targetId: t.value, placement: b.placement }) : t
  }
  if (b.organizerId === null) return done({ action: 'group', organizerId: null })
  const o = otherConversation(world, id, b.organizerId)
  return o.ok ? done({ action: 'group', organizerId: o.value }) : o
}

const FOLDER_EXTRA: Record<string, readonly string[]> = { create: ['name'], rename: ['folderId', 'name'], remove: ['folderId'], resetOrder: ['folderId', 'archived'] }

/** Exact fields per folder action; every existing custom folder id is checked by membership. */
export function parseFolder(world: ValidationWorld, epoch: string, body: unknown) {
  const action = isRecord(body) && typeof body.action === 'string' ? body.action : ''
  const extra = FOLDER_EXTRA[action]
  const b = extra ? opBody(body, epoch, ['action', ...extra]) : null
  if (!b) return bad('bad_request')
  const done = (change: FolderChange) => ok({ operationId: b.operationId as string, change })
  const checkName = (v: unknown): Checked<string> => { try { return ok(conversationFolderName(v)) } catch { return bad('folder_name') } }
  if (action === 'create') { const n = checkName(b.name); return n.ok ? done({ action: 'create', name: n.value }) : n }
  if (action === 'rename' || action === 'remove') {
    if (!isCustomFolderId(b.folderId)) return bad('bad_request')
    if (!world.isCustomFolder?.(b.folderId)) return bad('not_found')
    if (action === 'remove') return done({ action: 'remove', folderId: b.folderId })
    const n = checkName(b.name)
    return n.ok ? done({ action: 'rename', folderId: b.folderId, name: n.value }) : n
  }
  return typeof b.archived === 'boolean' && isFolderId(world, b.folderId) ? done({ action: 'resetOrder', folderId: b.folderId, archived: b.archived }) : bad('bad_request')
}

function checkSearchBase(b: unknown, max: number, optKey: string): { b: Json; query: string } | null {
  if (!exactKeys(b, ['query'], ['archived', optKey]) || typeof b.query !== 'string') return null
  const query = b.query.trim()
  if (!query || query.length > max || CTRL_RE.test(query) || (b.archived !== undefined && typeof b.archived !== 'boolean')) return null
  return { b, query }
}

export function parseAiSearch(body: unknown) {
  const p = checkSearchBase(body, 300, 'language')
  if (!p || (p.b.language !== undefined && p.b.language !== 'fr' && p.b.language !== 'en')) return bad('bad_request')
  return ok(compact({ query: p.query, archived: p.b.archived as boolean | undefined, language: p.b.language as 'fr' | 'en' | undefined }))
}

export function parseTextSearch(body: unknown) {
  const p = checkSearchBase(body, 200, 'cursor')
  if (!p || (p.b.cursor !== undefined && (typeof p.b.cursor !== 'string' || !/^\d{1,6}$/.test(p.b.cursor)))) return bad('bad_request')
  return ok(compact({ query: p.query, archived: p.b.archived as boolean | undefined, cursor: p.b.cursor as string | undefined }))
}

const AGENT_CHAT_SPEC: Record<string, { req: readonly string[]; opt?: readonly string[]; leased?: boolean }> = {
  markRead: { req: ['action'], opt: ['bridgeId'] },
  refresh: { req: ['action'], opt: ['bridgeId'] },
  clearAttention: { req: ['action', 'bridgeId'], opt: ['attentionId'], leased: true },
  askAgent: { req: ['action', 'text'], opt: ['attentionId'], leased: true },
  reply: { req: ['action', 'bridgeId', 'text'], leased: true }
}

export function parseAgentChat(epoch: string, body: unknown) {
  const action = isRecord(body) && typeof body.action === 'string' ? body.action : ''
  const spec = AGENT_CHAT_SPEC[action]
  const b = spec ? opBody(body, epoch, spec.req, spec.opt ?? [], !!spec.leased) : null
  if (!b || (b.bridgeId !== undefined && !isCleanStr(b.bridgeId, 64)) || (b.attentionId !== undefined && !isCleanStr(b.attentionId, 40))) return bad('bad_request')
  if ((action === 'askAgent' || action === 'reply') && (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 24_000)) return bad('text')
  const change = compact({
    action, bridgeId: b.bridgeId as string | undefined, attentionId: b.attentionId as string | undefined,
    text: b.text as string | undefined, leaseId: b.leaseId as string | undefined
  }) as AgentChatAction
  return ok({ operationId: b.operationId as string, change })
}

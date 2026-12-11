// Conversation-scoped, read-only media capabilities. No request ever supplies a filesystem path.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { imageSize } from 'image-size'
import { fileReferences, localFileTarget } from '../../../src/shared/localFiles'
import { BIDI_CTRL_RE, capMap } from './protocol'

export const MEDIA_CHUNK = 1024 * 1024
export const MEDIA_PREVIEW_MAX = 8 * 1024 * 1024
const MEDIA_PREVIEW_INPUT_MAX = 32 * 1024 * 1024
const MEDIA_PREVIEW_CACHE_MAX = 32 * 1024 * 1024
const ROOT_CACHE_MS = 30_000
type MediaKind = 'image' | 'video' | 'audio' | 'document'

export interface MediaDescriptor {
  id: string; name: string; kind: MediaKind; mediaType: string; size: number
  width?: number; height?: number; available: boolean; reason?: 'too_large'
}
interface Entry { device: string; conversation: string; path: string; size: number; mtime: number; dev: number; ino: number; descriptor: MediaDescriptor }
export interface MediaOptions {
  home: string; excluded: string[]; temporary?: string; importedRoot?: string
  preview?: (data: Buffer, maxSide: number) => Promise<{ data: Buffer; type: string } | null>
}

const M = 1024 * 1024
const mkTypes = (kind: MediaKind, max: number, map: Record<string, string>) =>
  Object.entries(map).map(([ext, type]) => [ext, { kind, type, max }] as const)
const TYPES: Record<string, { kind: MediaKind; type: string; max: number }> = Object.fromEntries([
  ...mkTypes('image', 32 * M, { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' }),
  ...mkTypes('video', 512 * M, { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' }),
  ...mkTypes('audio', 512 * M, { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg' }),
  ...mkTypes('document', 50 * M, {
    pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', rtf: 'application/rtf'
  })
])

/** Same explicit forms as the Mac's previews; fenced code and HTML are not file grants. */
export function conversationMediaReferences(text: string, cwd: string): string[] {
  const lines: string[] = []
  let fence: { char: string; length: number } | undefined
  let html: string | undefined
  for (const line of text.slice(0, 200_000).split(/\r?\n/)) {
    if (html) { if (html === '!--' ? line.includes('-->') : new RegExp(`</${html}\\s*>`, 'i').test(line)) html = undefined; continue }
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark) { if (!fence) fence = { char: mark[0], length: mark.length }; else if (mark[0] === fence.char && mark.length >= fence.length) fence = undefined; continue }
    if (!fence) {
      if (/^\s*<!--/.test(line)) { if (!line.includes('-->')) html = '!--'; continue }
      const tag = /^\s*<([a-z][\w-]*)(?:\s|>)/i.exec(line)?.[1]
      if (tag) {
        if (!/\/\s*>\s*$/.test(line) && !['img', 'br', 'hr', 'input', 'meta', 'link', 'source'].includes(tag.toLowerCase()) && !new RegExp(`</${tag}\\s*>`, 'i').test(line)) html = tag
        continue
      }
      if (!/^\s*<(?:[a-z][\w-]*(?:\s|>)|!|\/)/i.test(line)) lines.push(line)
    }
  }
  const source = lines.join('\n'), result = new Set<string>()
  const add = (value: string) => {
    let path = localFileTarget(value, cwd, 'link')
    if (!path) return
    try { if (/^file:/i.test(path)) { const u = new URL(path); u.hash = ''; u.search = ''; path = fileURLToPath(u) } } catch { return }
    path = path.replace(/:\d+(?::\d+)?$/, '')
    if (TYPES[extname(path).slice(1).toLowerCase()] && result.size < 32) result.add(path)
  }
  // Angle destinations support spaces. Ordinary destinations support escaped/balanced parentheses.
  for (const m of source.matchAll(/!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|(?:\\.|[^()\s]|\([^()\n]*\))+)(?:\s+["'][^\n]*["'])?\s*\)/g)) {
    add(m[1].startsWith('<') ? m[1].slice(1, -1) : m[1].replace(/\\([() ])/g, '$1'))
  }
  for (const m of source.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) add(m[1])
  for (const ref of fileReferences(source.replace(/`[^`\n]*`/g, '').replace(/!?\[[^\]\n]*\]\([^\n]*?\)/g, ''))) add(ref.value)
  for (const m of source.matchAll(/<(file:[^>\n]+)>/g)) add(m[1])
  return [...result]
}

const inside = (root: string, path: string) => path.startsWith(root + sep)
const sameStat = (info: { size: number; mtimeMs: number; dev: number; ino: number }, e: Entry) =>
  info.size === e.size && info.mtimeMs === e.mtime && info.dev === e.dev && info.ino === e.ino
const nameOf = (path: string) => basename(path).replace(new RegExp(BIDI_CTRL_RE.source, 'g'), '').slice(0, 180)
const entryKey = (device: string, conversation: string, path: string) => `${device}\0${conversation}\0${path}`

function validNonImageHeader(type: { kind: MediaKind; type: string }, h: Buffer): boolean {
  if (type.kind === 'video' || type.type === 'audio/mp4') {
    return type.type === 'video/webm' ? h.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) : ['ftyp', 'moov', 'mdat', 'wide'].includes(h.toString('ascii', 4, 8))
  }
  if (type.type === 'application/pdf') return h.toString('ascii', 0, 5) === '%PDF-'
  if (type.type.includes('openxmlformats')) return h.toString('ascii', 0, 2) === 'PK'
  if (type.type === 'audio/wav') return h.toString('ascii', 0, 4) === 'RIFF' && h.toString('ascii', 8, 12) === 'WAVE'
  if (type.type === 'audio/ogg') return h.toString('ascii', 0, 4) === 'OggS'
  if (type.type === 'audio/mpeg' || type.type === 'audio/aac') return h.toString('ascii', 0, 3) === 'ID3' || (h[0] === 0xff && (h[1] & 0xe0) === 0xe0)
  return !(type.type.startsWith('text/') && h.includes(0))
}

export class MediaReadError extends Error {
  constructor(readonly code: 'not_found' | 'changed' | 'too_large' | 'bad_request') { super(code) }
}

export class ConversationMedia {
  private entries = new Map<string, Entry>()
  private byKey = new Map<string, string>()
  private previewCache = new Map<string, { data: Buffer; type: string }>()
  private previewBytes = 0
  private rootsCache: { at: number; home: string; temporary: string; importedRoot?: string; excluded: string[] } | null = null
  private generation = 0

  constructor(private options: MediaOptions) {}

  clear(): void { this.generation++; this.entries.clear(); this.byKey.clear(); this.previewCache.clear(); this.previewBytes = 0 }

  endDevice(device: string): void {
    for (const [id, e] of this.entries) if (e.device === device) { this.entries.delete(id); this.byKey.delete(entryKey(e.device, e.conversation, e.path)) }
  }

  private async resolvedRoots() {
    const now = Date.now()
    if (this.rootsCache && now - this.rootsCache.at < ROOT_CACHE_MS) return this.rootsCache
    const [home, temporary, importedRoot, excluded] = await Promise.all([
      realpath(this.options.home),
      realpath(this.options.temporary ?? tmpdir()),
      this.options.importedRoot ? realpath(this.options.importedRoot).catch(() => undefined) : Promise.resolve(undefined),
      Promise.all(this.options.excluded.map((p) => realpath(p).catch(() => resolve(p))))
    ])
    return (this.rootsCache = { at: now, home, temporary, importedRoot, excluded })
  }

  async list(device: string, conversation: string, text: string, cwd: string, attachedPaths: string[] = []): Promise<MediaDescriptor[]> {
    const generation = this.generation, refs = conversationMediaReferences(text, cwd), out: MediaDescriptor[] = []
    const seenPaths = new Set<string>(), trusted = new Set(attachedPaths.slice(0, 8))
    for (const source of [...refs, ...trusted]) {
      if (out.length >= 8) break
      try {
        const entry = await this.describe(source, trusted.has(source), cwd)
        if (generation !== this.generation) throw new MediaReadError('changed')
        if (seenPaths.has(entry.path)) continue
        seenPaths.add(entry.path)
        const key = entryKey(device, conversation, entry.path)
        const existingId = this.byKey.get(key)
        const existing = existingId ? this.entries.get(existingId) : undefined
        const reused = existing && sameStat({ size: entry.size, mtimeMs: entry.mtime, dev: entry.dev, ino: entry.ino }, existing) ? existing : undefined
        const id = reused?.descriptor.id ?? randomBytes(16).toString('base64url')
        const descriptor = { ...entry.descriptor, id }
        if (existingId && !reused) this.entries.delete(existingId)
        this.entries.delete(id)
        this.entries.set(id, reused ?? { ...entry, device, conversation, descriptor })
        this.byKey.set(key, id)
        capMap(this.entries, 2000, (oldId, old) => {
          const k = entryKey(old.device, old.conversation, old.path)
          if (this.byKey.get(k) === oldId) this.byKey.delete(k)
        })
        out.push(descriptor)
      } catch { if (generation !== this.generation) throw new MediaReadError('changed') }
    }
    return out
  }

  private async describe(source: string, imported: boolean, cwd?: string): Promise<Omit<Entry, 'device' | 'conversation'>> {
    let candidate = source.startsWith('~/') ? resolve(this.options.home, source.slice(2)) : source
    if (!isAbsolute(candidate) || candidate.includes('\0')) throw new MediaReadError('not_found')
    candidate = await realpath(candidate)
    const { home, temporary, importedRoot, excluded } = await this.resolvedRoots()
    if (!(imported && importedRoot && inside(importedRoot, candidate))) {
      const root = inside(home, candidate) ? home : inside(temporary, candidate) ? temporary : undefined
      if (!root || relative(root, candidate).split(sep).some((part) => part.startsWith('.'))) throw new MediaReadError('not_found')
      // Only the conversation's own working folder (and the temporary output folder), never the rest of the home.
      const folder = cwd && isAbsolute(cwd) ? await realpath(cwd).catch(() => undefined) : undefined
      if (!inside(temporary, candidate) && !(folder && (inside(home, folder) || folder === home) && inside(folder, candidate))) throw new MediaReadError('not_found')
      if (excluded.some((p) => candidate === p || inside(p, candidate))) throw new MediaReadError('not_found')
    }
    const type = TYPES[extname(candidate).slice(1).toLowerCase()]
    if (!type) throw new MediaReadError('not_found')
    const file = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.uid !== process.getuid?.() || info.size <= 0) throw new MediaReadError('not_found')
      let header = Buffer.alloc(Math.min(info.size, 16 * 1024))
      await file.read(header, 0, header.length, 0)
      let dimensions: { width?: number; height?: number } = {}
      if (type.kind === 'image') {
        let image: ReturnType<typeof imageSize>
        try { image = imageSize(header) } catch {
          if (info.size <= header.length) throw new MediaReadError('not_found')
          header = Buffer.alloc(Math.min(info.size, 512 * 1024))
          await file.read(header, 0, header.length, 0)
          image = imageSize(header)
        }
        const expected = type.type === 'image/jpeg' ? ['jpg'] : type.type === 'image/avif' ? ['avif', 'heif'] : [type.type.slice(6)]
        if (!expected.includes(image.type ?? '') || !image.width || !image.height || image.width > 16000 || image.height > 16000 || image.width * image.height > 32_000_000) throw new MediaReadError('not_found')
        dimensions = { width: image.width, height: image.height }
      } else if (!validNonImageHeader(type, header)) {
        throw new MediaReadError('not_found')
      }
      const available = info.size <= type.max
      return {
        path: candidate, size: info.size, mtime: info.mtimeMs, dev: info.dev, ino: info.ino,
        descriptor: { id: '', name: nameOf(candidate), kind: type.kind, mediaType: type.type, size: info.size, ...dimensions, available, ...(!available ? { reason: 'too_large' as const } : {}) }
      }
    } finally { await file.close() }
  }

  async read(device: string, conversation: string, id: string, offset: number, length: number, preview = false): Promise<{ data: Buffer; type: string; size: number; offset: number }> {
    const entry = this.entries.get(id), generation = this.generation
    if (!entry || entry.device !== device || entry.conversation !== conversation) throw new MediaReadError('not_found')
    if (!entry.descriptor.available) throw new MediaReadError('too_large')
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= entry.size || !Number.isInteger(length) || length < 1 || length > MEDIA_CHUNK) throw new MediaReadError('bad_request')
    const file = await open(entry.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw new MediaReadError('changed') })
    const verifyUnchanged = async () => {
      if (generation !== this.generation || this.entries.get(id) !== entry || !sameStat(await file.stat(), entry)) throw new MediaReadError('changed')
    }
    try {
      const info = await file.stat()
      if (!info.isFile() || !sameStat(info, entry)) throw new MediaReadError('changed')
      let data: Buffer, type = entry.descriptor.mediaType
      if (preview) {
        if (entry.descriptor.kind !== 'image') throw new MediaReadError('not_found')
        if (entry.size > MEDIA_PREVIEW_INPUT_MAX) throw new MediaReadError('too_large')
        const cacheKey = `${entry.dev}:${entry.ino}:${entry.mtime}:${entry.size}`
        const cached = this.previewCache.get(cacheKey)
        if (cached) {
          this.previewCache.delete(cacheKey)
          this.previewCache.set(cacheKey, cached)
          await verifyUnchanged()
          return { data: cached.data, type: cached.type, size: entry.size, offset }
        }
        // Fixed allocation with one sentinel byte: EOF growth cannot allocate an unbounded input.
        const input = Buffer.alloc(entry.size + 1)
        let count = 0
        while (count < input.length) {
          const part = await file.read(input, count, input.length - count, count)
          if (!part.bytesRead) break
          count += part.bytesRead
        }
        if (count !== entry.size) throw new MediaReadError('changed')
        await verifyUnchanged()
        data = input.subarray(0, count)
        const dim = imageSize(data)
        if (!dim.width || !dim.height || dim.width !== entry.descriptor.width || dim.height !== entry.descriptor.height || dim.width * dim.height > 32_000_000) throw new MediaReadError('changed')
        if (this.options.preview) {
          const image = await this.options.preview(data, 2048)
          if (!image) throw new MediaReadError('not_found')
          data = image.data; type = image.type
        }
        if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(type) || data.length > MEDIA_PREVIEW_MAX) throw new MediaReadError('not_found')
        if (data.length <= MEDIA_PREVIEW_CACHE_MAX && generation === this.generation) {
          this.previewCache.set(cacheKey, { data, type })
          this.previewBytes += data.length
          while (this.previewBytes > MEDIA_PREVIEW_CACHE_MAX && this.previewCache.size > 0) {
            const oldKey = this.previewCache.keys().next().value!
            this.previewBytes -= this.previewCache.get(oldKey)!.data.length
            this.previewCache.delete(oldKey)
          }
        }
      } else {
        data = Buffer.alloc(Math.min(length, entry.size - offset))
        if ((await file.read(data, 0, data.length, offset)).bytesRead !== data.length) throw new MediaReadError('changed')
      }
      await verifyUnchanged()
      return { data, type, size: entry.size, offset }
    } finally { await file.close() }
  }
}

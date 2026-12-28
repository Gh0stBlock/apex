// Private content-addressed images. Only opaque app URLs, not image bytes, enter the UI timeline.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync, type Stats } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomicFile'
import { imageSize } from 'image-size'
import type { ImageAttachment, ItemPatch, MessageImage } from '../shared/types'

const MAX_BYTES = 5 * 1024 * 1024
const TYPES: Record<string, string> = {png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp'}
function dimensions(bytes: Buffer) {
  const size = imageSize(bytes), mediaType = TYPES[size.type ?? '']
  if (!mediaType || !size.width || !size.height || size.width > 12000 || size.height > 12000 || size.width * size.height > 16000000) throw new Error('Format ou dimensions d’image non pris en charge.')
  return {mediaType, width: size.width, height: size.height}
}

function decode(image: ImageAttachment): {bytes: Buffer; mediaType: string; width: number; height: number} {
  if (!image || typeof image.base64 !== 'string' || typeof image.mediaType !== 'string' || image.base64.length > Math.ceil(MAX_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.base64)) throw new Error('Image invalide ou supérieure à 5 Mo.')
  const bytes = Buffer.from(image.base64, 'base64')
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== image.base64) throw new Error('Données image invalides.')
  const size = dimensions(bytes)
  if (size.mediaType !== image.mediaType) throw new Error('Le format de l’image ne correspond pas à son contenu.')
  return {bytes, ...size}
}

export function validateImages(value: unknown): ImageAttachment[] {
  if (!Array.isArray(value) || value.length > 8) throw new Error('Huit images maximum par message.')
  let total = 0
  for (const image of value) { total += decode(image).bytes.length; if (total > 20 * 1024 * 1024) throw new Error('Les images dépassent 20 Mo au total.') }
  return value
}

const MAX_MANIFEST_CACHE = 2048

export class ImageStore {
  private directory: string
  private manifestFiles: Set<string> | null = null
  private manifestJson = new Map<string, string>()
  constructor(root: string) { this.directory = join(root, 'images') }
  private prepare(): void {
    mkdirSync(this.directory, {recursive: true, mode: 0o700})
    if (!lstatSync(this.directory).isDirectory() || lstatSync(this.directory).isSymbolicLink()) throw new Error('Répertoire d’images invalide')
  }
  private manifestName(id: string): string { return `message-${createHash('sha256').update(id).digest('hex')}.json` }
  private knownManifests(): Set<string> {
    if (this.manifestFiles) return this.manifestFiles
    const names = new Set<string>()
    try {
      for (const name of readdirSync(this.directory)) if (name.startsWith('message-') && name.endsWith('.json')) names.add(name)
    } catch { /* directory does not exist yet */ }
    return (this.manifestFiles = names)
  }
  private cacheManifest(name: string, serialized: string): void {
    this.manifestJson.delete(name)
    this.manifestJson.set(name, serialized)
    if (this.manifestJson.size > MAX_MANIFEST_CACHE) this.manifestJson.delete(this.manifestJson.keys().next().value!)
  }

  put(image: ImageAttachment): MessageImage {
    const data = decode(image), id = createHash('sha256').update(data.bytes).digest('hex')
    this.prepare()
    const file = join(this.directory, id)
    if (!existsSync(file)) {
      try { writeFileSync(file, data.bytes, {flag: 'wx', mode: 0o600}) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    return {url: `apex-image://local/${id}`, width: data.width, height: data.height}
  }

  native = (block: any): MessageImage | undefined => {
    try {
      if (block?.source?.type === 'base64') return this.put({mediaType: block.source.media_type, base64: block.source.data})
      const url = block?.url ?? block?.image_url
      const match = typeof url === 'string' ? url.match(/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=]+)$/) : null
      return match ? this.put({mediaType: match[1], base64: match[2]}) : undefined
    } catch { return undefined } // An unavailable historical image must not hide its conversation.
  }

  forMessage(id: string, images: ImageAttachment[]): MessageImage[] {
    const refs = images.map((image) => this.put(image))
    if (refs.length) this.remember(id, refs)
    return refs
  }
  private remember(id: string, refs: MessageImage[]): void {
    const name = this.manifestName(id), serialized = JSON.stringify(refs), known = this.knownManifests()
    if (known.has(name) && this.manifestJson.get(name) === serialized) return
    this.prepare()
    const file = join(this.directory, name)
    if (known.has(name)) {
      try {
        const stat = lstatSync(file)
        if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 8192 && readFileSync(file, 'utf8') === serialized) {
          this.cacheManifest(name, serialized)
          return
        }
      } catch { /* rewrite below */ }
    }
    writeJsonAtomic(file, refs)
    known.add(name)
    this.cacheManifest(name, serialized)
  }
  enrich(patches: ItemPatch[]): ItemPatch[] {
    const known = this.knownManifests()
    for (const patch of patches) if (patch.kind === 'user') {
      if (typeof patch.id !== 'string' || patch.id.length > 512) continue
      if (Array.isArray(patch.attachments) && patch.attachments.length) {
        try { this.remember(patch.id, patch.attachments as MessageImage[]) } catch { /* preview caching cannot hide an existing transcript */ }
      }
      else if (known.size > 0) {
        const name = this.manifestName(patch.id)
        if (!known.has(name)) continue
        try {
          const file = join(this.directory, name), stat = lstatSync(file)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) continue
          const raw = readFileSync(file, 'utf8')
          const refs = JSON.parse(raw)
          if (Array.isArray(refs)) {
            this.cacheManifest(name, raw)
            patch.attachments = refs.filter((ref) => /^apex-image:\/\/local\/[a-f0-9]{64}$/.test(ref?.url) && Number.isInteger(ref.width) && Number.isInteger(ref.height) && ref.width > 0 && ref.height > 0).slice(0, 8)
            if ((patch.attachments as MessageImage[]).length) patch.images ??= (patch.attachments as MessageImage[]).length
          }
        } catch { /* no local preview for this historical message */ }
      }
    }
    return patches
  }
  read(url: string): {bytes: Buffer; mediaType: string} {
    const {file, hash} = this.located(url)
    this.checked(lstatSync(file))
    return this.verified(readFileSync(file), hash)
  }
  /** read() without blocking the main process: the apex-image protocol serves every preview through it. */
  async load(url: string): Promise<{bytes: Buffer; mediaType: string}> {
    const {file, hash} = this.located(url)
    this.checked(await lstat(file))
    return this.verified(await readFile(file), hash)
  }
  private located(url: string): {file: string; hash: string} {
    const match = url.match(/^apex-image:\/\/local\/([a-f0-9]{64})$/)
    if (!match) throw new Error('Image inconnue')
    return {file: join(this.directory, match[1]), hash: match[1]}
  }
  private checked(stat: Stats): void {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_BYTES) throw new Error('Image invalide')
  }
  private verified(bytes: Buffer, hash: string): {bytes: Buffer; mediaType: string} {
    if (createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('Image altérée')
    return {bytes, mediaType: dimensions(bytes).mediaType}
  }
}

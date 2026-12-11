import type { ImageAttachment } from '../../shared/types'

export interface LocalImagePreview {
  url: string
  width?: number
  height?: number
}

const ALLOWED_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_MESSAGES = 16
const MAX_DIMENSIONS = 32

const previews = new Map<string, (LocalImagePreview | undefined)[]>()
const dimensions = new Map<string, { width: number; height: number }>()

function parseHeaderDimensions(mediaType: string, base64: string): { width: number; height: number } | undefined {
  if (typeof globalThis.atob !== 'function' || base64.length < 32) return undefined
  try {
    const raw = globalThis.atob(base64.slice(0, 36))
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
    if (
      mediaType === 'image/png' &&
      bytes.length >= 24 &&
      bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    ) {
      const width = ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0
      const height = ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0
      if (width > 0 && height > 0 && width <= 12000 && height <= 12000) return { width, height }
    }
    if (
      mediaType === 'image/gif' &&
      bytes.length >= 10 &&
      bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
    ) {
      const width = bytes[6] | (bytes[7] << 8)
      const height = bytes[8] | (bytes[9] << 8)
      if (width > 0 && height > 0 && width <= 12000 && height <= 12000) return { width, height }
    }
  } catch {
    return undefined
  }
  return undefined
}

export function rememberImageDimensions(url: string, width: number, height: number): void {
  if (!url.startsWith('data:image/') || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
  dimensions.delete(url)
  dimensions.set(url, { width: Math.round(width), height: Math.round(height) })
  while (dimensions.size > MAX_DIMENSIONS) dimensions.delete(dimensions.keys().next().value!)
}

export function rememberSentImagePreviews(messageId: string, images: readonly ImageAttachment[]): void {
  if (!messageId || !images.length) return
  const entries: (LocalImagePreview | undefined)[] = []
  for (const image of images) {
    if (!ALLOWED_MEDIA_TYPES.has(image.mediaType) || !image.base64) continue
    const url = `data:${image.mediaType};base64,${image.base64}`
    const size = dimensions.get(url) ?? parseHeaderDimensions(image.mediaType, image.base64)
    entries.push(size ? { url, width: size.width, height: size.height } : { url })
  }
  if (!entries.length) return
  previews.delete(messageId)
  previews.set(messageId, entries)
  while (previews.size > MAX_MESSAGES) previews.delete(previews.keys().next().value!)
}

export function getSentImagePreviews(messageId: string): readonly (LocalImagePreview | undefined)[] | undefined {
  return previews.get(messageId)
}

export function clearSentImagePreviews(messageId: string): void {
  previews.delete(messageId)
}

export function clearSentImagePreviewAt(messageId: string, index: number): void {
  const entries = previews.get(messageId)
  if (!entries || index < 0 || index >= entries.length) return
  entries[index] = undefined
  if (entries.every((entry) => !entry)) previews.delete(messageId)
}

// Wire format shared by the Mac and the iPhone (SECURITY.md sections 5 and 6): encodings, signed
// strings, request targets and headers. Everything here is pure and strict: one accepted encoding
// per value, so the two sides can never disagree on what was signed.

import { createHash } from 'node:crypto'

export const PROTOCOL_VERSION = 1
export const PORT = 47390
export const HEX64 = /^[0-9a-f]{64}$/
export const UUID_RE = /^[a-f\d-]{36}$/i
export const MODEL_ID_RE = /^[\w.:[\]-]{1,100}$/
export const CTRL_RE = /[\u0000-\u001f\u007f]/
export const BIDI_CTRL_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/

export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** True when `body` is a plain object containing every required key and only required/optional keys. */
export function exactKeys(body: unknown, required: readonly string[], optional: readonly string[] = []): body is Record<string, unknown> {
  if (!isRecord(body)) return false
  const keys = Object.keys(body)
  return required.every((k) => keys.includes(k)) && keys.every((k) => required.includes(k) || optional.includes(k))
}

/** Parses an unsigned decimal integer with at most `maxDigits` digits, or null. */
export function parseUInt(v: string | undefined, maxDigits: number): number | null {
  return v !== undefined && v.length > 0 && v.length <= maxDigits && /^\d+$/.test(v) ? Number(v) : null
}

/** Returns a shallow copy with `undefined` values omitted (preserves exact wire allowlists). */
export function compact<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v
  return out as T
}

/** Evicts oldest entries (insertion order) while `map.size > max`. */
export function capMap<K, V>(map: Map<K, V>, max: number, onEvict?: (k: K, v: V) => void): void {
  while (map.size > max) {
    const k = map.keys().next().value!
    const v = map.get(k)!
    map.delete(k)
    onEvict?.(k, v)
  }
}

export type SignedPrefix = 'APEX-REQ-1' | 'APEX-SENS-1' | 'APEX-PAIR-STATUS-1'

/** The clocks the protocol depends on, injectable for tests. `mono` never jumps (may pause in sleep). */
export interface Clock {
  wall(): number
  mono(): number
}
export const systemClock: Clock = { wall: () => Date.now(), mono: () => performance.now() }

const B64URL = /^[A-Za-z0-9_-]+$/

export function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url')
}

/** Canonical unpadded base64url of exactly `length` bytes (when given), or null. */
export function fromB64url(text: unknown, length?: number): Buffer | null {
  if (typeof text !== 'string' || !text || !B64URL.test(text)) return null
  const bytes = Buffer.from(text, 'base64url')
  if (length !== undefined && bytes.length !== length) return null
  return bytes.toString('base64url') === text ? bytes : null
}

export function sha256hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

export interface SignedFields {
  pin: string
  epoch: string
  deviceId: string
  method: string
  target: string
  bodySha256: string
  time: string
  nonce: string
}

/** The exact string a request signature covers (section 6). */
export function signedString(prefix: SignedPrefix, f: SignedFields): string {
  return [prefix, f.pin, f.epoch, f.deviceId, f.method, f.target, f.bodySha256, f.time, f.nonce].join('\n')
}

export function pairMacString(body: Uint8Array): string {
  return `APEX-PAIR-1\n${sha256hex(body)}`
}

// ---- request target ----

export interface Target {
  /** Decoded path segments after `/v1/`, e.g. ['conv', '<id>', 'item', '<handle>']. */
  segments: string[]
  query: Map<string, string>
}

const PATH_CHARS = /^[A-Za-z0-9\-._~%!$&'()*+,;=:@]*$/
/** Query values may also carry `/` and `?` (RFC 3986), e.g. `dirs?path=~/Claude`. */
const QUERY_CHARS = /^[A-Za-z0-9\-._~%!$'()*+,;:@/?]*$/

function decodeOnce(part: string): string | null {
  if (/%(?![0-9A-Fa-f]{2})/.test(part)) return null
  try {
    return decodeURIComponent(part)
  } catch {
    return null
  }
}

/**
 * Parses the raw request target (Node `req.url`, never decoded or normalized before). Refuses
 * anything outside `/v1/`, dot segments, empty segments, encoded slashes or backslashes, malformed
 * escapes, fragments and duplicate query parameters.
 */
export function parseTarget(raw: string): Target | null {
  if (typeof raw !== 'string' || raw.length > 2048 || !raw.startsWith('/v1/') || raw.includes('#') || raw.includes('\\')) return null
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const search = q === -1 ? '' : raw.slice(q + 1)
  const segments: string[] = []
  for (const part of path.slice(4).split('/')) {
    if (!part || !PATH_CHARS.test(part) || /%2f|%5c/i.test(part)) return null
    const value = decodeOnce(part)
    if (value === null || value === '.' || value === '..' || /[\u0000-\u001f\u007f/\\]/.test(value)) return null
    segments.push(value)
  }
  const query = new Map<string, string>()
  if (q !== -1) {
    if (!search) return null
    for (const pair of search.split('&')) {
      const eq = pair.indexOf('=')
      if (eq <= 0 || !QUERY_CHARS.test(pair.slice(0, eq)) || !QUERY_CHARS.test(pair.slice(eq + 1))) return null
      const key = decodeOnce(pair.slice(0, eq))
      const value = decodeOnce(pair.slice(eq + 1))
      if (key === null || value === null || query.has(key) || /[\u0000-\u001f\u007f]/.test(key + value)) return null
      query.set(key, value)
    }
  }
  return { segments, query }
}

// ---- headers ----

export const AUTH_HEADERS = ['x-apex-device', 'x-apex-epoch', 'x-apex-time', 'x-apex-nonce', 'x-apex-body-sha256', 'x-apex-sig', 'x-apex-sig-sens'] as const

/**
 * Reads headers from Node's `rawHeaders` (name, value, name, value...), refusing any listed header
 * present more than once and any value with control characters or surrounding spaces.
 * Returns null when a rule is broken.
 */
export function singleHeaders(rawHeaders: string[], names: readonly string[]): Map<string, string> | null {
  const wanted = new Set(names)
  const out = new Map<string, string>()
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase()
    if (!wanted.has(name)) continue
    const value = rawHeaders[i + 1]
    if (out.has(name) || value !== value.trim() || /[\u0000-\u001f\u007f]/.test(value)) return null
    out.set(name, value)
  }
  return out
}

export interface AuthHeaders {
  deviceId: string
  epoch: string
  time: string
  nonce: string
  bodySha256: string
  sig: Buffer
  sigSens: Buffer | null
}

const DER_SIG = (b: Buffer | null): Buffer | null => (b && b.length >= 8 && b.length <= 72 && b[0] === 0x30 ? b : null)

/** Validates the section 6 headers (format only). */
export function parseAuthHeaders(h: Map<string, string>): AuthHeaders | null {
  const [deviceId, epoch, time, nonce, bodySha256] = ['x-apex-device', 'x-apex-epoch', 'x-apex-time', 'x-apex-nonce', 'x-apex-body-sha256'].map((k) => h.get(k) ?? '')
  if (!fromB64url(deviceId, 16) || !fromB64url(epoch, 16) || !fromB64url(nonce, 16)) return null
  if (!/^[1-9]\d{0,12}$/.test(time) || !HEX64.test(bodySha256)) return null
  const sig = DER_SIG(fromB64url(h.get('x-apex-sig')))
  const sensText = h.get('x-apex-sig-sens')
  const sigSens = sensText === undefined ? null : DER_SIG(fromB64url(sensText))
  return sig && (sensText === undefined || sigSens) ? { deviceId, epoch, time, nonce, bodySha256, sig, sigSens } : null
}

/** Device names: single line, at most 64 characters, no control or bidirectional formatting. */
export function validDeviceName(name: unknown): name is string {
  return typeof name === 'string' && name.trim() === name && name.length >= 1 && name.length <= 64
    && !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/.test(name)
}

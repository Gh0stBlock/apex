// Paired devices (SECURITY.md sections 4, 5 and 12): public keys only, bound to the Mac's pin and
// to a Tailscale node. Stored in a private file, written atomically.

import { randomBytes, type KeyObject } from 'node:crypto'
import { importDeviceKey } from './keys'
import { fromB64url, validDeviceName } from './protocol'
import { readPrivateFile, writePrivateFile } from './files'

export interface DeviceRecord {
  id: string
  name: string
  kUse: string
  kSens: string
  nodeId: string
  pin: string
  pairedAt: number
  lastSeenAt?: number
  revokedAt?: number
}

export interface ActiveDevice {
  record: DeviceRecord
  use: KeyObject
  sens: KeyObject
}

interface FileShape {
  version: 1
  devices: DeviceRecord[]
}

function validRecord(r: unknown): r is DeviceRecord {
  const d = r as DeviceRecord
  return !!d && typeof d === 'object' && !!fromB64url(d.id, 16) && validDeviceName(d.name)
    && !!importDeviceKey(d.kUse) && !!importDeviceKey(d.kSens) && d.kUse !== d.kSens
    && typeof d.nodeId === 'string' && d.nodeId.length > 0 && d.nodeId.length <= 64
    && !!fromB64url(d.pin, 32) && Number.isFinite(d.pairedAt)
    && (d.lastSeenAt === undefined || Number.isFinite(d.lastSeenAt))
    && (d.revokedAt === undefined || Number.isFinite(d.revokedAt))
}

export class DeviceRegistry {
  private records: DeviceRecord[] = []
  private keys = new Map<string, { use: KeyObject; sens: KeyObject }>()

  /** `pin` is the Mac's current pin: devices paired under another pin are ignored. */
  constructor(private file: string, private pin: string, private now: () => number = Date.now) {}

  /** Loads the registry. Throws on an unsafe file or an invalid entry (fail closed). */
  load(): void {
    const raw = readPrivateFile(this.file)
    if (!raw) {
      this.records = []
      return
    }
    const parsed = JSON.parse(raw.toString('utf8')) as FileShape
    if (parsed?.version !== 1 || !Array.isArray(parsed.devices) || !parsed.devices.every(validRecord)) throw new Error('Invalid device registry')
    this.records = parsed.devices
    this.keys.clear()
  }

  private save(): void {
    writePrivateFile(this.file, JSON.stringify({ version: 1, devices: this.records } satisfies FileShape, null, 2))
  }

  private active(r: DeviceRecord): boolean {
    return !r.revokedAt && r.pin === this.pin
  }

  /** A paired, non-revoked device under the current pin, with its imported keys. */
  get(id: string): ActiveDevice | null {
    const record = this.records.find((r) => r.id === id && this.active(r))
    if (!record) return null
    let keys = this.keys.get(id)
    if (!keys) {
      const use = importDeviceKey(record.kUse)
      const sens = importDeviceKey(record.kSens)
      if (!use || !sens) return null
      this.keys.set(id, (keys = { use, sens }))
    }
    return { record, ...keys }
  }

  /** Active devices, for the Apex window. */
  list(): DeviceRecord[] {
    return this.records.filter((r) => this.active(r)).map((r) => ({ ...r }))
  }

  /** Whether a node belongs to an active device (connection filter, section 3). */
  hasNode(nodeId: string): boolean {
    return this.records.some((r) => r.nodeId === nodeId && this.active(r))
  }

  /**
   * Adds a device confirmed on the Mac; any older registration of the same node is revoked and
   * returned, so the caller ends its streams, lease and push registration.
   */
  add(input: { name: string; kUse: string; kSens: string; nodeId: string }): { record: DeviceRecord; revoked: string[] } {
    const at = this.now()
    const record: DeviceRecord = { id: randomBytes(16).toString('base64url'), ...input, pin: this.pin, pairedAt: at }
    if (!validRecord(record)) throw new Error('Invalid device')
    const revoked: string[] = []
    for (const r of this.records) if (r.nodeId === input.nodeId && !r.revokedAt) { r.revokedAt = at; revoked.push(r.id); this.keys.delete(r.id) }
    this.records.push(record)
    this.save()
    return { record: { ...record }, revoked }
  }

  revoke(id: string): boolean {
    const r = this.records.find((x) => x.id === id && !x.revokedAt)
    if (!r) return false
    r.revokedAt = this.now()
    this.keys.delete(id)
    this.save()
    return true
  }

  revokeAll(): void {
    const at = this.now()
    for (const r of this.records) if (!r.revokedAt) r.revokedAt = at
    this.keys.clear()
    this.save()
  }

  /** Records activity at most once a minute per device (a write per request would be wasteful). */
  touch(id: string): void {
    const r = this.records.find((x) => x.id === id && !x.revokedAt)
    if (!r) return
    const at = this.now()
    if (r.lastSeenAt && at - r.lastSeenAt < 60_000) return
    r.lastSeenAt = at
    try {
      this.save()
    } catch {
      // Activity bookkeeping only (disk full, permissions): never fail the request for it.
    }
  }
}

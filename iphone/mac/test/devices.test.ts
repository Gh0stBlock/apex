import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DeviceRegistry } from '../src/devices'
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../src/files'
import { p256, privateTempDir, TEST_PIN } from './helpers'

const OTHER_PIN = Buffer.alloc(32, 8).toString('base64url')
let cleanup: (() => void) | null = null
afterEach(() => cleanup?.())

function fresh() {
  const t = privateTempDir()
  cleanup = t.cleanup
  return t.dir
}

describe('private files', () => {
  it('writes 0600 files atomically and refuses unsafe files', () => {
    const dir = fresh()
    const file = join(dir, 'x.json')
    writePrivateFile(file, '{"a":1}')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readPrivateFile(file)?.toString()).toBe('{"a":1}')
    chmodSync(file, 0o644)
    expect(() => readPrivateFile(file)).toThrow(/mode/)
    const link = join(dir, 'link.json')
    symlinkSync(file, link)
    expect(() => readPrivateFile(link)).toThrow(/symlink/)
    chmodSync(dir, 0o755)
    expect(() => ensurePrivateDir(dir)).toThrow(/mode/)
    chmodSync(dir, 0o700)
  })
})

describe('device registry', () => {
  it('a full disk never turns a request into an error: activity bookkeeping is skipped', () => {
    const dir = fresh()
    const file = join(dir, 'devices.json')
    let now = 1_000_000
    const reg = new DeviceRegistry(file, TEST_PIN, () => now)
    reg.load()
    const d = reg.add({ name: 'iPhone', kUse: p256().spki, kSens: p256().spki, nodeId: 'node1' }).record
    chmodSync(dir, 0o500) // writes now fail, like ENOSPC
    now += 120_000
    try {
      expect(() => reg.touch(d.id)).not.toThrow()
    } finally {
      chmodSync(dir, 0o700)
    }
  })

  it('stores public keys under the current pin, revokes the older device of the same node', () => {
    const dir = fresh()
    const file = join(dir, 'devices.json')
    const reg = new DeviceRegistry(file, TEST_PIN)
    reg.load()
    const a = reg.add({ name: 'iPhone', kUse: p256().spki, kSens: p256().spki, nodeId: 'node1' }).record
    expect(reg.get(a.id)?.record.name).toBe('iPhone')
    expect(reg.hasNode('node1')).toBe(true)
    const added = reg.add({ name: 'iPhone again', kUse: p256().spki, kSens: p256().spki, nodeId: 'node1' })
    const b = added.record
    expect(added.revoked).toEqual([a.id])
    expect(reg.get(a.id)).toBeNull()
    expect(reg.get(b.id)).not.toBeNull()

    const reloaded = new DeviceRegistry(file, TEST_PIN)
    reloaded.load()
    expect(reloaded.list().map((d) => d.id)).toEqual([b.id])
    const otherMac = new DeviceRegistry(file, OTHER_PIN)
    otherMac.load()
    expect(otherMac.get(b.id)).toBeNull()
    expect(otherMac.hasNode('node1')).toBe(false)

    reloaded.revoke(b.id)
    expect(reloaded.get(b.id)).toBeNull()
    expect(reloaded.hasNode('node1')).toBe(false)
  })

  it('refuses identical keys and a corrupted file', () => {
    const dir = fresh()
    const file = join(dir, 'devices.json')
    const reg = new DeviceRegistry(file, TEST_PIN)
    reg.load()
    const k = p256().spki
    expect(() => reg.add({ name: 'x', kUse: k, kSens: k, nodeId: 'n' })).toThrow()
    writeFileSync(file, JSON.stringify({ version: 1, devices: [{ id: 'nope' }] }), { mode: 0o600 })
    expect(() => new DeviceRegistry(file, TEST_PIN).load()).toThrow(/Invalid/)
  })

  it('retries saving a revoked device on a second revoke after a write failure, and stays closed on an empty registry', () => {
    const dir = fresh()
    const file = join(dir, 'devices.json')
    const reg = new DeviceRegistry(file, TEST_PIN)
    reg.load()
    expect(reg.revoke('missing')).toBe(false)
    const d = reg.add({ name: 'iPhone', kUse: p256().spki, kSens: p256().spki, nodeId: 'node1' }).record
    chmodSync(dir, 0o500)
    try {
      expect(() => reg.revoke(d.id)).toThrow()
      expect(reg.get(d.id)).toBeNull()
      expect(reg.hasNode('node1')).toBe(false)
      expect(reg.list()).toEqual([])
      expect(reg.list(true).map((x) => x.id)).toEqual([d.id])
    } finally {
      chmodSync(dir, 0o700)
    }
    expect(reg.revoke(d.id)).toBe(true)
    expect(reg.list(true)).toEqual([])
    const reloaded = new DeviceRegistry(file, TEST_PIN)
    reloaded.load()
    expect(reloaded.list()).toEqual([])
  })
})

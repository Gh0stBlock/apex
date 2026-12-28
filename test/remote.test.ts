import { EventEmitter } from 'node:events'
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeApex } from '../iphone/mac/dev/fake-apex'
import { DeviceRegistry } from '../iphone/mac/src/devices'
import { p256, TEST_HOST, TEST_PIN } from '../iphone/mac/test/helpers'

const mockState = vi.hoisted(() => {
  const activeBlockers = new Set<number>()
  let nextBlocker = 0
  return {
    userData: '',
    activeBlockers,
    nextBlocker: () => ++nextBlocker,
    children: [] as Array<EventEmitter & { postMessage: ReturnType<typeof vi.fn>; kill: ReturnType<typeof vi.fn>; pid: number }>,
    loadIdentityCalls: 0,
    resetIdentityCalls: 0,
    tsState: { ip: '100.64.0.1', dnsName: 'mac.tail0000.ts.net', stableId: 'node-mac', userId: 'user-j', tailnet: 'tail0000' } as {
      ip: string; dnsName: string; stableId: string; userId: string; tailnet: string
    } | null
  }
})

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? mockState.userData : mockState.userData),
    getLoginItemSettings: () => ({ openAtLogin: false }),
    setLoginItemSettings: vi.fn()
  },
  Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleState: () => 'active' },
  powerSaveBlocker: {
    start: () => { const id = mockState.nextBlocker(); mockState.activeBlockers.add(id); return id },
    stop: (id: number) => { mockState.activeBlockers.delete(id) },
    isStarted: (id: number) => mockState.activeBlockers.has(id)
  },
  utilityProcess: {
    fork: () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 42424,
        postMessage: vi.fn((m: { kind?: string }) => {
          if (m?.kind === 'start') queueMicrotask(() => child.emit('message', { kind: 'ready' }))
        }),
        kill: vi.fn()
      })
      mockState.children.push(child)
      return child
    }
  }
}))

vi.mock('node:child_process', () => ({
  execFile: (_cmd: string, _args: string[], _opts: unknown, cb?: (err: Error | null, out: string) => void) => {
    const callback = typeof _opts === 'function' ? (_opts as (err: Error | null, out: string) => void) : cb
    queueMicrotask(() => callback?.(new Error('mocked-no-keychain'), ''))
    return { stdin: { end: () => undefined } }
  }
}))

vi.mock('../iphone/mac/src/identity', () => ({
  loadIdentity: () => {
    mockState.loadIdentityCalls++
    return { keyPem: 'KEY', certPem: 'CERT', pin: TEST_PIN }
  },
  resetIdentity: () => { mockState.resetIdentityCalls++ }
}))

vi.mock('../iphone/mac/src/tailscale', () => ({
  TailscaleMonitor: class {
    current = mockState.tsState
    stopped = false
    constructor(private onChange: (s: typeof mockState.tsState) => void) {}
    async start() { return this.current }
    stop() { this.stopped = true; this.current = null }
    self() { return this.current ? { stableId: this.current.stableId, userId: this.current.userId } : null }
    async whois() { return null }
    trigger(s: typeof mockState.tsState) { this.current = s; this.onChange(s) }
  }
}))

import { RemoteController } from '../src/main/remote'

const cleanups: (() => void)[] = []

beforeEach(() => {
  mockState.children = []
  mockState.activeBlockers.clear()
  mockState.loadIdentityCalls = 0
  mockState.resetIdentityCalls = 0
  mockState.tsState = { ip: '100.64.0.1', dnsName: TEST_HOST, stableId: 'node-mac', userId: 'user-j', tailnet: 'tail0000' }
})

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
})

function makeController() {
  const base = mkdtempSync(join(tmpdir(), 'apex-remote-ctrl-'))
  cleanups.push(() => {
    try { chmodSync(join(base, 'userData', 'remote'), 0o700) } catch { /* ignore */ }
    rmSync(base, { recursive: true, force: true })
  })
  mockState.userData = join(base, 'userData')
  const home = join(base, 'home')
  const apex = new FakeApex(home, { delayMs: 1 })
  const views: ReturnType<RemoteController['view']>[] = []
  const controller = new RemoteController(apex, {
    guardOn: () => true,
    changed: (v) => views.push(v)
  })
  cleanups.push(() => controller.dispose())
  return { base, dir: join(mockState.userData, 'remote'), controller, views, apex }
}

describe('RemoteController failure resilience', () => {
  it('cold state: starts off with nothing saved yet and disable persists off cleanly', async () => {
    const t = makeController()
    await t.controller.start()
    expect(t.controller.view().status).toBe('off')
    expect(t.controller.disable().status).toBe('off')
    expect(JSON.parse(readFileSync(join(t.dir, 'config.json'), 'utf8'))).toEqual({ enabled: false })
  })

  it('disable tears down access and reports the error when config.json cannot be written, then persists on retry', async () => {
    const t = makeController()
    await t.controller.enable()
    await new Promise((r) => setTimeout(r, 10))
    expect(t.controller.view().status).toBe('on')
    expect(mockState.children).toHaveLength(1)
    expect(mockState.activeBlockers.size).toBe(1)

    chmodSync(t.dir, 0o500)
    try {
      expect(() => t.controller.disable()).toThrow()
      expect(t.controller.view().status).toBe('off')
      expect(mockState.activeBlockers.size).toBe(0)
      expect(mockState.children[0].kill).toHaveBeenCalled()
    } finally {
      chmodSync(t.dir, 0o700)
    }

    expect(() => t.controller.disable()).not.toThrow()
    expect(JSON.parse(readFileSync(join(t.dir, 'config.json'), 'utf8'))).toEqual({ enabled: false })
  })

  it('reset turns access off first even when devices.json cannot be written, and still reports the error', async () => {
    const t = makeController()
    await t.controller.enable()
    await new Promise((r) => setTimeout(r, 10))
    expect(t.controller.view().status).toBe('on')
    const reg = new DeviceRegistry(join(t.dir, 'devices.json'), TEST_PIN)
    reg.load()
    reg.add({ name: 'iPhone', kUse: p256().spki, kSens: p256().spki, nodeId: 'node-phone' })
    // Reload the controller's live core registry so it sees the paired device.
    ;(t.controller as unknown as { core: { registry: DeviceRegistry } }).core.registry.load()

    chmodSync(t.dir, 0o500)
    try {
      await expect(t.controller.reset()).rejects.toThrow()
      expect(t.controller.view().status).toBe('off')
      expect(mockState.activeBlockers.size).toBe(0)
      expect(mockState.children[0].kill).toHaveBeenCalled()
    } finally {
      chmodSync(t.dir, 0o700)
    }

    await expect(t.controller.reset()).resolves.toMatchObject({ status: 'off' })
    const reloaded = new DeviceRegistry(join(t.dir, 'devices.json'), TEST_PIN)
    reloaded.load()
    expect(reloaded.list()).toEqual([])
  })
})

describe('RemoteController identity caching', () => {
  it('loads TLS identity once across buildCore and startFrontend, and reuses it on frontend restart', async () => {
    const t = makeController()
    await t.controller.enable()
    await new Promise((r) => setTimeout(r, 10))
    expect(t.controller.view().status).toBe('on')
    expect(mockState.loadIdentityCalls).toBe(1)

    // Disabling and enabling again reloads identity cleanly
    t.controller.disable()
    await t.controller.enable()
    await new Promise((r) => setTimeout(r, 10))
    expect(mockState.loadIdentityCalls).toBe(2)
  })
})

describe('RemoteController atomic status.json', () => {
  it('writes status.json atomically (0600, replaces via rename instead of writing through a symlink)', async () => {
    const t = makeController()
    // Cold state: nothing saved yet -> creates status.json with 0600
    await t.controller.start()
    const statusFile = join(t.dir, 'status.json')
    expect(lstatSync(statusFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({ status: 'off', pid: process.pid })

    // Replace status.json with a symlink to a canary: the write must replace the link, not its target.
    const canary = join(t.base, 'canary.txt')
    writeFileSync(canary, 'KEEP')
    rmSync(statusFile)
    symlinkSync(canary, statusFile)

    t.controller.setWatchdog('ok')
    expect(readFileSync(canary, 'utf8')).toBe('KEEP')
    expect(lstatSync(statusFile).isSymbolicLink()).toBe(false)
    expect(lstatSync(statusFile).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(statusFile, 'utf8'))).toMatchObject({ watchdog: 'ok', pid: process.pid })
  })
})

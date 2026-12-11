import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { TAILSCALE_BIN, TailscaleMonitor, cliEnv, diagnoseError, diagnoseStatus, parseStatus, probeTailscaleSetup } from '../src/tailscale'
import { sleep } from './helpers'

describe('tailscale', () => {
  it('runs the app binary as a CLI even when Apex was opened from the Dock (no SHLVL)', () => {
    expect(cliEnv({ HOME: '/Users/x' }).SHLVL).toBe('1')
    expect(cliEnv({ HOME: '/Users/x', SHLVL: '3' }).SHLVL).toBe('3')
    expect(cliEnv({ HOME: '/Users/x' }).HOME).toBe('/Users/x')
  })

  it('reads a running backend, and nothing else', () => {
    const ok = JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['100.1.2.3', 'fd7a::1'], DNSName: 'mac.tail.ts.net.', ID: 'n1', UserID: 7 }, CurrentTailnet: { Name: 'me' } })
    expect(parseStatus(ok)).toEqual({ ip: '100.1.2.3', dnsName: 'mac.tail.ts.net', stableId: 'n1', userId: '7', tailnet: 'me' })
    expect(parseStatus('The Tailscale GUI failed to start')).toBeNull()
    expect(parseStatus(ok.replace('Running', 'Stopped'))).toBeNull()
  })

  it.skipIf(!existsSync(TAILSCALE_BIN))('polls the real daemon without SHLVL in the environment', async () => {
    const saved = process.env.SHLVL
    delete process.env.SHLVL
    try {
      const monitor = new TailscaleMonitor(() => undefined), state = await monitor.start()
      monitor.stop()
      if (state) expect(state.ip).toMatch(/^100\./)
      const raw = await new Promise<string>((resolve) => {
        import('node:child_process').then(({ execFile }) => execFile(TAILSCALE_BIN, ['status', '--json', '--peers=false'], { env: cliEnv({ HOME: process.env.HOME }), encoding: 'utf8', timeout: 5000 }, (_e, out) => resolve(String(out))))
      })
      expect(raw).not.toContain('GUI failed to start')
    } finally { if (saved !== undefined) process.env.SHLVL = saved }
  })
})

describe('TailscaleMonitor resilience', () => {
  const healthy = JSON.stringify({ BackendState: 'Running', Self: { ID: 'n1', UserID: 7, DNSName: 'mac.tail.ts.net.', TailscaleIPs: ['100.64.0.1'], Online: true }, CurrentTailnet: { Name: 'tail' }, User: { 7: { LoginName: 'j' } } })
  const stopped = JSON.stringify({ BackendState: 'Stopped' })
  function monitor(answers: (string | Error)[]) {
    const changes: (unknown | null)[] = []
    const m = new TailscaleMonitor((s) => changes.push(s), { run: async () => { const a = answers.shift(); if (a instanceof Error || a === undefined) throw a ?? new Error('none'); return a } })
    return { m, changes }
  }
  it('rides out one slow or failed CLI call without cutting the iPhone, but not two in a row', async () => {
    const t = monitor([healthy, new Error('timeout'), healthy, new Error('timeout'), new Error('timeout')])
    await t.m.poll(); const up = t.m.current; expect(up).not.toBeNull()
    for (let i = 0; i < 3; i++) { await t.m.poll(); expect(t.m.current).toEqual(up) }
    await t.m.poll(); expect(t.m.current).toBeNull()
    expect(t.changes.filter((c) => c === null)).toHaveLength(1)
  })
  it('still fails closed at once on a real answer that says Tailscale is not running', async () => {
    const t = monitor([healthy, stopped])
    await t.m.poll(); await t.m.poll(); expect(t.m.current).toBeNull()
  })
  it('runs one status call at a time, so a late healthy answer cannot undo a newer "stopped"', async () => {
    let release!: (text: string) => void, calls = 0
    const answers = [healthy]
    const m = new TailscaleMonitor(() => {}, { run: () => { calls++; return answers.length ? Promise.resolve(answers.shift()!) : new Promise<string>((r) => { release = r }) } })
    await m.poll(); const slow = m.poll()
    expect(m.poll()).toBe(slow); expect(calls).toBe(2)
    release(stopped); await slow; expect(m.current).toBeNull()
  })
  it('drops an answer that arrives after the monitor was stopped and started again', async () => {
    let release!: (text: string) => void, first = true
    const m = new TailscaleMonitor(() => {}, { run: () => (first ? (first = false, new Promise<string>((r) => { release = r })) : Promise.resolve(stopped)) })
    const stale = m.poll(); m.stop(); await m.start(); release(healthy); await stale
    expect(m.current).toBeNull(); m.stop()
  })
  it('leaves no polling timer behind when stopped during its first call', async () => {
    let release!: (text: string) => void, calls = 0
    const m = new TailscaleMonitor(() => {}, { intervalMs: 5, run: () => { calls++; return new Promise<string>((r) => { release = r }) } })
    const started = m.start(); m.stop(); release(healthy)
    expect(await started).toBeNull(); await sleep(40)
    expect(calls).toBe(1); expect(m.current).toBeNull()
  })
  it('never invents a healthy state when the very first call fails', async () => {
    const t = monitor([new Error('timeout')])
    await t.m.poll()
    expect(t.m.current).toBeNull()
    expect(t.m.setup).toBe('stopped')
  })

  it('classifies Tailscale setup states and notifies when setup guidance changes', async () => {
    expect(diagnoseStatus(JSON.stringify({ BackendState: 'NeedsLogin' }))).toBe('needs-login')
    expect(diagnoseStatus(JSON.stringify({ BackendState: 'NoState' }))).toBe('needs-login')
    expect(diagnoseStatus(JSON.stringify({ BackendState: 'Stopped' }))).toBe('stopped')
    expect(diagnoseStatus(JSON.stringify({ BackendState: 'Running', Self: { TailscaleIPs: ['100.64.0.1'], DNSName: '', ID: 'n1', UserID: 7 } }))).toBe('no-magic-dns')
    expect(diagnoseStatus(healthy)).toBe('ready')
    expect(diagnoseStatus('not json')).toBe('unknown')

    expect(diagnoseError(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), false)).toBe('not-installed')
    expect(diagnoseError(new Error('Failed to connect to local Tailscale daemon'), true)).toBe('stopped')
    expect(diagnoseError(new Error('not logged in'), true)).toBe('needs-login')
    expect(diagnoseError(Object.assign(new Error('timed out'), { killed: true }), true)).toBe('unknown')

    expect(await probeTailscaleSetup({ exists: () => false })).toBe('not-installed')
    expect(await probeTailscaleSetup({ run: async () => JSON.stringify({ BackendState: 'NeedsLogin' }) })).toBe('needs-login')

    const otherTailnet = JSON.stringify({ BackendState: 'Running', Self: { ID: 'n1', UserID: 7, DNSName: 'mac.other.ts.net.', TailscaleIPs: ['100.64.0.1'] }, CurrentTailnet: { Name: 'other' } })
    const t = monitor([
      JSON.stringify({ BackendState: 'Stopped' }),
      JSON.stringify({ BackendState: 'NeedsLogin' }),
      healthy,
      otherTailnet
    ])
    await t.m.poll()
    expect(t.m.setup).toBe('stopped')
    await t.m.poll()
    expect(t.m.setup).toBe('needs-login')
    await t.m.poll()
    expect(t.m.setup).toBe('ready')
    expect(t.m.current?.dnsName).toBe('mac.tail.ts.net')
    await t.m.poll()
    expect(t.m.current).toBeNull()
    expect(t.m.setup).toBe('mismatch')
  })
})

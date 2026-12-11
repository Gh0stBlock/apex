import { describe, expect, it } from 'vitest'
import { Epoch, FailureGate, HEARTBEAT_MS, LEASE_AWAY_MS, LEASE_IDLE_MS, LEASE_MAX_MS, Leases, NonceCache, Operations } from '../src/state'
import { FakeClock } from './helpers'

describe('epoch', () => {
  it('rotates on demand and on a clock jump either way, not on normal progress', () => {
    const clock = new FakeClock(), reasons: string[] = [], epoch = new Epoch(clock, (r) => reasons.push(r)), first = epoch.value
    clock.advance(10 * 60_000); expect(epoch.check()).toBe(first)
    clock.w += 2_000; expect(epoch.check()).toBe(first)
    clock.w -= 30_000; const second = epoch.check(); expect(second).not.toBe(first)
    clock.w += 3_600_000; expect(epoch.check()).not.toBe(second)
    expect(reasons).toEqual(['start', 'clock', 'clock'])
  })
})

describe('nonce cache', () => {
  it('refuses replays, frees expired entries, refuses when full without evicting', () => {
    const clock = new FakeClock(), cache = new NonceCache(clock, 1_000, 2)
    expect(cache.reserve('d', 'n1')).toBe('ok')
    expect(cache.reserve('d', 'n1')).toBe('replay')
    expect(cache.reserve('e', 'n1')).toBe('ok')
    expect(cache.reserve('d', 'n2')).toBe('full')
    expect(cache.reserve('d', 'n1')).toBe('replay')
    clock.advance(1_001)
    expect(cache.reserve('d', 'n2')).toBe('ok')
    expect(cache.size).toBe(1)
  })
})

describe('operations', () => {
  it('reserves before dispatch, reports running, returns the stored result, refuses conflicts', () => {
    const ops = new Operations(2)
    expect(ops.reserve('d', 'op1', 'b1')).toEqual({ kind: 'new' })
    expect(ops.reserve('d', 'op1', 'b1')).toEqual({ kind: 'running' })
    expect(ops.reserve('d', 'op1', 'b2')).toEqual({ kind: 'conflict' })
    ops.complete('d', 'op1', { ok: true, value: 42 })
    expect(ops.reserve('d', 'op1', 'b1')).toEqual({ kind: 'done', result: { ok: true, value: 42 } })
    expect(ops.reserve('e', 'op1', 'b1')).toEqual({ kind: 'new' })
    expect(ops.reserve('d', 'op3', 'b')).toEqual({ kind: 'full' })
  })
})

describe('leases and presence', () => {
  it('needs the exact lease id and a live client heartbeat', () => {
    const clock = new FakeClock(), leases = new Leases(clock)
    expect(leases.check('d', 'x')).toBe('none')
    const id = leases.open('d')
    expect(leases.check('d', id, true)).toBe('ok')
    expect(leases.check('d', 'other')).toBe('stale')
    expect(LEASE_AWAY_MS).toBe(16 * 60_000)
    clock.advance(LEASE_AWAY_MS - 1); expect(leases.check('d', id)).toBe('ok')
    clock.advance(2); expect(leases.check('d', id)).toBe('expired'); expect(leases.check('d', id)).toBe('none')
  })

  it('expires after one hour without a command and after twelve hours in total', () => {
    expect(LEASE_IDLE_MS).toBe(60 * 60_000); expect(LEASE_MAX_MS).toBe(12 * 60 * 60_000)
    const clock = new FakeClock(), leases = new Leases(clock)
    let id = leases.open('d')
    for (let t = 0; t < LEASE_IDLE_MS; t += 30_000) { clock.advance(30_000); leases.heartbeat('d', null, true, id) }
    clock.advance(1); expect(leases.check('d', id)).toBe('expired')
    id = leases.open('d')
    for (let t = 0; t < LEASE_MAX_MS; t += 30_000) {
      clock.advance(30_000); leases.heartbeat('d', 'c', true, id)
      if (t + 30_000 < LEASE_MAX_MS) expect(leases.check('d', id, true)).toBe('ok')
    }
    clock.advance(1); leases.heartbeat('d', 'c', true, id); expect(leases.check('d', id)).toBe('none')
  })

  it('ends the lease on a release naming it, not on a release naming a superseded lease', () => {
    const leases = new Leases(new FakeClock()), old = leases.open('d'), current = leases.open('d')
    leases.heartbeat('d', null, false, old); expect(leases.check('d', current)).toBe('ok')
    leases.heartbeat('d', null, false, current); expect(leases.check('d', current)).toBe('none')
  })

  it('never revives an expired lease with a late heartbeat', () => {
    const clock = new FakeClock(), leases = new Leases(clock), id = leases.open('d')
    clock.advance(LEASE_AWAY_MS + 1_000); leases.heartbeat('d', 'c', true, id)
    expect(leases.check('d', id)).not.toBe('ok')
  })

  it('renews a lease only with heartbeats naming it', () => {
    const clock = new FakeClock(), leases = new Leases(clock), id = leases.open('d')
    clock.advance(LEASE_AWAY_MS - 30_000); leases.heartbeat('d', 'c', true); clock.advance(60_000)
    expect(leases.check('d', id)).toBe('expired')
    const id2 = leases.open('d')
    clock.advance(LEASE_AWAY_MS - 30_000); leases.heartbeat('d', 'c', true, id2); clock.advance(60_000)
    expect(leases.check('d', id2)).toBe('ok')
    leases.heartbeat('d', 'c', true, 'unknown-lease'); expect(leases.check('d', 'unknown-lease')).toBe('stale')
  })

  it('counts presence only with a client heartbeat and an open stream', () => {
    const clock = new FakeClock(), leases = new Leases(clock)
    leases.heartbeat('d', 'conv', true); expect(leases.presentOn('d')).toBeNull()
    leases.streamOpened('d'); expect(leases.presentOn('d')).toBe('conv')
    clock.advance(HEARTBEAT_MS + 1); expect(leases.presentOn('d')).toBeNull()
    leases.heartbeat('d', 'conv', true); leases.streamClosed('d'); expect(leases.presentOn('d')).toBeNull()
  })
})

describe('failure gate', () => {
  it('blocks an address after 10 failures in 5 minutes, for 15 minutes', () => {
    const clock = new FakeClock(), gate = new FailureGate(clock)
    for (let i = 0; i < 9; i++) gate.fail('a')
    expect(gate.isBlocked('a')).toBe(false)
    gate.fail('a'); expect(gate.isBlocked('a')).toBe(true); expect(gate.isBlocked('b')).toBe(false)
    clock.advance(15 * 60_000); expect(gate.isBlocked('a')).toBe(false)
  })
})

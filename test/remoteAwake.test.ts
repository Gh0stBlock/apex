import { describe, expect, it } from 'vitest'
import { AwakeWhileRemote, type SleepBlocker } from '../src/main/remoteAwake'

function fakeBlocker() {
  const active = new Set<number>()
  let next = 0
  const calls: string[] = []
  const blocker: SleepBlocker = {
    start: (type) => { calls.push(`start:${type}`); active.add(++next); return next },
    stop: (id) => { calls.push(`stop:${id}`); active.delete(id) },
    isStarted: (id) => active.has(id)
  }
  return { blocker, active, calls }
}

describe('AwakeWhileRemote', () => {
  it('holds nothing before access is switched on, and releasing then is a no-op', () => {
    const { blocker, active, calls } = fakeBlocker()
    const awake = new AwakeWhileRemote(blocker)
    expect(awake.held).toBe(false)
    awake.set(false)
    expect(calls).toEqual([])
    expect(active.size).toBe(0)
  })

  it('holds exactly one idle-sleep assertion while on and releases it when off', () => {
    const { blocker, active, calls } = fakeBlocker()
    const awake = new AwakeWhileRemote(blocker)
    awake.set(true)
    awake.set(true)
    expect(calls).toEqual(['start:prevent-app-suspension'])
    expect(awake.held).toBe(true)
    awake.set(false)
    awake.set(false)
    expect(calls).toEqual(['start:prevent-app-suspension', 'stop:1'])
    expect(active.size).toBe(0)
    expect(awake.held).toBe(false)
  })

  it('takes the assertion again when the system dropped it', () => {
    const { blocker, active } = fakeBlocker()
    const awake = new AwakeWhileRemote(blocker)
    awake.set(true)
    active.clear()
    expect(awake.held).toBe(false)
    awake.set(true)
    expect(awake.held).toBe(true)
    expect(active.size).toBe(1)
  })

  it('never throws when the blocker fails', () => {
    const broken: SleepBlocker = {
      start: () => { throw new Error('unavailable') },
      stop: () => { throw new Error('unavailable') },
      isStarted: () => { throw new Error('unavailable') }
    }
    const awake = new AwakeWhileRemote(broken)
    expect(() => awake.set(true)).not.toThrow()
    expect(() => awake.set(false)).not.toThrow()
    expect(awake.held).toBe(false)
  })
})

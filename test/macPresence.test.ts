import {describe,expect,it} from 'vitest'
import {AWAY_AFTER_SECONDS,awayFromMac,shouldPushToPhone} from '../src/main/macPresence'

describe('Mac presence',()=>{
  it('keeps the iPhone quiet only while the Mac is unlocked and in use',()=>{
    expect(awayFromMac(()=>'active')).toBe(false)
    expect(awayFromMac(()=>'locked')).toBe(true)
    expect(awayFromMac(()=>'idle')).toBe(true)
    expect(awayFromMac(()=>'unknown')).toBe(true)
    expect(awayFromMac(()=>{throw Error('unavailable')})).toBe(true)
  })
  it('counts five minutes without input as away',()=>{
    let asked=0
    awayFromMac(threshold=>{asked=threshold;return 'active'})
    expect(asked).toBe(AWAY_AFTER_SECONDS)
    expect(AWAY_AFTER_SECONDS).toBe(300)
  })
})

describe('iPhone notification routing', () => {
  it('lets only the main conversation report a finished or failed turn', () => {
    expect(shouldPushToPhone('result', { status: 'idle' })).toBe(true)
    expect(shouldPushToPhone('result', { status: 'error' })).toBe(true)
    expect(shouldPushToPhone('result', { status: 'idle', coordinatorId: 'organizer' })).toBe(false)
    expect(shouldPushToPhone('result', { status: 'error', coordinatorId: 'organizer' })).toBe(false)
    expect(shouldPushToPhone('result', { status: 'running' })).toBe(false)
    expect(shouldPushToPhone('result', undefined)).toBe(false)
  })

  it('keeps a request for the user even when it comes from a subordinate conversation', () => {
    expect(shouldPushToPhone('attention', { status: 'waiting', coordinatorId: 'organizer' })).toBe(true)
    expect(shouldPushToPhone('attention', undefined)).toBe(true)
  })

  it('follows the filter when it already chose, even for a grouped, running or unlisted conversation', () => {
    expect(shouldPushToPhone('result', undefined, true)).toBe(true)
    expect(shouldPushToPhone('result', { status: 'error', coordinatorId: 'organizer' }, true)).toBe(true)
    expect(shouldPushToPhone('result', { status: 'running' }, true)).toBe(true)
  })
})

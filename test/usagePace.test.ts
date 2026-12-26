import { describe, expect, it } from 'vitest'
import { RESTING_PACE_MS, reserveMargin, UsagePace, WORKING_PACE_MS } from '../src/main/usagePace'
import type { Account } from '../src/shared/types'

function claudeAccount(id: string, fiveHourPct?: number, sevenDayPct?: number, updatedAt?: number, extra: Partial<Account['usage']> = {}): Account {
  const usage = updatedAt === undefined ? undefined : {
    status: 'allowed' as const,
    updatedAt,
    ...(fiveHourPct !== undefined ? { fiveHour: { utilization: fiveHourPct / 100, resetsAt: Math.floor((updatedAt + 3_600_000) / 1000) } } : {}),
    ...(sevenDayPct !== undefined ? { sevenDay: { utilization: sevenDayPct / 100, resetsAt: Math.floor((updatedAt + 86_400_000) / 1000) } } : {}),
    ...extra
  }
  return { id, label: id, letter: 'A', color: '#000', kind: 'cli', configDir: null, loggedIn: true, usage }
}

describe('UsagePace', () => {
  it('reads immediately on a cold account (never read yet) or when quota is unknown', () => {
    const pace = new UsagePace()
    const now = 1_700_000_000_000
    expect(reserveMargin(claudeAccount('cold'), now)).toBe(0)
    expect(pace.due(claudeAccount('cold'), { working: false, cheap: false }, now)).toBe(true)
    const unavailable = claudeAccount('u', undefined, undefined, now - 60_000, { status: 'unavailable' })
    expect(reserveMargin(unavailable, now)).toBe(0)
    expect(pace.due(unavailable, { working: false, cheap: false }, now)).toBe(true)
    expect(pace.due(unavailable, { working: true, cheap: false }, now - 20_000)).toBe(true)
  })

  it('keeps full pace whenever reads are cheap, near the reserve, or a model rejection is active', () => {
    const pace = new UsagePace()
    const base = 1_700_000_000_000
    // Wide margin (10 % used -> 80 pts margin), but cheap (running detached engine): full 40 s working / 60 s resting.
    const wide = claudeAccount('w', 10, 10, base)
    expect(reserveMargin(wide, base)).toBe(80)
    expect(pace.due(wide, { working: true, cheap: true }, base + WORKING_PACE_MS - 1)).toBe(false)
    expect(pace.due(wide, { working: true, cheap: true }, base + WORKING_PACE_MS)).toBe(true)
    expect(pace.due(wide, { working: false, cheap: true }, base + RESTING_PACE_MS - 1)).toBe(false)
    expect(pace.due(wide, { working: false, cheap: true }, base + RESTING_PACE_MS)).toBe(true)

    // Near reserve (75 % on 5h -> 15 pts margin): full pace even when spawning is expensive.
    const near = claudeAccount('n', 75, 20, base)
    expect(reserveMargin(near, base)).toBe(15)
    expect(pace.due(near, { working: true, cheap: false }, base + WORKING_PACE_MS)).toBe(true)
    expect(pace.due(near, { working: false, cheap: false }, base + RESTING_PACE_MS)).toBe(true)

    // Active model rejection: margin drops to 0 -> full pace.
    const rejected = claudeAccount('r', 10, 10, base, { modelRejections: [{ model: 'fable', observedAt: base, resetsAt: Math.floor((base + 3600_000) / 1000) }] })
    expect(reserveMargin(rejected, base)).toBe(0)
    expect(pace.due(rejected, { working: true, cheap: false }, base + WORKING_PACE_MS)).toBe(true)
  })

  it('paces expensive probes when margin is wide, and speeds up when burn rate increases', () => {
    const pace = new UsagePace()
    const base = 1_700_000_000_000
    const wide = claudeAccount('w', 10, 10, base)
    // Working, expensive, 80 pts margin: capped at 180 s (not 40 s).
    expect(pace.due(wide, { working: true, cheap: false }, base + 179_000)).toBe(false)
    expect(pace.due(wide, { working: true, cheap: false }, base + 180_000)).toBe(true)
    // Resting, expensive, 80 pts margin: capped at 10 min.
    expect(pace.due(wide, { working: false, cheap: false }, base + 599_000)).toBe(false)
    expect(pace.due(wide, { working: false, cheap: false }, base + 600_000)).toBe(true)

    // Fast burn: dropped 20 points in 1 minute (from 10 % to 30 % -> 60 pts left at 20 pts/min -> 3 min to reserve -> quarter = 45 s).
    const burning = claudeAccount('w', 30, 10, base + 60_000)
    expect(pace.due(burning, { working: true, cheap: false }, base + 60_000 + 44_000)).toBe(false)
    expect(pace.due(burning, { working: true, cheap: false }, base + 60_000 + 45_000)).toBe(true)
  })

  it('detects reopened windows and backs off failed reset reads until updatedAt moves', () => {
    const pace = new UsagePace()
    const base = 1_700_000_000_000
    const resetSec = Math.floor((base + 10_000) / 1000)
    const acct = claudeAccount('a', 95, 10, base, { fiveHour: { utilization: 0.95, resetsAt: resetSec } })
    expect(pace.resetDue(acct, base + 5_000)).toBe(false)
    expect(pace.resetDue(acct, base + 10_000)).toBe(true)
    // Backoff after first attempt: 30 s (minus 1 s tolerance = 29 s).
    expect(pace.resetDue(acct, base + 35_000)).toBe(false)
    expect(pace.resetDue(acct, base + 40_000)).toBe(true)
    // Second backoff: 60 s.
    expect(pace.resetDue(acct, base + 95_000)).toBe(false)
    expect(pace.resetDue(acct, base + 100_000)).toBe(true)
    // Once a read actually updates `updatedAt`, no longer due.
    const refreshed = claudeAccount('a', 0, 10, base + 101_000, { fiveHour: { utilization: 0, resetsAt: resetSec + 18_000 } })
    expect(pace.resetDue(refreshed, base + 102_000)).toBe(false)
  })
})

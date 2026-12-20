import { expect, it, vi } from 'vitest'
import { Accounts } from '../src/main/accounts'
import type { Account } from '../src/shared/types'

it('reuses recent gauges across window boots but keeps explicit refresh available', async () => {
  const usage = { status: 'allowed', isUsingOverage: false, updatedAt: Date.now() }
  const base: Account = { id: 'recent', label: 'Test', letter: 'T', color: '#000', kind: 'cli', configDir: null, loggedIn: true, usage }
  const accounts = new Accounts({state: {accounts: [base, {...base, id: 'stale', usage: {...usage, updatedAt: Date.now() - 120000}}, {...base, id: 'offline', loggedIn: false}]}} as any, () => undefined)
  const refresh = vi.fn(async (_id: string) => undefined)
  accounts.refreshUsage = refresh
  await accounts.refreshAllUsage()
  expect(refresh.mock.calls.map(([id]) => id)).toEqual(['stale'])
  refresh.mockClear()
  await accounts.refreshAllUsage(true)
  expect(refresh.mock.calls.map(([id]) => id)).toEqual(['recent', 'stale'])
})

it('refreshes signed-in Antigravity accounts on boot even when usage gauges are recent if models were not synced yet', async () => {
  const usage = { status: 'observed' as const, updatedAt: Date.now() }
  const google: Account = { id: 'antigravity-personal', provider: 'antigravity', label: 'Google', letter: 'G', color: '#4285F4', kind: 'profile', configDir: null, loggedIn: true, usage }
  const accounts = new Accounts({ state: { accounts: [google] } } as any, () => undefined)
  let fresh = false
  accounts.antigravity = { hasFreshModels: () => fresh } as any
  const refresh = vi.fn(async (_id: string, _force?: boolean) => undefined)
  accounts.refreshUsage = refresh
  await accounts.refreshAllUsage()
  expect(refresh).toHaveBeenCalledWith('antigravity-personal', false)
  refresh.mockClear()
  fresh = true
  await accounts.refreshAllUsage()
  expect(refresh).not.toHaveBeenCalled()
})

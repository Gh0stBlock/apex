// Import native CLI cloud choices by account + organization. This contains environment IDs only,
// not credentials, and never replaces an explicit environment already chosen in Apex.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir } from './env'
import { providerOf, type Account } from '../shared/types'

export function applyCloudSelections(accounts: Account[], selections: unknown): Account[] {
  if (!selections || typeof selections !== 'object' || Array.isArray(selections)) return accounts
  return accounts.map((a) => {
    const selected: unknown = (selections as Record<string, unknown>)[a.id]
    if (!selected || typeof selected !== 'object' || Array.isArray(selected)) return a
    const entry = selected as Record<string, unknown>
    if (providerOf(a) !== 'claude' || a.cloudEnvId || !a.orgId || entry.orgId !== a.orgId) return a
    return typeof entry.environmentId === 'string' && /^env_[A-Za-z0-9]{8,64}$/.test(entry.environmentId)
      ? { ...a, cloudEnvId: entry.environmentId } : a
  })
}

export function readCloudSelections(): unknown {
  const path = process.env.APEX_CLOUD_ACCOUNTS_PATH || join(dataDir(), 'cloud-accounts.json')
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch { return {} }
}

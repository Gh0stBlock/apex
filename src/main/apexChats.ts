import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { accountModel, defaultAccountMode, modelEffort } from '../shared/accountModels'
import { apexChatTitle, isApexChatTarget } from '../shared/apexChats'
import { providerOf, type SessionSummary } from '../shared/types'
import type { Store } from './store'

interface Deps {
  store: Store
  root: string
  summary: (id: string) => SessionSummary | undefined
  changed: () => void
}

/** Durable slots reuse normal conversations. Opening one never sends a model request. */
export class ApexChats {
  constructor(private readonly deps: Deps) {}

  ensure(target: unknown, preferredAccountId?: string): SessionSummary {
    if (!isApexChatTarget(target)) {
      throw new Error('Invalid Apex conversation.')
    }
    const { store, root, summary, changed } = this.deps
    const existing = Object.entries(store.state.sessions).find(([, record]) => record.apexChat === target && !record.deleted)
    if (existing) {
      const current = summary(existing[0])
      if (!current) {
        throw new Error('The account for this Apex conversation is unavailable. Reconnect it in Settings.')
      }
      store.flush()
      return current
    }
    const cwd = target === 'mac' ? root : join(root, 'iphone')
    if (!existsSync(cwd)) {
      throw new Error(`Apex source folder not found: ${cwd}`)
    }
    const accounts = store.state.accounts.filter(account => account.loggedIn)
    const account = accounts.find(account => account.id === preferredAccountId)
      ?? accounts.find(account => account.id === store.state.prefs.defaultAccountId)
      ?? accounts[0]
    if (!account) {
      throw new Error('Connect an account in Settings to start an Apex conversation.')
    }
    const model = accountModel(account, store.state.prefs.defaultModel)
    const id = randomUUID(), now = Date.now()
    store.patchSession(id, {
      apexChat: target, title: apexChatTitle(target), createdInRelais: true,
      provider: providerOf(account), accountId: account.id, cwd, model,
      effort: modelEffort(account, model, account.defaultEffort ?? store.state.prefs.defaultEffort),
      permissionMode: defaultAccountMode(account, store.state.prefs),
      createdAt: now, lastActivityAt: now
    })
    store.flush()
    changed()
    const created = summary(id)
    if (!created) {
      throw new Error('Could not open the Apex conversation.')
    }
    return created
  }
}

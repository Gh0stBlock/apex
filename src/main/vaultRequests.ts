// Login pop-ups opened for an agent. The agent only names the site; the user types the secret, which goes
// straight into the vault. The agent receives entry metadata, never a password or a 2FA secret.
import { randomUUID } from 'node:crypto'
import {
  normalizeLoginUrl,
  parseVaultDomains,
  vaultEntryMatchesUrl,
  vaultTargetOrigin,
  type VaultEntrySummary,
  type VaultRequest,
  type VaultRequestAnswer
} from '../shared/passwordVault'
import type { PasswordVault } from './passwordVault'

/** Below the 60 s some engines allow a tool call. Later, saving the login wakes the conversation up instead. */
export const VAULT_REQUEST_WAIT_MS = 45_000

export interface VaultRequestInput { site?: unknown; label?: unknown; reason?: unknown; another_account?: unknown }
export interface VaultRequestContext { conversationId: string; conversationTitle: string; currentUrl?: string; signal?: AbortSignal }
export type VaultRequestResult =
  | { status: 'saved' | 'already_saved'; entries: VaultEntrySummary[]; note: string }
  | { status: 'dismissed' | 'waiting'; note: string }

interface Deps {
  vault: Pick<PasswordVault, 'add' | 'list'>
  changed: (requests: VaultRequest[]) => void
  /** A pop-up just opened: tell a user who is not looking at Apex. */
  opened: (request: VaultRequest) => void
  /** The login was saved after the agent stopped waiting. */
  resume: (request: VaultRequest, entry: VaultEntrySummary) => void
  waitMs?: number
}
type Outcome = { saved: VaultEntrySummary } | { dismissed: true }
interface Pending { request: VaultRequest; anotherAccount: boolean; waiters: Set<(outcome: Outcome) => void> }

/** Agent-written text shown to the user: one line, no control or bidirectional override characters. */
const line = (value: unknown, max: number): string => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : ''
const covers = (entry: VaultEntrySummary, domains: readonly string[]) => domains.every(domain => vaultEntryMatchesUrl(entry, `https://${domain}`))
const saved = (status: 'saved' | 'already_saved', entries: VaultEntrySummary[]): VaultRequestResult => ({
  status, entries, note: 'Sign in with browser_vault_fill and the matching entry_id. Passwords and 2FA secrets are never returned.'
})

export class VaultRequests {
  private pending = new Map<string, Pending>()

  constructor(private deps: Deps) {}

  list(): VaultRequest[] { return [...this.pending.values()].map(item => item.request) }

  async request(input: VaultRequestInput, context: VaultRequestContext): Promise<VaultRequestResult> {
    const site = line(input.site, 2048) || vaultTargetOrigin(context.currentUrl)?.hostWithPort
    if (!site) throw new Error('Indique le site (domaine ou adresse de connexion).')
    const domains = parseVaultDomains(site), anotherAccount = input.another_account === true
    const known = anotherAccount ? [] : this.deps.vault.list().filter(entry => covers(entry, domains))
    if (known.length) return saved('already_saved', known)

    let item = [...this.pending.values()].find(open => open.request.conversationId === context.conversationId)
    if (item && item.request.domains.join() !== domains.join()) {
      throw new Error(`Une fenêtre est déjà ouverte pour ${item.request.domains[0]}. Attends sa réponse avant d’en demander une autre.`)
    }
    if (!item) {
      const loginUrl = /^https?:\/\//i.test(site) ? normalizeLoginUrl(site) : undefined, reason = line(input.reason, 200)
      item = {
        request: {
          id: randomUUID(), conversationId: context.conversationId, conversationTitle: line(context.conversationTitle, 120),
          label: line(input.label, 80) || domains[0], domains, ...(loginUrl ? { loginUrl } : {}), ...(reason ? { reason } : {})
        },
        anotherAccount, waiters: new Set()
      }
      this.pending.set(item.request.id, item)
      this.changed()
      this.deps.opened(item.request)
    }
    return this.wait(item, context.signal)
  }

  /** Saves what the user typed. A refused value throws and leaves the pop-up open. */
  answer(id: string, input: VaultRequestAnswer): VaultEntrySummary {
    const item = this.pending.get(id)
    if (!item) throw new Error('Cette demande n’est plus ouverte.')
    if (typeof input?.password !== 'string' || !input.password) throw new Error('Indique le mot de passe.')
    const { request } = item
    const entry = this.deps.vault.add({
      label: input.label ?? request.label, domains: input.domains ?? request.domains, username: input.username, password: input.password,
      totpSecret: input.totpSecret, allowSubdomains: input.allowSubdomains,
      // A site the user corrected no longer matches the address the agent gave.
      loginUrl: input.domains === undefined || parseVaultDomains(input.domains).join() === request.domains.join() ? request.loginUrl : undefined
    })
    // Another conversation asking for the same site gets the login too, instead of a second pop-up.
    for (const other of [...this.pending.values()]) {
      if (other === item || (!other.anotherAccount && covers(entry, other.request.domains))) this.finish(other, { saved: entry })
    }
    this.changed()
    return entry
  }

  dismiss(id: string): void {
    const item = this.pending.get(id)
    if (!item) return
    this.finish(item, { dismissed: true })
    this.changed()
  }

  forget(conversationId: string): void {
    for (const item of [...this.pending.values()]) if (item.request.conversationId === conversationId) this.dismiss(item.request.id)
  }

  private wait(item: Pending, signal?: AbortSignal): Promise<VaultRequestResult> {
    return new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); item.waiters.delete(done); signal?.removeEventListener('abort', aborted) }
      const done = (outcome: Outcome) => {
        stop()
        resolve('saved' in outcome ? saved('saved', [outcome.saved]) : {
          status: 'dismissed', note: 'The user closed the pop-up without saving a login. Do not open it again unless they ask.'
        })
      }
      // Stopping the agent closes its pop-up.
      const aborted = () => { stop(); if (!item.waiters.size) this.dismiss(item.request.id); reject(new Error('Demande annulée.')) }
      const timer = setTimeout(() => {
        stop()
        resolve({
          status: 'waiting',
          note: 'The pop-up is still open. Do not call this tool again: Apex sends a message to this conversation as soon as the login is saved. Continue other work, or end your turn with one short sentence saying the pop-up is waiting.'
        })
      }, this.deps.waitMs ?? VAULT_REQUEST_WAIT_MS)
      item.waiters.add(done)
      if (signal?.aborted) aborted(); else signal?.addEventListener('abort', aborted, { once: true })
    })
  }

  private finish(item: Pending, outcome: Outcome): void {
    if (!this.pending.delete(item.request.id)) return
    const waiting = [...item.waiters]
    for (const done of waiting) done(outcome)
    if (!waiting.length && 'saved' in outcome) this.deps.resume(item.request, outcome.saved)
  }

  private changed(): void { this.deps.changed(this.list()) }
}

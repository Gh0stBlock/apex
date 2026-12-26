// Logins an agent needs. Either the user types the secret in a pop-up, or lets a saved one serve the new site in one
// click, or the agent saves one itself: a login the user gave it in the conversation, or a new account whose password
// Apex creates. It only ever receives entry metadata.
import { randomUUID } from 'node:crypto'
import {
  canMatchSubdomains,
  generateVaultPassword,
  normalizeLoginUrl,
  parseVaultDomains,
  vaultEntryMatchesUrl,
  vaultTargetOrigin,
  type VaultEntrySummary,
  type VaultRequest,
  type VaultRequestAnswer,
  type VaultTypedLogin
} from '../shared/passwordVault'
import type { PasswordVault } from './passwordVault'

/** Below the 60 s some engines allow a tool call. Later, saving the login wakes the conversation up instead. */
export const VAULT_REQUEST_WAIT_MS = 45_000

export interface VaultRequestInput { site?: unknown; label?: unknown; reason?: unknown; username?: unknown; another_account?: unknown; entry_id?: unknown; same_account?: unknown }
export interface VaultSaveInput { site?: unknown; label?: unknown; username?: unknown; vault_password?: unknown; totp_secret?: unknown; notes?: unknown; generate?: unknown; length?: unknown; symbols?: unknown }
export interface VaultRequestContext { conversationId: string; conversationTitle: string; currentUrl?: string; signal?: AbortSignal }
export type VaultRequestResult =
  | { status: 'saved' | 'already_saved'; entries: VaultEntrySummary[]; note: string }
  | { status: 'dismissed' | 'waiting'; note: string }

interface Deps {
  vault: Pick<PasswordVault, 'add' | 'update' | 'list' | 'share' | 'getSummary'>
  changed: (requests: VaultRequest[]) => void
  /** A pop-up just opened: tell a user who is not looking at Apex. */
  opened: (request: VaultRequest) => void
  /** The login was saved after the agent stopped waiting. */
  resume: (request: VaultRequest, entry: VaultEntrySummary) => void
  waitMs?: number
}
type Outcome = { saved: VaultEntrySummary } | { dismissed: true }
interface Pending { request: VaultRequest; anotherAccount: boolean; sameAccount: boolean; waiters: Set<(outcome: Outcome) => void> }

/** Agent-written text shown to the user: one line, no control or bidirectional override characters. */
const line = (value: unknown, max: number): string => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
  : ''
const covers = (entry: VaultEntrySummary, domains: readonly string[]) => domains.every(domain => vaultEntryMatchesUrl(entry, `https://${domain}`))
const SIGN_IN = 'Sign in with browser_vault_fill and the matching entry_id. Passwords and 2FA secrets are never returned.'
const saved = (status: 'saved' | 'already_saved', entries: VaultEntrySummary[], note = SIGN_IN): VaultRequestResult => ({ status, entries, note })
const siteOf = (site: unknown, context: VaultRequestContext): string => {
  const named = line(site, 2048) || vaultTargetOrigin(context.currentUrl)?.hostWithPort
  if (!named) throw new Error('Indique le site (domaine ou adresse de connexion).')
  return named
}
const loginUrlOf = (site: string) => /^https?:\/\//i.test(site) ? normalizeLoginUrl(site) : undefined

export class VaultRequests {
  private pending = new Map<string, Pending>()

  constructor(private deps: Deps) {}

  list(): VaultRequest[] { return [...this.pending.values()].map(item => item.request) }

  async request(input: VaultRequestInput, context: VaultRequestContext): Promise<VaultRequestResult> {
    const site = siteOf(input.site, context)
    const domains = parseVaultDomains(site), anotherAccount = input.another_account === true
    const known = anotherAccount ? [] : this.deps.vault.list().filter(entry => covers(entry, domains))
    if (known.length) return saved('already_saved', known)
    const reuse = input.entry_id === undefined ? undefined : this.reusable(input.entry_id, site, domains)

    let item = [...this.pending.values()].find(open => open.request.conversationId === context.conversationId)
    if (item && (item.request.domains.join() !== domains.join() || (reuse && reuse.entryId !== item.request.reuse?.entryId))) {
      throw new Error(`Une fenêtre est déjà ouverte pour ${item.request.domains[0]}. Attends sa réponse avant d’en demander une autre.`)
    }
    if (!item) {
      const loginUrl = loginUrlOf(site), reason = line(input.reason, 200), username = line(input.username, 320) || reuse?.username
      item = {
        request: {
          id: randomUUID(), conversationId: context.conversationId, conversationTitle: line(context.conversationTitle, 120),
          label: line(input.label, 80) || domains[0], domains, ...(loginUrl ? { loginUrl } : {}), ...(reason ? { reason } : {}), ...(username ? { username } : {}), ...(reuse ? { reuse } : {})
        },
        anotherAccount, sameAccount: input.same_account === true, waiters: new Set()
      }
      this.pending.set(item.request.id, item)
      this.changed()
      this.deps.opened(item.request)
    }
    return this.wait(item, context.signal)
  }

  /**
   * The saved login an agent proposes for a new site. A web page can talk an agent into sending a password to the wrong
   * place, and a link or a redirect between two sites proves nothing either (a page can carry anyone's links): only the
   * user's click, in front of the site's real address, lets a password go there.
   */
  private reusable(entryId: unknown, site: string, domains: string[]): NonNullable<VaultRequest['reuse']> {
    const entry = typeof entryId === 'string' ? this.deps.vault.getSummary(entryId) : undefined
    if (!entry?.hasPassword) throw new Error('Aucun mot de passe enregistré sous cet identifiant d’entrée.')
    if (/^http:/i.test(site) || domains.length !== 1 || !canMatchSubdomains(domains[0])) {
      throw new Error('Un mot de passe déjà enregistré ne peut servir qu’à un site HTTPS précis (par exemple login.example.com).')
    }
    return { entryId: entry.id, label: line(entry.label, 120), username: line(entry.username, 320) }
  }

  /**
   * Saves a login without a pop-up. It adds, and may only change again what this same conversation saved: a password
   * the user keeps is never replaced, and the answer never says whether the one given matches it.
   */
  save(input: VaultSaveInput, context: VaultRequestContext): VaultRequestResult {
    const site = siteOf(input.site, context), domains = parseVaultDomains(site), username = line(input.username, 320)
    const given = typeof input.vault_password === 'string' ? input.vault_password : ''
    const totpSecret = typeof input.totp_secret === 'string' && input.totp_secret.trim() ? input.totp_secret.trim() : undefined
    const notes = typeof input.notes === 'string' ? line(input.notes, 500) || undefined : undefined
    if (!username) throw new Error('Indique l’identifiant de ce compte (username).')
    const same = this.deps.vault.list().filter(entry => covers(entry, domains) && entry.username.toLowerCase() === username.toLowerCase())
    const own = same.find(entry => entry.savedBy === context.conversationId)
    const updatingOwnMetadata = !!own && !given && input.generate !== true && (totpSecret !== undefined || notes !== undefined)
    if (!updatingOwnMetadata && !!given === (input.generate === true)) {
      throw new Error('Donne vault_password (reçu de la personne), ou generate:true pour qu’Apex crée le mot de passe.')
    }
    if (same.length && !own) {
      return saved('already_saved', same, 'This username already has a login for this site and nothing was changed: sign in with it. If its password is out of date, tell the user to edit it in the vault (Settings > Vault).')
    }
    const label = line(input.label, 80)
    const password = updatingOwnMetadata ? undefined : (given || generateVaultPassword(Number.isFinite(input.length) ? Number(input.length) : undefined, input.symbols !== false))
    const entry = own
      ? this.deps.vault.update(own.id, { ...(password !== undefined ? { password } : {}), ...(label ? { label } : {}), ...(totpSecret !== undefined ? { totpSecret } : {}), ...(notes !== undefined ? { notes } : {}) }, context.conversationId)
      : this.deps.vault.add({ label: label || domains[0], domains, username, password: password!, ...(totpSecret ? { totpSecret } : {}), ...(notes ? { notes } : {}), loginUrl: loginUrlOf(site) }, context.conversationId)
    // The agent has its login: the pop-up it may have opened for this site is no longer needed.
    const open = [...this.pending.values()].find(item => item.request.conversationId === context.conversationId && covers(entry, item.request.domains))
    if (open && this.pending.delete(open.request.id)) {
      for (const done of [...open.waiters]) done({ saved: entry })
      this.changed()
    }
    return saved('saved', [entry], (given || updatingOwnMetadata) ? SIGN_IN : 'Apex created the password; you cannot read it. On the sign-up form, call browser_vault_fill with username_ref and password_ref, then again with the confirmation field as password_ref, and submit with browser_click. If the site refuses the password, call browser_vault_save again with another length or symbols:false, then fill again.')
  }

  /** Saves what the user typed, or lets the saved login they were shown serve this site. A refusal throws and leaves the pop-up open. */
  answer(id: string, input: VaultRequestAnswer): VaultEntrySummary {
    const item = this.pending.get(id)
    if (!item) throw new Error('Cette demande n’est plus ouverte.')
    const entry = input && 'reuse' in input ? this.share(item, input.reuse) : this.typed(item.request, input)
    // Another conversation asking for the same site gets the login too, instead of a second pop-up.
    for (const other of [...this.pending.values()]) {
      if (other === item || (!other.anotherAccount && covers(entry, other.request.domains))) this.finish(other, { saved: entry })
    }
    this.changed()
    return entry
  }

  private share({ request, sameAccount }: Pending, entryId: string): VaultEntrySummary {
    if (!request.reuse || request.reuse.entryId !== entryId) throw new Error('Cette demande n’est plus ouverte.')
    const { label, domains, loginUrl, username = '' } = request
    return this.deps.vault.share(entryId, { label, domains, loginUrl, username }, sameAccount)
  }

  private typed(request: VaultRequest, input: VaultTypedLogin): VaultEntrySummary {
    if (typeof input?.password !== 'string' || !input.password) throw new Error('Indique le mot de passe.')
    return this.deps.vault.add({
      label: input.label ?? request.label, domains: input.domains ?? request.domains, username: input.username, password: input.password,
      totpSecret: input.totpSecret, allowSubdomains: input.allowSubdomains,
      // A site the user corrected no longer matches the address the agent gave.
      loginUrl: input.domains === undefined || parseVaultDomains(input.domains).join() === request.domains.join() ? request.loginUrl : undefined
    })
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

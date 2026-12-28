// Account-scoped Codex app servers. A managed ChatGPT account gets an isolated CODEX_HOME;
// Codex performs OAuth in the browser and persists credentials itself. Relais reads no auth file.

import { accountModel } from '../shared/accountModels'
import { isAccountColor } from '../shared/accountColors'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { providerOf, type Account, type AccountUsage, type Effort, type ModelOption } from '../shared/types'
import { codexBin, codexEnv } from './env'
import { CodexServer, type CodexRpc } from './codexRpc'
import type { Store } from './store'
import {expectedAccountEmail} from '../shared/onboarding'
import {resetCreditsFrom,usableResetCredits} from '../shared/resetCredits'

const EFFORTS = new Set<Effort>(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
const CODEX_IDLE_STOP_MS = 30 * 60 * 1000
const CODEX_IDLE_RETRY_MS = 60 * 1000
const isTurnActivity = (method: unknown): boolean =>
  typeof method === 'string' && (method === 'turn/started' || method === 'turn/completed' || method === 'turn/plan/updated' || method.startsWith('item/'))

function codexWindows(limits:any) {
  return [limits?.primary,limits?.secondary].filter(w=>typeof w?.usedPercent==='number' && Number.isFinite(w.usedPercent) && w.usedPercent>=0).map(w=>({
    utilization:w.usedPercent/100,resetsAt:Number(w.resetsAt)||0,
    label:w.windowDurationMins>=10080?'7 jours':w.windowDurationMins===300?'5 heures':w.windowDurationMins?`${w.windowDurationMins/60} heures`:'Utilisation'
  }))
}
function codexSpendWindow(snapshot:any) {
  const remaining=snapshot?.individualLimit?.remainingPercent
  if(typeof remaining!=='number' || !Number.isFinite(remaining) || remaining<0 || remaining>100)return
  return {utilization:1-remaining/100,resetsAt:Number(snapshot.individualLimit.resetsAt)||0}
}
export function codexUsage(result:any,previous?:AccountUsage):AccountUsage|undefined {
  const limits=result?.rateLimits ?? result
  if(!limits)return
  const now=Date.now(),windows=codexWindows(limits)
  const primaryPoolId=previous?.primaryPoolId ?? 'codex'
  const fullRead=Object.hasOwn(result,'rateLimitsByLimitId') || Object.hasOwn(result,'ordinaryUsageAllowed')
  const pool=(id:string,b:any)=>({id,spendWindow:codexSpendWindow(b),name:typeof b?.limitName==='string'?b.limitName:undefined,normalModel:typeof b?.normalModelSlug==='string'?b.normalModelSlug:undefined,
    windows:codexWindows(b),observedAt:now,spendControlReached:typeof b?.spendControlReached==='boolean'?b.spendControlReached:undefined})
  if(!fullRead && limits.limitId && limits.limitId!==primaryPoolId){
    const existing=previous?.pools?.find(p=>p.id===limits.limitId),next=pool(limits.limitId,limits)
    const updated={...next,name:next.name ?? existing?.name,normalModel:next.normalModel ?? existing?.normalModel,
      windows:[...next.windows,...(existing?.windows ?? []).filter(w=>!next.windows.some(recent=>recent.label===w.label))],
      spendWindow:next.spendWindow ?? existing?.spendWindow,spendControlReached:next.spendControlReached ?? existing?.spendControlReached}
    return {...(previous ?? {status:'unavailable',updatedAt:0}),pools:[...(previous?.pools ?? []).filter(p=>p.id!==limits.limitId),updated]}
  }
  if(!windows.length && !fullRead && !limits.individualLimit && typeof limits.spendControlReached!=='boolean')return
  const id=limits.limitId ?? primaryPoolId
  const pools=Object.hasOwn(result,'rateLimitsByLimitId')?Object.entries(result.rateLimitsByLimitId ?? {}).filter(([key,b])=>key!==id && !!b).map(([key,b])=>pool(key,b)):previous?.pools
  const allowed=fullRead?(typeof result.ordinaryUsageAllowed==='boolean'?result.ordinaryUsageAllowed:null):previous?.ordinaryUsageAllowed
  const selected=fullRead?windows:[...windows,...(previous?.windows ?? []).filter(w=>!windows.some(next=>next.label===w.label))]
  const spendWindow=codexSpendWindow(limits) ?? (fullRead?undefined:previous?.spendWindow)
  const spendControlReached=typeof limits.spendControlReached==='boolean'?limits.spendControlReached:fullRead?undefined:previous?.spendControlReached
  const full=selected.filter(w=>w.utilization>=1 && w.resetsAt*1000>now)
  const resetTimes=full.map(w=>w.resetsAt)
  if(spendWindow && (spendControlReached || spendWindow.utilization>=1) && spendWindow.resetsAt*1000>now)resetTimes.push(spendWindow.resetsAt)
  return {status:allowed===true?'allowed':allowed===false || full.length?'rejected':'allowed',
    resetsAt:resetTimes.length?Math.max(...resetTimes):undefined,
    fiveHour:selected.find(w=>w.label==='5 heures'),sevenDay:selected.find(w=>w.label==='7 jours'),
    spendWindow,spendControlReached,
    windows:selected,primaryPoolId:id,pools,ordinaryUsageAllowed:allowed,ordinaryObservedAt:fullRead?now:previous?.ordinaryObservedAt,
    isUsingOverage:allowed===true && full.length>0,updatedAt:now}
}

export interface CodexAccountDeps {
  store: Store
  changed: () => void
  openLogin: (url: string) => Promise<void>
  spawn?: (account: Account) => Promise<CodexRpc>
  browserArgs?: (accountId: string) => Promise<{args: string[]; env: NodeJS.ProcessEnv}>
  /** Finds the engine, preparing the pinned official one when it is missing. */
  resolveBin?: () => Promise<string | null>
  /** The user's saved default effort, used as each account's preferred effort. */
  defaultEffort?: () => Effort
  /** Detaches idle native threads before rotating their server. False leaves active work untouched. */
  releaseIdle?: (accountId:string) => boolean
  /** True when the user enabled the engine telemetry opt-out switch. */
  silenceTelemetry?: () => boolean
}

export class CodexAccounts {
  private servers = new Map<string, Promise<CodexRpc>>()
  private started = new Set<CodexRpc>()
  private refreshes = new Map<string, Promise<void>>()
  private outdatedServers=new Set<string>()
  private logins = new Map<string, { id: string; timer: NodeJS.Timeout }>()
  private resetting = new Set<string>()
  private serverActivity = new Map<string, { generation: Promise<CodexRpc>; ranTurn: boolean; lastActivityAt: number; commands: Set<string>; timer?: NodeJS.Timeout }>()
  /** A reset without a definitive outcome (lost reply or error, which may come after ChatGPT redeemed it).
   *  For a day, every retry resends this same attempt (key and credit): the server replays its outcome. */
  private resetAttempts = new Map<string, { key: string; creditId?: string; at: number }>()
  onNotification?: (accountId: string, method: string, params: any) => void
  onRequest?: (accountId: string, server: CodexRpc, request: any) => void
  onExit?: (accountId: string, server: CodexRpc) => void
  silenceTelemetry?: () => boolean
  private disposed = false

  constructor(private deps: CodexAccountDeps) {
    this.silenceTelemetry = deps.silenceTelemetry
  }

  private account(id: string): Account {
    const a = this.deps.store.account(id)
    if (!a || providerOf(a) !== 'codex') throw new Error('Compte ChatGPT introuvable')
    return a
  }

  private patch(id: string, p: Partial<Account>): void {
    if (!this.deps.store.patchAccount(id, p)) return
    this.deps.changed()
  }

  async server(id: string): Promise<CodexRpc> {
    if (this.disposed) throw new Error('Relais est en cours de fermeture')
    let pending = this.servers.get(id)
    if (!pending) {
      const generation=this.launch(id,()=>!this.disposed && this.servers.get(id)===generation)
      pending = generation
      this.servers.set(id, pending)
      pending.catch(() => { if (this.servers.get(id) === pending) this.servers.delete(id) })
    }
    return pending
  }

  private async launch(id: string,valid:()=>boolean): Promise<CodexRpc> {
    const account = this.account(id)
    let server: CodexRpc
    if (this.deps.spawn) server = await this.deps.spawn(account)
    else {
      const bin = await (this.deps.resolveBin ?? codexBin)()
      if (!bin) throw new Error('Le moteur ChatGPT n’a pas pu être préparé. Vérifie ta connexion et réessaie.')
      const local = await this.deps.browserArgs?.(account.id)
      const telemetryArgs = this.silenceTelemetry?.() ? ['-c', 'analytics.enabled=false'] : []
      server = new CodexServer(bin, {...await codexEnv(account.configDir), ...local?.env}, [...(local?.args ?? []), ...telemetryArgs])
    }
    if(!valid()){await server.stop();throw new Error('Connexion Codex annulée.')}
    server.on('notification', (msg: any) => {
      if (!valid()) return
      if (isTurnActivity(msg.method)) this.noteTurnActivity(id, msg)
      if (msg.method === 'account/login/completed') void this.loginCompleted(id, msg.params)
      if (msg.method === 'account/rateLimits/updated') this.applyUsage(id, msg.params)
      this.onNotification?.(id, msg.method, msg.params)
    })
    server.on('request', (req: any) => {
      if (!valid()) { server.reject(req.id, 'Cette connexion Codex est en cours de fermeture'); return }
      this.noteTurnActivity(id)
      if (this.onRequest) this.onRequest(id, server, req)
      else server.reject(req.id, 'Cette demande Codex n’est pas prise en charge')
    })
    server.on('exit', () => {
      this.started.delete(server)
      if (valid()) {
        this.clearIdleTimer(id)
        this.servers.delete(id)
        this.outdatedServers.delete(id)
        this.clearLogin(id)
        this.patch(id, { loginPending: false })
      }
      this.onExit?.(id, server)
    })
    this.started.add(server)
    try { await server.start() } catch (error) { this.started.delete(server); throw error }
    if (!valid()) { await server.stop(); throw new Error('Connexion Codex annulée.') }
    return server
  }

  private bootstrapping: Promise<void> | null = null

  /** Import the ChatGPT app's existing login without reading or copying its credential file. One
   *  run at a time (the window and iPhone access can both ask at launch). */
  bootstrap(): Promise<void> {
    if (!this.bootstrapping) {
      const task = this.doBootstrap().finally(() => { if (this.bootstrapping === task) this.bootstrapping = null })
      this.bootstrapping = task
    }
    return this.bootstrapping
  }

  private async doBootstrap(): Promise<void> {
    if (this.deps.store.state.accounts.some((a) => providerOf(a) === 'codex' && a.kind === 'cli')) return
    if (!await codexBin()) return
    const a: Account = { id: 'codex-cli', provider: 'codex', label: 'ChatGPT', letter: 'C', color: '#4B9485', kind: 'cli', configDir: null, loggedIn: false }
    this.deps.store.state.accounts.push(a)
    try {
      await this.refresh(a.id)
      if (!this.account(a.id).loggedIn) throw new Error('Aucune connexion ChatGPT existante')
    } catch {
      await this.close(a.id)
      this.deps.store.state.accounts = this.deps.store.state.accounts.filter((x) => x.id !== a.id)
    }
    this.deps.store.save()
    this.deps.changed()
  }

  create(input: { label: string; letter: string; color: string;expectedEmail?:string }): Account {
    const expectedEmail=expectedAccountEmail(input.expectedEmail)
    const id = `codex-${randomUUID().slice(0, 12)}`
    const dir = join(this.deps.store.dir, 'codex-profiles', id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    // No shared auth file, database or session directory. No API-key fallback.
    writeFileSync(join(dir, 'config.toml'), 'forced_login_method = "chatgpt"\n', { mode: 0o600, flag: 'wx' })
    const a: Account = {
      id, provider: 'codex', kind: 'profile', configDir: dir, loggedIn: false,
      expectedEmail,
      label: input.label.trim() || 'ChatGPT', letter: (input.letter.trim()[0] || 'C').toUpperCase(), color: isAccountColor(input.color) ? input.color : '#4B9485'
    }
    this.deps.store.state.accounts.push(a)
    this.deps.store.save()
    this.deps.changed()
    return a
  }

  refresh(id: string): Promise<void> {
    let p = this.refreshes.get(id)
    if (!p) {
      const task = this.doRefresh(id).finally(() => { if (this.refreshes.get(id) === task) this.refreshes.delete(id) })
      p = task
      this.refreshes.set(id, p)
    }
    return p
  }

  /** Processes that run the commands of every conversation of their account. */
  processes(): number[] { return [...this.started].flatMap((server) => server.pid ?? []) }

  engineChanged():void {for(const id of this.servers.keys())this.outdatedServers.add(id)}

  private async doRefresh(id: string): Promise<void> {
    try {
      if(this.outdatedServers.has(id) && this.deps.releaseIdle?.(id)) {
        this.outdatedServers.delete(id)
        await this.close(id)
      }
      const server = await this.server(id)
      const r = await server.call('account/read', {})
      const expected = this.account(id).email
      const email = r.account?.email
      if (r.account?.type !== 'chatgpt') {
        this.patch(id, { loggedIn: false, checkedAt: Date.now(), error: undefined })
        return
      }
      if (expected && email && expected.toLowerCase() !== email.toLowerCase()) {
        throw new Error(`Codex est connecté à ${email}, mais ce profil correspond à ${expected}. Reconnecte le bon compte.`)
      }
      this.patch(id, { loggedIn: true, email: email ?? undefined, subscriptionType: r.account.planType, checkedAt: Date.now(), error: undefined })
      const models:any[]=[],cursors=new Set<string>()
      let cursor:string|undefined
      do {
        const page=await server.call('model/list',{limit:100,...(cursor?{cursor}:{})})
        if(!Array.isArray(page?.data))throw Error('Catalogue des modèles Codex indisponible.')
        models.push(...page.data)
        cursor=typeof page.nextCursor==='string' && page.nextCursor?page.nextCursor:undefined
        if(cursor && (cursors.has(cursor) || cursors.size>=100))throw Error('Pagination du catalogue Codex invalide.')
        if(cursor)cursors.add(cursor)
      } while(cursor)
      const options: ModelOption[] = models.filter((m: any) => !m.hidden).map((m: any) => ({
        value: String(m.model ?? m.id), label: String(m.displayName ?? m.model ?? m.id), description: m.description,
        efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort).filter((e: any) => EFFORTS.has(e)),
        defaultEffort: EFFORTS.has(m.defaultReasoningEffort) ? m.defaultReasoningEffort : 'high'
      }))
      const primary = models.find((m: any) => m.isDefault && !m.hidden)
      const defaultModel = accountModel({ ...this.account(id), models: options, defaultModel: primary?.model ?? primary?.id })
      this.patch(id, { models: options, defaultModel, defaultEffort: this.deps.defaultEffort?.() ?? 'xhigh' })
      this.applyUsage(id, await server.call('account/rateLimits/read', {}))
    } catch (e) {
      this.patch(id, { error: (e as Error).message, checkedAt: Date.now() })
      throw e
    }
  }

  async verifyIdentity(id: string): Promise<CodexRpc> {
    const server = await this.server(id)
    const r = await server.call('account/read', {})
    const account = this.account(id)
    if (r.account?.type !== 'chatgpt') throw new Error('Connecte ce compte avec « Se connecter avec ChatGPT ».')
    if (account.email && r.account.email?.toLowerCase() !== account.email.toLowerCase()) throw new Error('Le compte ChatGPT connecté ne correspond plus à ce profil. Vérifie la connexion dans Comptes.')
    return server
  }

  async login(id: string): Promise<void> {
    this.account(id)
    if ([...this.logins.keys()].some((other) => other !== id)) throw new Error('Termine ou annule la connexion ChatGPT déjà ouverte avant d’en connecter un autre.')
    const server = await this.server(id)
    await this.cancelLogin(id)
    this.patch(id, { loginPending: true, error: undefined })
    try {
      const r = await server.call('account/login/start', { type: 'chatgpt' })
      if (r.type !== 'chatgpt' || typeof r.authUrl !== 'string') throw new Error('Codex n’a pas fourni de page de connexion ChatGPT')
      const url = new URL(r.authUrl)
      if (url.protocol !== 'https:' || !['auth.openai.com', 'auth0.openai.com', 'chatgpt.com'].includes(url.hostname)) throw new Error('Adresse de connexion OpenAI inattendue')
      this.logins.set(id, { id: r.loginId, timer: setTimeout(() => void this.cancelLogin(id).catch(() => undefined), 10 * 60 * 1000) })
      await this.deps.openLogin(url.href)
    } catch (e) {
      await this.cancelLogin(id).catch(() => undefined)
      this.patch(id, { loginPending: false, error: (e as Error).message })
      throw e
    }
  }

  private clearLogin(id: string): void {
    const login = this.logins.get(id)
    if (login) clearTimeout(login.timer)
    this.logins.delete(id)
  }

  async cancelLogin(id: string): Promise<void> {
    const login = this.logins.get(id)
    this.clearLogin(id)
    if (login) {
      const server = await this.server(id)
      await server.call('account/login/cancel', { loginId: login.id }).catch(() => undefined)
    }
    this.patch(id, { loginPending: false })
  }

  private async loginCompleted(id: string, params: any): Promise<void> {
    const login = this.logins.get(id)
    if (!login || (params.loginId && login.id !== params.loginId)) return
    this.clearLogin(id)
    this.patch(id, { loginPending: false, error: params.success ? undefined : String(params.error ?? 'Connexion annulée') })
    if (params.success) {
      // A deliberate reconnect can change the email of this isolated profile.
      this.patch(id, { email: undefined })
      await this.refresh(id).catch(() => undefined)
    }
  }

  applyUsage(id: string, result: unknown): void {
    const usage = codexUsage(result,this.account(id).usage), resetCredits = resetCreditsFrom(result)
    if (usage || resetCredits !== undefined) this.patch(id, { ...(usage ? { usage } : {}), ...(resetCredits !== undefined ? { resetCredits: resetCredits ?? undefined } : {}) })
  }

  /** Spends one free limit reset, the one that expires first, then rereads the limits. */
  async useResetCredit(id: string): Promise<'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'> {
    this.resetting.add(id)
    try {
      const server = await this.verifyIdentity(id)
      // A fresh list: a reset spent in the ChatGPT app since the last read is never sent again.
      const fresh = await server.call('account/rateLimits/read', {})
      this.applyUsage(id, fresh)
      if ((fresh?.rateLimitResetCredits?.credits ?? []).some?.((credit: any) => credit?.status === 'redeeming')) throw new Error('Un reset est déjà en cours chez ChatGPT. Vérifie les limites dans un instant.')
      const { count, credits } = usableResetCredits(this.account(id)), last = this.resetAttempts.get(id)
      const held = last && Date.now() - last.at < 86400000 ? last : undefined
      if (!held && !count) return 'noCredit'
      const attempt = held ?? { key: randomUUID(), creditId: credits[0]?.id, at: Date.now() }
      this.resetAttempts.set(id, attempt)
      const r = await server.call('account/rateLimitResetCredit/consume', { idempotencyKey: attempt.key, ...(attempt.creditId ? { creditId: attempt.creditId } : {}) })
      const outcome = r?.outcome
      if (!['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'].includes(outcome)) throw new Error('Réponse inattendue de ChatGPT : vérifie les limites avant de réessayer.')
      this.resetAttempts.delete(id)
      this.applyUsage(id, await server.call('account/rateLimits/read', {}).catch(() => undefined))
      return outcome
    } finally { this.resetting.delete(id) }
  }

  async logout(id: string): Promise<void> {
    const a = this.account(id)
    if (a.kind !== 'profile') throw new Error('La connexion de l’app ChatGPT se gère dans l’app ChatGPT.')
    await this.cancelLogin(id)
    const server = await this.server(id)
    await server.call('account/logout', {})
    this.patch(id, { loggedIn: false, usage: undefined })
    await this.close(id)
  }

  async remove(id: string): Promise<void> {
    const a = this.account(id)
    await this.cancelLogin(id)
    if (a.kind === 'profile') await this.logout(id)
    await this.close(id)
    // Retain the profile directory and all its conversations. Never remove ~/.codex or shared app data.
    this.deps.store.state.accounts = this.deps.store.state.accounts.filter((x) => x.id !== id)
    if (this.deps.store.state.prefs.defaultAccountId === id) this.deps.store.state.prefs.defaultAccountId = this.deps.store.state.accounts[0]?.id
    this.deps.store.save()
    this.deps.changed()
  }

  private noteTurnActivity(id: string, message?: { method: string; params?: any }): void {
    const generation = this.servers.get(id)
    if (!generation || this.disposed) return
    const existing = this.serverActivity.get(id)
    if (existing?.timer) clearTimeout(existing.timer)
    // A command can outlive its turn (a dev server), and it dies with the server: the idle stop waits for its end.
    const commands = existing?.generation === generation ? existing.commands : new Set<string>(), item = message?.params?.item
    if (item?.type === 'commandExecution') {
      if (message!.method === 'item/started') commands.add(item.id)
      else if (message!.method === 'item/completed') commands.delete(item.id)
    }
    this.serverActivity.set(id, { generation, ranTurn: true, lastActivityAt: Date.now(), commands })
    this.scheduleIdleStop(id, CODEX_IDLE_STOP_MS)
  }

  private scheduleIdleStop(id: string, delayMs: number): void {
    const entry = this.serverActivity.get(id)
    if (!entry || !entry.ranTurn || this.disposed) return
    if (entry.timer) clearTimeout(entry.timer)
    entry.timer = setTimeout(() => {
      entry.timer = undefined
      void this.tryIdleStop(id, entry.generation)
    }, delayMs)
    entry.timer.unref?.()
  }

  private async tryIdleStop(id: string, generation: Promise<CodexRpc>): Promise<void> {
    if (this.disposed) return
    const entry = this.serverActivity.get(id)
    if (!entry || entry.generation !== generation || this.servers.get(id) !== generation || !entry.ranTurn) return
    const remaining = entry.lastActivityAt + CODEX_IDLE_STOP_MS - Date.now()
    if (remaining > 0) { this.scheduleIdleStop(id, remaining); return }
    // An answer still expected (a history, a copy, a list): the server stays for it.
    const server = await generation.catch(() => undefined)
    if (this.disposed || this.serverActivity.get(id) !== entry || this.servers.get(id) !== generation) return
    if (server?.waiting || entry.commands.size || !this.deps.releaseIdle || this.logins.has(id) || this.refreshes.has(id) || this.resetting.has(id)) {
      this.scheduleIdleStop(id, CODEX_IDLE_RETRY_MS)
      return
    }
    if (!this.deps.releaseIdle(id)) {
      this.scheduleIdleStop(id, CODEX_IDLE_RETRY_MS)
      return
    }
    this.clearIdleTimer(id)
    await this.close(id)
  }

  private clearIdleTimer(id: string): void {
    const entry = this.serverActivity.get(id)
    if (entry?.timer) clearTimeout(entry.timer)
    this.serverActivity.delete(id)
  }

  async close(id: string): Promise<void> {
    this.clearIdleTimer(id)
    const pending = this.servers.get(id)
    this.servers.delete(id)
    this.outdatedServers.delete(id)
    if (pending) await pending.then((s) => s.stop()).catch(() => undefined)
  }

  async shutdown(): Promise<void> {
    this.disposed = true
    for (const id of [...this.serverActivity.keys()]) this.clearIdleTimer(id)
    for (const id of this.logins.keys()) this.clearLogin(id)
    await Promise.all([...this.servers.keys()].map((id) => this.close(id)))
  }
}

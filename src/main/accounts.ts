// Claude accounts. Each extra account is a "profile": its own CLAUDE_CONFIG_DIR, hence its own
// keychain entry for the login (the CLI names it after the dir). Relais never reads or stores a
// token: the official `claude auth login` client handles sign-in in the browser.
//
// Everything else (conversations, CLAUDE.md, settings, skills, plugins...) is shared with ~/.claude
// through symbolic links, so a conversation started on one account continues on another.

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { isApiAccount,MODEL_SCOPED_LIMITS,providerOf, usageLimited, type Account, type AccountUsage, type ModelOption, type Provider, type ScopedUsageWindow, type UsageWindow } from '../shared/types'
import { ClaudeProcess } from './claudeProcess'
import { childEnv, claudeBin, claudeHome, cliGlobalConfigPath, dataDir } from './env'
import { claudeConfigFile, readClaudeResetCredits } from './claudeResets'
import type { Store } from './store'
import type { CodexAccounts } from './codexAccounts'
import { applyCloudSelections, readCloudSelections } from './cloudSelections'
import {nativeFastMode} from '../shared/fastMode'
import {expectedAccountEmail} from '../shared/onboarding'
import type {AbliterationAccounts} from './abliterationAccounts'
import type {ExperientialAccounts} from './experientialAccounts'
import type {GrokApiAccounts} from './grokApiAccounts'
import {weeklyApiSpending} from '../shared/apiSpending'
import {BrowserLogin} from './browserLogin'
import {familyForType,isFullQuotaActive,routeProviderAccount,supportsAutoRouting} from '../shared/quota'
import {accountUsagePressure} from '../shared/accountUsage'
import {readJsonFile} from './atomicFile'

/** What a profile shares with ~/.claude. The login (keychain + .claude.json) stays separate. */
export const SHARED_DIRS = ['projects', 'skills', 'plugins', 'agents', 'commands', 'output-styles', 'file-history', 'sessions', 'todos', 'plans']
export const SHARED_FILES = ['CLAUDE.md', 'settings.json', 'keybindings.json']
export const SHARED_ENTRIES = [...SHARED_DIRS, ...SHARED_FILES]

import { ACCOUNT_COLORS, isAccountColor } from '../shared/accountColors'
export { ACCOUNT_COLORS }

interface AuthStatus {
  loggedIn: boolean
  expired?: boolean
  loginExpiresAt?: number
  email?: string
  orgId?: string
  orgName?: string
  subscriptionType?: string
  projectsDirectory?: string
}

function execJson(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    // `claude auth status` exits 1 when logged out but still prints its JSON.
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (_err, stdout) => {
      try {
        resolve(JSON.parse(String(stdout)))
      } catch {
        resolve(null)
      }
    })
  })
}

export function isLimited(a: Account, now = Date.now()): boolean {
  return usageLimited(a.usage, now)
}

/** The answer of the CLI's `get_usage` (the numbers behind the app's usage ring) as gauges. */
export function usageFromProbe(r: Record<string, any>): AccountUsage | null {
  const rl = r?.rate_limits
  if (!rl || typeof rl !== 'object') return null
  const win = (x: any): UsageWindow | undefined => {
    if (!x || typeof x.utilization !== 'number' || !Number.isFinite(x.utilization) || x.utilization<0) return undefined
    const t = Date.parse(String(x.resets_at ?? ''))
    if(x.utilization===0 && Number.isNaN(t))return undefined
    return { utilization: x.utilization / 100, resetsAt: Number.isNaN(t) ? 0 : Math.round(t / 1000) }
  }
  const fiveHour = win(rl.five_hour)
  const sevenDay = win(rl.seven_day)
  const scoped = scopedWindows(rl)
  const full = [
    ['five_hour', fiveHour],
    ['seven_day', sevenDay]
  ].find(([, w]) => w && (w as UsageWindow).utilization >= 1) as [string, UsageWindow] | undefined
  return {
    status: full ? 'rejected' : 'allowed',
    rateLimitType: full?.[0],
    resetsAt: full?.[1].resetsAt,
    fiveHour,
    sevenDay,
    isUsingOverage: false,
    updatedAt: Date.now(),
    ...(scoped ? { scoped } : {})
  }
}

/** Per-model weekly limits (`limits` rows of kind weekly_scoped, e.g. Fable « up to 50% of your weekly limit »). */
export function scopedWindows(rl: Record<string, any>): ScopedUsageWindow[] | undefined {
  if (!Array.isArray(rl.limits)) return undefined
  const shares = Array.isArray(rl.weekly_scoped_shares) ? rl.weekly_scoped_shares : []
  return rl.limits.flatMap((limit: any, index: number): ScopedUsageWindow[] => {
    const label = limit?.scope?.model?.display_name, percent = Number(limit?.percent), resetsAt = Date.parse(String(limit?.resets_at ?? ''))
    if (limit?.kind !== 'weekly_scoped' || typeof label !== 'string' || !label.trim() || !Number.isFinite(percent) || percent < 0 || !Number.isFinite(resetsAt)) return []
    const share = Number(shares.find((row: any) => row?.limit_index === index)?.allowance_percent_of_weekly)
    return [{ label: label.trim(), utilization: percent / 100, resetsAt: Math.round(resetsAt / 1000), ...(Number.isFinite(share) && share > 0 && share <= 100 ? { sharePercent: share } : {}) }]
  })
}

/** A running engine gives an account's usage; its models and fast mode are read this often by starting one. */
const FULL_PROBE_MS=30*60_000

export class Accounts {
  antigravity?: import('./antigravity').Antigravity
  grok?: import('./grok').Grok
  onUsageUpdated?: (accountId: string) => void
  private authRevisions=new Map<string,number>()
  private disposed=false
  private probes=new Set<ClaudeProcess>()
  private loginRequests=new Map<string,Promise<void>>()
  /** Email an account had before a reconnect started: signing in with another one is reported. */
  private reconnecting=new Map<string,string>()
  private bootstrapping: Promise<void> | null = null
  private browserLogin:BrowserLogin
  codex?: CodexAccounts
  abliteration?:AbliterationAccounts
  experiential?:ExperientialAccounts
  grokApi?:GrokApiAccounts
  apiService(account:Account):AbliterationAccounts|ExperientialAccounts|GrokApiAccounts|undefined {return account.provider==='experiential'?this.experiential:account.provider==='abliteration'?this.abliteration:account.provider==='grok-api'?this.grokApi:undefined}

  constructor(
    private store: Store,
    private changed: () => void,
    loginOptions?:{open:(url:string)=>Promise<void>;spawn?:typeof import('node:child_process').spawn}
  ) {
    this.browserLogin=new BrowserLogin({
      ...loginOptions,
      open:loginOptions?.open ?? (url=>new Promise<void>((resolve,reject)=>execFile('/usr/bin/open',[url],error=>error?reject(Error('Connexion navigateur indisponible.')):resolve()))),
      finished:(id,error)=>this.loginFinished(id,error)
    })
  }

  list(): Account[] {
    return this.store.state.accounts
  }
  views():Account[] {return this.list().map(a=>providerOf(a)==='abliteration' || providerOf(a)==='grok-api'?{...a,apiSpending:weeklyApiSpending(this.store.state.apiSpending,a.id)}:a)}
  billingRecorded(id:string):void {
    const a=this.get(id)
    if(!isApiAccount(a))return
    this.changed()
    if(!a.checkedAt || Date.now()-a.checkedAt>15000)void this.refreshUsage(id).catch(()=>undefined)
  }

  get(id: string | null | undefined): Account | undefined {
    return this.store.account(id)
  }
  private authRevision(id:string):number {return this.authRevisions.get(id) ?? 0}
  /** Changes when the account signs in, out or to someone else: an engine started before then no longer speaks for it. */
  signIn(id:string):string {const a=this.get(id);return JSON.stringify([this.authRevision(id),a?.email,a?.orgId,a?.configDir])}
  /** Asks an engine already running on the account for its usage. Undefined when none can answer apart from its turn. */
  runningUsage?:(id:string)=>Promise<Record<string,unknown>>|undefined
  /** Last start of an engine to read an account's models, fast mode and usage together. */
  private probedAt=new Map<string,number>()
  /** True while the account still exists and no newer login, cancel or logout superseded this attempt. */
  private authGuard(id:string):()=>boolean {const revision=this.authRevision(id);return ()=>!this.disposed && !!this.get(id) && this.authRevision(id)===revision}
  private invalidateAuth(id:string):void {this.authRevisions.set(id,this.authRevision(id)+1)}
  private async loginFinished(id:string,error?:string):Promise<void> {
    const valid=this.authGuard(id)
    const wanted=this.reconnecting.get(id);this.reconnecting.delete(id)
    if(!valid())return
    let notice:string|undefined
    if(!error) {
      try {
        const account=await this.check(id)
        if(!account?.loggedIn)error='La connexion n’a pas pu être vérifiée. Réessaie.'
        else if(wanted && account.email && account.email.toLowerCase()!==wanted.toLowerCase())notice=this.store.state.prefs.language==='en'
          ?`Signed in as ${account.email}, not ${wanted}. If that is not the account you wanted, use Reconnect in Options and choose ${wanted}.`
          :`Connecté avec ${account.email} au lieu de ${wanted}. Si ce n’est pas le bon compte, utilise Reconnecter dans Options et choisis ${wanted}.`
      }
      catch {error='La connexion n’a pas pu être vérifiée. Réessaie.'}
    }
    if(!valid())return
    this.store.patchAccount(id,{loginPending:false,error:error ?? notice});this.changed()
    if(!error)void this.refreshUsage(id).catch(()=>{})
  }

  defaultAccount(provider: Provider = 'claude'): Account | undefined {
    const prefs = this.store.state.prefs
    const selected = this.get(prefs.defaultAccountId)
    const candidates = this.list().filter((a) => providerOf(a) === provider)
    return (selected && providerOf(selected) === provider ? selected : undefined) ?? candidates.find((a) => a.loggedIn) ?? candidates[0]
  }

  /** First launch: offer the login the plain `claude` command already has as account A. */
  bootstrap(): Promise<void> {
    if (!this.bootstrapping) this.bootstrapping = this.doBootstrap().finally(() => (this.bootstrapping = null))
    return this.bootstrapping
  }

  /** The environment the plain `claude` command uses (remote.defaultEnvironmentId of the shared settings). */
  private sharedCloudEnv(): string | undefined {
    const v = (readJsonFile(join(claudeHome(), 'settings.json')) as { remote?: { defaultEnvironmentId?: unknown } } | null | undefined)?.remote?.defaultEnvironmentId
    return typeof v === 'string' && v.startsWith('env_') ? v : undefined
  }

  private async doBootstrap(): Promise<void> {
    this.syncCloudSelections()
    const cli = this.list().find((a) => a.kind === 'cli' && providerOf(a) === 'claude')
    if (cli && !cli.cloudEnvId) {
      const env = this.sharedCloudEnv()
      if (env) this.store.patchAccount(cli.id, { cloudEnvId: env })
    }
    if (cli) return
    const st = await this.authStatus(null)
    if (!st?.loggedIn || this.list().some((a) => a.kind === 'cli' && providerOf(a) === 'claude')) return
    const letter = (st.email?.[0] ?? 'A').toUpperCase()
    const account: Account = {
      id: 'cli',
      label: st.email?.split('@')[0] ?? 'Compte principal',
      letter,
      color: ACCOUNT_COLORS[0],
      kind: 'cli',
      configDir: null,
      loggedIn: true,
      email: st.email,
      orgId: st.orgId,
      orgName: st.orgName,
      subscriptionType: st.subscriptionType,
      accountUuid: this.readAccountUuid(null),
      checkedAt: Date.now(),
      cloudEnvId: this.sharedCloudEnv()
    }
    this.store.state.accounts.unshift(account)
    if (!this.store.state.prefs.defaultAccountId) this.store.state.prefs.defaultAccountId = account.id
    this.store.save()
    this.changed()
  }

  profileDir(id: string): string {
    return join(dataDir(), 'profiles', id)
  }

  /**
   * Makes sure every shared entry of a profile is a link to ~/.claude.
   * - A shared folder missing from ~/.claude (plans, todos...) is created there empty, so what the CLI
   *   writes on one account is seen from the others.
   * - A real file that replaced a link (some tools save by rename) is kept aside, the link restored.
   * - A real folder in the profile has its entries moved into ~/.claude (never over an existing one),
   *   whatever is left is kept aside, and the link is restored. Nothing is ever overwritten or deleted.
   */
  ensureProfileLinks(dir: string): string[] {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const home = claudeHome()
    const problems: string[] = []
    for (const name of SHARED_ENTRIES) {
      const isDir = SHARED_DIRS.includes(name)
      const target = join(home, name)
      const link = join(dir, name)
      if (!existsSync(target)) {
        if (!isDir) continue
        mkdirSync(target, { recursive: true })
      }
      let st: ReturnType<typeof lstatSync> | null = null
      try {
        st = lstatSync(link)
      } catch {
        st = null
      }
      try {
        if (!st) {
          symlinkSync(target, link)
        } else if (st.isSymbolicLink()) {
          if (readlinkSync(link) !== target) {
            unlinkSync(link)
            symlinkSync(target, link)
          }
        } else if (st.isFile()) {
          renameSync(link, `${link}.relais-ecart-${Date.now()}`)
          symlinkSync(target, link)
        } else if (st.isDirectory() && isDir) {
          for (const child of readdirSync(link)) {
            if (!existsSync(join(target, child))) renameSync(join(link, child), join(target, child))
          }
          if (readdirSync(link).length) renameSync(link, `${link}.relais-ecart-${Date.now()}`)
          else rmdirSync(link)
          symlinkSync(target, link)
        } else {
          problems.push(`${name} n’est pas un lien vers ~/.claude dans le profil`)
        }
      } catch (e) {
        problems.push(`${name} : ${(e as Error).message}`)
      }
    }
    return problems
  }

  async create(input: { label: string; letter: string; color: string; provider?: Provider;expectedEmail?:string;apiKey?:string }): Promise<Account> {
    if(input.provider==='experiential' || input.provider==='abliteration' || input.provider==='grok-api') {
      const service=input.provider==='experiential'?this.experiential:input.provider==='grok-api'?this.grokApi:this.abliteration
      if(!service)throw Error(`Connexion ${input.provider==='experiential'?'Experiential':input.provider==='grok-api'?'Grok API':'Abliteration'} indisponible.`)
      return service.create({...input,apiKey:input.apiKey ?? ''})
    }
    const expectedEmail=expectedAccountEmail(input.expectedEmail)
    if (input.provider === 'codex') {
      if (!this.codex) throw new Error('Moteur ChatGPT indisponible')
      return this.codex.create(input)
    }
    const id = `p-${randomUUID().slice(0, 8)}`
    const dir = this.profileDir(id)
    this.ensureProfileLinks(dir)
    const account: Account = {
      id,
      label: input.label.trim() || 'Compte',
      letter: (input.letter.trim()[0] ?? 'X').toUpperCase(),
      color: isAccountColor(input.color) ? input.color : ACCOUNT_COLORS[this.list().length % ACCOUNT_COLORS.length],
      kind: 'profile',
      configDir: dir,
      expectedEmail,
      loggedIn: false
    }
    this.store.state.accounts.push(account)
    this.store.save()
    this.changed()
    return account
  }

  update(id: string, patch: Partial<Pick<Account, 'label' | 'letter' | 'color' | 'cloudEnvId'|'expectedEmail'>>): void {
    const clean: Partial<Account> = {}
    if (patch.label !== undefined) clean.label = patch.label.trim() || 'Compte'
    if (patch.letter !== undefined) clean.letter = (patch.letter.trim()[0] ?? 'X').toUpperCase()
    if (patch.color !== undefined) {
      if (!isAccountColor(patch.color)) throw new Error('Couleur de compte invalide.')
      clean.color = patch.color
    }
    if(patch.expectedEmail!==undefined)clean.expectedEmail=expectedAccountEmail(patch.expectedEmail)
    if (patch.cloudEnvId !== undefined) {
      const v = patch.cloudEnvId.trim()
      if (v && !/^env_[A-Za-z0-9]{8,64}$/.test(v)) throw new Error('Un identifiant d’environnement ressemble à env_01… (copie-le depuis claude.ai/code)')
      clean.cloudEnvId = v || undefined
    }
    this.store.patchAccount(id, clean)
    this.changed()
  }

  async authStatus(configDir: string | null): Promise<AuthStatus | null> {
    const bin = await claudeBin()
    if (!bin) return null
    const json = await execJson(bin, ['auth', 'status', '--json'], await childEnv(configDir), 20000)
    if (!json) return null
    const rawExpires = typeof json.loginExpiresAt === 'string' ? Date.parse(json.loginExpiresAt) : NaN
    const loginExpiresAt = Number.isFinite(rawExpires) ? rawExpires : undefined
    const expired = json.loggedIn === true && loginExpiresAt !== undefined && loginExpiresAt <= Date.now()
    const status: AuthStatus = { loggedIn: json.loggedIn === true && !expired, ...(expired ? { expired: true } : {}), ...(loginExpiresAt !== undefined ? { loginExpiresAt } : {}) }
    for (const key of ['email', 'orgId', 'orgName', 'subscriptionType', 'projectsDirectory'] as const) {
      status[key] = typeof json[key] === 'string' ? json[key] : undefined
    }
    return status
  }

  /** The account UUID, read from the CLI's config file (no secret in it). Used to match desktop sessions. */
  readAccountUuid(configDir: string | null): string | undefined {
    const file = configDir ? join(configDir, '.claude.json') : cliGlobalConfigPath()
    const u = (readJsonFile(file) as { oauthAccount?: { accountUuid?: unknown } } | null | undefined)?.oauthAccount?.accountUuid
    return typeof u === 'string' ? u : undefined
  }

  async check(id: string): Promise<Account | undefined> {
    this.syncCloudSelections()
    const a = this.get(id)
    if (!a) return undefined
    if(a.provider==='antigravity'){await this.antigravity?.refresh(id);return this.get(id)}
    if(a.provider==='grok'){await this.grok?.refresh(id);return this.get(id)}
    if(isApiAccount(a)){await this.apiService(a)!.check(id);return this.get(id)}
    if (providerOf(a) === 'codex') { await this.codex!.refresh(id); return this.get(id) }
    const revision=this.authRevision(id)
    if (a.kind === 'profile' && a.configDir) this.ensureProfileLinks(a.configDir)
    const st = await this.authStatus(a.configDir)
    if(this.disposed || !this.get(id) || this.authRevision(id)!==revision)return this.get(id)
    if (!st) {
      this.store.patchAccount(id, { error: 'claude introuvable ou sans réponse', checkedAt: Date.now() })
      this.changed()
      return this.get(id)
    }
    const patch: Partial<Account> = {
      loggedIn: st.loggedIn,
      loginExpiresAt: st.loggedIn ? st.loginExpiresAt : undefined,
      checkedAt: Date.now(),
      error: st.expired ? 'Session expirée. Clique sur Se reconnecter.' : undefined
    }
    if(!st.loggedIn || st.email!==a.email || st.orgId!==a.orgId) patch.fastMode=undefined
    if(st.loggedIn && ((a.email && st.email!==a.email) || (a.orgId && st.orgId!==a.orgId)))patch.cloudEnvId=undefined
    if (st.loggedIn) {
      Object.assign(patch, {
        email: st.email,
        orgId: st.orgId,
        orgName: st.orgName,
        subscriptionType: st.subscriptionType,
        accountUuid: this.readAccountUuid(a.configDir) ?? a.accountUuid
      })
    } else if (st.expired && st.email) {
      patch.email = st.email
    }
    this.store.patchAccount(id, patch)
    this.changed()
    return this.get(id)
  }

  /** Official browser OAuth, with no Terminal window and credentials owned by the native client. */
  login(id:string):Promise<void> {
    const existing=this.loginRequests.get(id);if(existing)return existing
    if(this.get(id)?.loginPending)return Promise.resolve()
    this.invalidateAuth(id)
    const task=this.openLogin(id).finally(()=>this.loginRequests.delete(id));this.loginRequests.set(id,task);return task
  }
  private async openLogin(id: string): Promise<void> {
    const a = this.get(id)
    if (!a) throw new Error('Compte inconnu')
    if(isApiAccount(a))throw Error('Colle la clé API de ce compte dans Réglages.')
    if (providerOf(a) === 'codex') return this.codex!.login(id)
    const valid=this.authGuard(id)
    const bin = await claudeBin()
    if(!valid())throw Error('Connexion annulée.')
    if (!bin) throw new Error('Le moteur Claude doit être préparé depuis l’assistant de configuration.')
    if(a.configDir)this.ensureProfileLinks(a.configDir)
    this.store.patchAccount(id, { loginPending: true, error: undefined })
    this.changed()
    // A reconnect pre-fills the account's last verified email, so the same account signs in again.
    const email=a.expectedEmail ?? a.email
    if(!a.expectedEmail && a.email)this.reconnecting.set(id,a.email);else this.reconnecting.delete(id)
    try {const env=await childEnv(a.configDir);if(!valid())throw Error('Connexion annulée.');await this.browserLogin.start(id,bin,a.configDir ?? claudeHome(),env,email)}
    catch(error){this.reconnecting.delete(id);if(valid()){this.store.patchAccount(id,{loginPending:false,error:(error as Error).message});this.changed()}throw error}
  }
  submitLoginCode(id:string,code:string):void {if(providerOf(this.get(id))!=='claude')throw Error('Choisis une connexion Claude.');this.browserLogin.submitCode(id,code)}
  cancelLogin(id:string):void {this.invalidateAuth(id);this.reconnecting.delete(id);this.browserLogin.cancel(id);this.store.patchAccount(id,{loginPending:false});this.changed()}

  async logout(id: string): Promise<void> {
    const a = this.get(id)
    if(a && isApiAccount(a))return this.apiService(a)!.logout(id)
    if (a && providerOf(a) === 'codex') return this.codex!.logout(id)
    this.cancelLogin(id)
    if (!a || a.kind !== 'profile' || !a.configDir) throw new Error('Seuls les comptes ajoutés dans Relais se déconnectent ici.')
    const bin = await claudeBin()
    if (!bin) throw new Error('Commande claude introuvable')
    await execJson(bin, ['auth', 'logout'], await childEnv(a.configDir), 20000)
    await this.check(id)
  }

  async remove(id: string): Promise<void> {
    const a = this.get(id)
    if (!a) return
    if(isApiAccount(a))return this.apiService(a)!.remove(id)
    if (providerOf(a) === 'codex') return this.codex!.remove(id)
    this.cancelLogin(id)
    if (a.kind === 'profile' && a.configDir) {
      if (a.loggedIn) await this.logout(id).catch(() => undefined)
      // Only the profile's own files go. The shared entries are links to ~/.claude: unlink them one by
      // one first, so nothing below can ever walk into the real conversations.
      if (a.configDir.startsWith(join(dataDir(), 'profiles') + '/') && existsSync(a.configDir)) {
        for (const name of readdirSync(a.configDir)) {
          const p = join(a.configDir, name)
          if (lstatSync(p).isSymbolicLink()) unlinkSync(p)
        }
        rmSync(a.configDir, { recursive: true, force: true })
      }
    }
    this.store.state.accounts = this.list().filter((x) => x.id !== id)
    if (this.store.state.prefs.defaultAccountId === id) this.store.state.prefs.defaultAccountId = this.list()[0]?.id
    this.store.save()
    this.changed()
  }

  /** True when a running engine gave the account's usage, so none had to be started. */
  private async readRunning(id:string):Promise<boolean> {
    const valid=this.authGuard(id),signIn=this.signIn(id),asked=this.runningUsage?.(id)
    if(!asked)return false
    const usage=await asked.then(reply=>usageFromProbe(reply),()=>null)
    if(!valid() || this.signIn(id)!==signIn)return true // Signed out or changed meanwhile: that change reads again.
    if(!usage)return false
    this.adoptUsage(id,usage)
    this.readResets(id)
    return true
  }

  private adoptUsage(id:string,usage:AccountUsage):void {
    const remaining=this.get(id)?.usage?.modelRejections?.filter(r=>(!r.resetsAt || r.resetsAt*1000>Date.now()) && !usage.scoped?.some(w=>w.label.toLowerCase()===r.model.toLowerCase() && w.utilization<1 && w.resetsAt*1000>Date.now()))
    if(remaining?.length)usage.modelRejections=remaining
    this.store.patchAccount(id, { usage })
    this.changed()
    this.onUsageUpdated?.(id)
  }

  /**
   * Usage from an engine already running on the account when there is one. Otherwise, when asked explicitly and every
   * half hour for the models and fast mode, it starts claude without sending anything: `initialize` gives the account and its models, `get_usage`
   * the usage gauges (what the app's usage ring shows). No model request, so no quota is used.
   */
  async probe(id: string, force = false): Promise<void> {
    this.syncCloudSelections()
    const a = this.get(id)
    if(a && isApiAccount(a))return this.apiService(a)!.check(id)
    if (a && providerOf(a) === 'codex') return this.codex!.refresh(id)
    if (a?.provider === 'antigravity') { if (a.loggedIn && !a.loginPending) await this.antigravity?.refreshUsage(id, force); return }
    if (a?.provider === 'grok') { if (a.loggedIn && !a.loginPending) await this.grok?.refreshModels(id, force); return }
    if (!a || !a.loggedIn) return
    if (a.loginExpiresAt !== undefined && a.loginExpiresAt <= Date.now()) {
      await this.check(id)
      return
    }
    if(!force && Date.now()-(this.probedAt.get(id) ?? 0)<FULL_PROBE_MS && await this.readRunning(id))return
    const revision=this.authRevision(id),identity=JSON.stringify([a.email,a.orgId,a.configDir])
    const valid=()=>{const current=this.get(id);return !this.disposed && this.authRevision(id)===revision && !!current?.loggedIn && providerOf(current)==='claude' && JSON.stringify([current.email,current.orgId,current.configDir])===identity}
    const bin = await claudeBin()
    if (!bin || !valid()) return
    const env=await childEnv(a.configDir)
    if(!valid())return
    const proc = new ClaudeProcess({
      bin,
      cwd: dataDir(),
      env,
      sessionId: randomUUID(),
      resume: false,
      mode: 'default',
      // Keep the probe on a fast-mode-capable model so fast_mode_state reports accurately (Opus 5.6 runs at standard speed);
      // initialize still advertises the account's full model list including opus -> claude-opus-5-6 and sonnet -> claude-sonnet-5-6.
      model: 'claude-opus-5-5',
      noPersist: true,
      // Capability only, with no prompt. Prevent user hooks from generating a turn in this probe.
      settings: {fastMode:true,disableAllHooks:true}
    })
    this.probes.add(proc)
    try {
      proc.start()
      const init = await proc.request('initialize', {}, 45000)
      if(!valid())return
      const email=(init.account as Record<string,unknown> | undefined)?.email
      if(a.email && typeof email==='string' && email.toLowerCase()!==a.email.toLowerCase()) {
        this.store.patchAccount(id,{fastMode:{available:false,reason:'identity_changed',checkedAt:Date.now()}})
        this.changed()
        throw new Error('Le compte natif a changé. Vérifie sa connexion dans Comptes.')
      }
      const usage = usageFromProbe(await proc.request('get_usage', {skip_behaviors: true}, 30000))
      // Availability checks can settle after the first initialize reply.
      const settled=await proc.request('initialize',{},15000)
      if(!valid())return
      this.applyInit(id,{...init,...settled},true)
      this.probedAt.set(id,Date.now())
      if (usage) this.adoptUsage(id,usage)
      this.readResets(id)
    } finally {
      this.probes.delete(proc)
      void proc.stop(1500)
    }
  }

  /** Claude limit resets as the official terminal last saved them for this account (see claudeResets.ts). */
  readResets(id: string): void {
    const a = this.get(id)
    if (!a || isApiAccount(a) || providerOf(a) !== 'claude') return
    const resets = readClaudeResetCredits(claudeConfigFile(a.configDir, cliGlobalConfigPath()), a.email) ?? undefined
    if (JSON.stringify(resets) === JSON.stringify(a.resetCredits)) return
    this.store.patchAccount(id, { resetCredits: resets })
    this.changed()
  }

  private refreshing = new Map<string, Promise<void>>()

  /** Fresh gauges for one account, at most one probe at a time per account. */
  refreshUsage(id: string, force = false): Promise<void> {
    let p = this.refreshing.get(id)
    if (p) {
      const a = this.get(id)
      if (force && a?.provider === 'antigravity' && a.loggedIn && !a.loginPending) {
        return Promise.all([p, this.antigravity?.refreshModels(id, true)]).then(() => {})
      }
      return p
    }
    p = this.probe(id, force).finally(() => this.refreshing.delete(id))
    this.refreshing.set(id, p)
    return p
  }

  private sharedUsageAttempts=new Map<string,number>()
  async refreshSharedUsage(id:string):Promise<void> {
    const pending=this.refreshing.get(id)
    if(pending)return pending
    const now=Date.now(),last=this.sharedUsageAttempts.get(id)
    if(last!==undefined && now-last<30000)return
    this.sharedUsageAttempts.set(id,now)
    return this.refreshUsage(id)
  }

  /** `due`: which accounts to read, when it is not every one whose gauges are a minute old. */
  async refreshAllUsage(force = false, due?: (account: Account) => boolean): Promise<void> {
    for (const a of this.list()) {
      if (providerOf(a) === 'claude' && a.loggedIn && a.loginExpiresAt !== undefined && a.loginExpiresAt <= Date.now()) {
        await this.check(a.id).catch(() => undefined)
        continue
      }
      const checked=isApiAccount(a)?a.checkedAt:a.usage?.updatedAt
      const needsModels = (a.provider === 'antigravity' && !!this.antigravity && !this.antigravity.hasFreshModels(a.id))
        || (a.provider === 'grok' && !!this.grok && !this.grok.hasFreshModels(a.id))
      if (a.loggedIn && (force || needsModels || !checked || (Date.now() - checked >= 60000 && (isApiAccount(a) || !due || due(a))))) await this.refreshUsage(a.id, force).catch(() => undefined)
    }
  }

  applyInit(id: string, init: Record<string, unknown>, fastProbe = false): void {
    if(isApiAccount(this.get(id)))return
    const patch: Partial<Account> = {}
    const models = Array.isArray(init.models) ? (init.models as Record<string, unknown>[]) : []
    const opts: ModelOption[] = models
      .filter((m) => typeof m.value === 'string')
      .map((m) => ({
        value: String(m.value),
        ...(typeof m.resolvedModel==='string' ? {resolvedModel:m.resolvedModel} : {}),
        supportsFastMode:m.supportsFastMode===true,
        label: String(m.displayName ?? m.label ?? m.value),
        description: typeof m.description === 'string' ? m.description : undefined
      }))
    if (opts.length) patch.models = opts
    const fast=nativeFastMode(init)
    if(fast && (fastProbe || fast.reason!=='sdk_opt_in_required')) {
      patch.fastMode={available:!fast.reason,checkedAt:Date.now(),...(fast.reason?{reason:fast.reason}:{})}
    }
    const acc = init.account as Record<string, unknown> | undefined
    if (acc && typeof acc.email === 'string') {
      const a = this.get(id)
      if (!a?.email) patch.email = acc.email
      if (typeof acc.subscriptionType === 'string') patch.subscriptionType = acc.subscriptionType
    }
    this.store.patchAccount(id, patch)
    this.changed()
  }

  updateUsage(id: string | null, info: Record<string, any> | undefined): void {
    if (!id || !info) return
    if(isApiAccount(this.get(id)))return
    const previous=this.get(id)?.usage,w = info.unifiedWindows ?? {}
    const win = (x: any) => x && typeof x.utilization==='number' && Number.isFinite(x.utilization) && x.utilization>=0 && !(x.utilization===0 && !Number(x.resetsAt))?{utilization:x.utilization,resetsAt:Number(x.resetsAt)||0}:undefined
    const rateLimitType = typeof info.rateLimitType === 'string' ? info.rateLimitType : undefined
    // A model's own rejection (Fable) never hides an account-wide one that has not reset yet.
    const keep = MODEL_SCOPED_LIMITS.has(rateLimitType ?? '') && previous?.status === 'rejected' && !MODEL_SCOPED_LIMITS.has(previous.rateLimitType ?? '') && !!previous.resetsAt && previous.resetsAt * 1000 > Date.now()
    const family=rateLimitType && MODEL_SCOPED_LIMITS.has(rateLimitType)?familyForType[rateLimitType]:undefined
    const modelRejections=(previous?.modelRejections ?? []).filter(r=>(!r.resetsAt || r.resetsAt*1000>Date.now()) && (!family || family!==r.model || !['rejected','allowed','allowed_warning'].includes(info.status)))
    if(family && info.status==='rejected')modelRejections.push({model:family,observedAt:Date.now(),resetsAt:typeof info.resetsAt==='number'?info.resetsAt:undefined})
    const usage: AccountUsage = {
      ...(modelRejections.length?{modelRejections}:{}),
      status: keep ? previous!.status : String(info.status ?? 'allowed'),
      rateLimitType: keep ? previous!.rateLimitType : rateLimitType,
      resetsAt: keep ? previous!.resetsAt : typeof info.resetsAt === 'number' ? info.resetsAt : undefined,
      fiveHour: Object.hasOwn(w,'five_hour')?win(w.five_hour):previous?.fiveHour,
      sevenDay: Object.hasOwn(w,'seven_day')?win(w.seven_day):previous?.sevenDay,
      isUsingOverage: typeof info.isUsingOverage==='boolean'?info.isUsingOverage:previous?.isUsingOverage ?? false,
      ...(previous?.scoped?{scoped:previous.scoped}:{}),
      updatedAt: Object.hasOwn(w,'five_hour') || Object.hasOwn(w,'seven_day')?Date.now():previous?.updatedAt ?? Date.now()
    }
    this.store.patchAccount(id, { usage })
    this.changed()
    this.onUsageUpdated?.(id)
  }

  /** Another signed-in account strictly under reserve (or in reserve up to 100 % while fullQuota is on), respecting model, soonest reset and active load. */
  alternative(excludeId: string,failed:ReadonlySet<string>=new Set(),model='',active?:ReadonlyMap<string,number>): Account | undefined {
    const provider = providerOf(this.get(excludeId))
    if (supportsAutoRouting(provider)) {
      const excludeIds = new Set(failed)
      excludeIds.add(excludeId)
      const fullQuota = isFullQuotaActive(this.store.state.prefs)
      return routeProviderAccount(this.list(), provider, model, { excludeIds, includeBlocked: false, allowReserve: fullQuota, allowOverage: false, fullQuota, active })?.account
    }
    return this.list()
      .filter((a) => providerOf(a) === provider && a.id !== excludeId && !failed.has(a.id) && a.loggedIn && !isLimited(a))
      .sort((x, y) => accountUsagePressure(x)-accountUsagePressure(y))[0]
  }

  dispose(): void {
    this.disposed=true
    this.browserLogin.dispose()
    for(const probe of this.probes)void probe.stop(500)
  }

  private syncCloudSelections(): void {
    const accounts = this.list()
    const next = applyCloudSelections(accounts, readCloudSelections())
    if (next.some((a, i) => a !== accounts[i])) {
      this.store.state.accounts = next
      this.store.save()
      this.changed()
    }
  }
}

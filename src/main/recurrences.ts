// Account-scoped cloud routines through the unmodified official CLI, with no model intermediary.
import { join } from 'node:path'
import { providerOf, type RecurringTask, type RoutineSnapshot } from '../shared/types'
import type { Accounts } from './accounts'
import { childEnv, claudeBin, claudeHome } from './env'
import { localRoutineDefinitions, normalizeRoutines, routineConnectorUuid } from './routineData'
import {ClaudeProcess} from './claudeProcess'
import {NativeMcp, NativeMcpError, remoteTriggerData} from './nativeMcp'
import {createHash} from 'node:crypto'
import type {Account} from '../shared/types'
import {routineCron, routineRepositories, validateRoutine, type RoutineConnector, type RoutineCreateInput, type RoutineCreateOptions, type RoutineCreateResponse} from '../shared/routines'

interface RoutineDependencies {
  invoke?: (account: Account, action: 'list' | 'create', body?: Record<string, unknown>) => Promise<{status: number; value: any}>
  options?: (account: Account) => Promise<RoutineCreateOptions>
}

export class Recurrences {
  private disposed=false
  private cache = new Map<string, RoutineSnapshot>()
  private pending = new Map<string, Promise<RoutineSnapshot>>()
  private clients = new Set<NativeMcp>()
  private probes = new Set<ClaudeProcess>()
  private optionCache = new Map<string, {value: RoutineCreateOptions; at: number}>()
  private creations = new Map<string, {key: string; result: Promise<RoutineCreateResponse>}>()
  constructor(private accounts: Accounts, private dependencies: RoutineDependencies = {}) {}

  local(): Promise<RecurringTask[]> { return localRoutineDefinitions(join(claudeHome(), 'scheduled-tasks')) }
  dispose(): void {
    this.disposed=true
    for (const client of this.clients) client.close()
    for (const probe of this.probes) void probe.stop(500)
  }

  private async verifiedAccount(id: string): Promise<Account> {
    const selected = this.accounts.get(id)
    if (!selected || providerOf(selected) !== 'claude' || !selected.loggedIn || !selected.orgId || this.disposed) throw new Error('Choisis un compte Claude connecté')
    const account={...selected}
    const auth = await this.accounts.authStatus(account.configDir)
    if (!this.current(account) || !auth?.loggedIn || auth.orgId !== account.orgId || auth.email !== account.email) throw new Error('L’identité du compte a changé. Vérifie sa connexion dans Réglages.')
    return account
  }

  private current(account:Account):boolean {
    const current=this.accounts.get(account.id)
    return !this.disposed && !!current?.loggedIn && providerOf(current)==='claude' && current.orgId===account.orgId && current.email===account.email && current.configDir===account.configDir
  }

  async options(id: string): Promise<RoutineCreateOptions> {
    const account = await this.verifiedAccount(id)
    const key = JSON.stringify([account.id, account.orgId, account.email, account.configDir, account.cloudEnvId])
    const cached = this.optionCache.get(key)
    if (cached && Date.now() - cached.at < 60000) return cached.value
    const value = this.dependencies.options ? await this.dependencies.options(account) : await this.readOptions(account)
    if(!this.current(account))throw new Error('Le compte a changé pendant la lecture des connexions.')
    this.optionCache.set(key, {value, at: Date.now()})
    return value
  }

  private async readOptions(account: Account): Promise<RoutineCreateOptions> {
    const result: RoutineCreateOptions = {environmentId: account.cloudEnvId ?? '', connectors: []}
    const bin = await claudeBin()
    if (!bin) throw new Error('CLI Claude introuvable')
    const probe = new ClaudeProcess({bin,cwd:claudeHome(),env:await childEnv(account.configDir),sessionId:'routine-options',resume:false,noPersist:true,mode:'plan',settings:{disableAllHooks:true}})
    this.probes.add(probe)
    probe.start()
    try {
      const init = await probe.request('initialize', {}, 30000)
      const email = (init.account as any)?.email
      if (email && email !== account.email) throw new Error('Le profil Claude ne correspond plus au compte choisi')
      let servers: any[] = []
      let previous = ''
      for (let attempt = 0; attempt < 8; attempt++) {
        servers = (await probe.request('mcp_status', {}, 15000)).mcpServers as any[] ?? []
        const signature = JSON.stringify(servers.filter((server) => /^claude\.ai /i.test(server.name)).map((server) => [server.name, server.status]))
        if (attempt >= 4 && signature === previous && !servers.some((server) => /^claude\.ai /i.test(server.name) && server.status === 'pending')) break
        previous = signature
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      for (const server of servers) {
        const config = server.config
        const id = routineConnectorUuid(config?.id)
        if (server.status !== 'connected' || config?.type !== 'claudeai-proxy' || !id || (server.source !== 'claudeai' && server.scope !== 'claudeai')) continue
        let url: URL
        try {url = new URL(config.url)} catch {continue}
        if (url.protocol !== 'https:' || url.username || url.password || url.hash || [...url.searchParams.keys()].some((key) => /token|secret|key|code|auth/i.test(key))) continue
        const name = String(server.name).replace(/^claude\.ai /i, '').slice(0, 100)
        let serverName = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 70)
        if (!serverName) serverName = `connector_${id.slice(0, 8)}`
        if (result.connectors.some((connector) => connector.serverName === serverName)) serverName += `_${id.slice(0, 8)}`
        result.connectors.push({id, name, url: url.href, serverName})
      }
      if (servers.some((server) => /^claude\.ai /i.test(server.name) && server.status === 'pending')) result.connectorError = 'Certaines connexions sont encore en cours. Actualise pour les charger.'
    } catch (error) {
      if ((error as Error).message.includes('profil')) throw error
      result.connectorError = 'Les connecteurs n’ont pas pu être chargés. Actualise avant de les sélectionner.'
    } finally {this.probes.delete(probe); void probe.stop(1000)}
    return result
  }

  async create(input: RoutineCreateInput): Promise<RoutineCreateResponse> {
    validateRoutine(input)
    const key = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const existing = this.creations.get(input.requestId)
    if (existing) {
      if (existing.key !== key) throw new Error('Cette demande de création a déjà été utilisée pour une autre configuration')
      return existing.result
    }
    const result = this.createOnce(input)
    this.creations.set(input.requestId, {key, result})
    while (this.creations.size > 100) this.creations.delete(this.creations.keys().next().value!)
    return result
  }

  private async createOnce(input: RoutineCreateInput): Promise<RoutineCreateResponse> {
    const account = await this.verifiedAccount(input.accountId)
    const options = await this.options(account.id)
    const connectors: RoutineConnector[] = [...new Set(input.connectorIds)].map((id) => {
      const connector = options.connectors.find((connector) => connector.id === id)
      if (!connector) throw new Error('Un connecteur n’est plus disponible sur ce compte. Actualise les connexions.')
      return connector
    })
    const current = this.accounts.get(account.id)
    if (!current?.loggedIn || current.orgId !== account.orgId || current.email !== account.email || current.configDir !== account.configDir) throw new Error('Le compte a changé avant la création')
    const cron = routineCron(input)
    const body = {name: input.name.trim(), cron_expression: cron, enabled: input.enabled,
      job_config: {ccr: {environment_id: input.environmentId,
        session_context: {model: input.model, sources: routineRepositories(input.repositories).map((url) => ({git_repository: {url}})),
          allowed_tools: ['Bash','Read','Write','Edit','Glob','Grep','ToolSearch','Skill','Agent', ...connectors.map((connector) => `mcp__${connector.serverName}`)]},
        events: [{data: {uuid: input.requestId, session_id: '', type: 'user', parent_tool_use_id: null, message: {role: 'user', content: input.prompt.trim()}}}]}},
      mcp_connections: connectors.map((connector) => ({connector_uuid: connector.id, name: connector.serverName, url: connector.url}))}
    try {
      const response = this.dependencies.invoke ? await this.dependencies.invoke(account, 'create', body) : await this.invoke(account, 'create', body)
      if (response.status >= 400 && response.status < 500) throw new Error(`Le service a refusé la création (HTTP ${response.status}). Vérifie l’environnement, les dépôts et les connexions.`)
      const row = response.value?.data ?? response.value
      if (response.status < 200 || response.status >= 300 || !row || typeof row.id !== 'string' || !/^[\w-]+$/.test(row.id)) return this.uncertain()
      this.cache.delete(JSON.stringify([account.id, account.orgId, account.email, account.configDir]))
      this.cache.delete(JSON.stringify([account.id, account.orgId, account.configDir]))
      return {created: true, result: {timezone: input.timezone, url: `https://claude.ai/code/routines/${row.id}`,
        routine: {id: row.id, name: typeof row.name === 'string' ? row.name.replace(/\u2014/g, '-') : input.name.trim(), source: 'cloud', accountId: account.id,
          enabled: typeof row.enabled === 'boolean' ? row.enabled : input.enabled, cron: typeof row.cron_expression === 'string' ? row.cron_expression : cron,
          timezone: 'UTC', nextRunAt: typeof row.next_run_at === 'string' ? row.next_run_at : undefined}}}
    } catch (error) {
      if (error instanceof NativeMcpError && error.dispatched) return this.uncertain()
      throw error
    }
  }

  private uncertain(): RoutineCreateResponse {return {created: false, uncertain: true, message: 'Création non confirmée. Vérifie la liste des routines avant d’en créer une autre.'}}

  private async invoke(account: Account, action: 'list' | 'create', body?: Record<string, unknown>): Promise<{status: number; value: any}> {
    const bin = await claudeBin()
    if (!bin) throw new Error('CLI Claude introuvable')
    const client = new NativeMcp()
    this.clients.add(client)
    const env = await childEnv(account.configDir)
    for (const key of Object.keys(env)) if (/^(OPENAI_|CODEX_)/.test(key)) delete env[key]
    try {
      await client.start(bin, claudeHome(), env,{disableHooks:true})
      const current=await this.verifiedAccount(account.id)
      if(current.orgId!==account.orgId || current.email!==account.email || current.configDir!==account.configDir)throw new Error('Le compte a changé avant l’action cloud.')
      return remoteTriggerData(await client.request('tools/call', {name:'RemoteTrigger',arguments:{action,...(body ? {body} : {})}}, 60000))
    } finally {this.clients.delete(client); client.close()}
  }

  async cloud(id: string, refresh = false): Promise<RoutineSnapshot> {
    const selected = this.accounts.get(id)
    if (!selected || providerOf(selected) !== 'claude' || !selected.loggedIn || !selected.orgId || this.disposed) throw new Error('Choisis un compte Claude connecté')
    const account={...selected}
    const key = JSON.stringify([account.id, account.orgId, account.email, account.configDir])
    const cached = this.cache.get(key)
    if (!refresh && cached && Date.now() - cached.checkedAt < 5 * 60 * 1000) return cached
    const existing = this.pending.get(key)
    if (existing && !refresh) return existing
    let request!: Promise<RoutineSnapshot>
    request = (async () => {
      const verified = await this.verifiedAccount(id)
      const response = this.dependencies.invoke ? await this.dependencies.invoke(verified, 'list') : await this.invoke(verified, 'list')
      if (response.status < 200 || response.status >= 300) throw new Error(`Liste de routines indisponible (HTTP ${response.status})`)
      const tasks = normalizeRoutines(response.value, account.id)
      if (!this.current(account)) throw new Error('Le compte a changé pendant la lecture')
      const snapshot = { tasks, checkedAt: Date.now() }
      if (this.pending.get(key) === request) this.cache.set(key, snapshot)
      return snapshot
    })().finally(() => {if (this.pending.get(key) === request) this.pending.delete(key)})
    this.pending.set(key, request)
    return request
  }
}

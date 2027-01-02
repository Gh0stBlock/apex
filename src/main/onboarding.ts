import {execFile} from 'node:child_process'
import {existsSync,lstatSync,statSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join,isAbsolute} from 'node:path'
import {randomUUID} from 'node:crypto'
import {accountSetupIdentity,formatToolName,isInternalMcpServer,setupAccountReady,type AccountLocalTools,type AccountSetupCheck,type CloudSelectionState,type SetupSnapshot} from '../shared/onboarding'
import {providerOf,PERMISSION_MODES,type Account,type PermissionMode} from '../shared/types'
import type {Accounts} from './accounts'
import type {Store} from './store'
import type {Recurrences} from './recurrences'
import {childEnv,claudeBin,codexBin,HOME,cliGlobalConfigPath,refreshBinaryDiscovery} from './env'
import type {ManagedRuntimes} from './managedRuntimes'
import {accountMode} from '../shared/accountModels'
import {antigravityProfile} from './antigravityProfiles'
import {isGrokProvider} from '../shared/grok'
import {grokProfileDir} from './grokRpc'
import {writeFileAtomic,writeJsonAtomic} from './atomicFile'

const quote=(value:string)=>`'${value.replace(/'/g,`'\\''`)}'`
const MAX_MCP_CONFIG_BYTES=512*1024
const PICKER='choose-cloud.command'

function readSmallText(path:string):string|null {
  try {
    const info=statSync(path)
    if(!info.isFile() || info.size>MAX_MCP_CONFIG_BYTES)return null
    return readFileSync(path,'utf8')
  }catch {return null}
}

function readJsonMcpServerNames(path:string):string[] {
  const raw=readSmallText(path)
  if(!raw)return []
  try {
    const parsed=JSON.parse(raw) as {mcpServers?:unknown}
    if(!parsed?.mcpServers || typeof parsed.mcpServers!=='object' || Array.isArray(parsed.mcpServers))return []
    return Object.entries(parsed.mcpServers as Record<string,unknown>)
      .filter(([name,cfg])=>!isInternalMcpServer(name) && !(cfg && typeof cfg==='object' && (cfg as {disabled?:unknown}).disabled===true))
      .map(([name])=>formatToolName(name))
      .filter(Boolean)
  }catch {return []}
}

function readCodexTomlMcpServerNames(path:string):string[] {
  const raw=readSmallText(path)
  if(!raw)return []
  const names:string[]=[],seen=new Set<string>()
  for(const line of raw.split(/\r?\n/)){
    const match=/^\s*\[mcp_servers\.([A-Za-z0-9_-]+|"[^"]+"|'[^']+')\]\s*(?:#.*)?$/.exec(line)
    if(!match)continue
    const rawName=match[1].replace(/^['"]|['"]$/g,'')
    if(isInternalMcpServer(rawName))continue
    const label=formatToolName(rawName)
    const key=label.toLowerCase()
    if(label && !seen.has(key)){seen.add(key);names.push(label)}
  }
  return names
}

/** Reads only MCP server names (never tokens, env vars, headers, or args) from each provider's local config. */
export function readAccountLocalTools(account:Account,dirs:{home?:string;storeDir:string;googleProfileDir?:(accountId:string)=>string;claudeGlobalConfig?:string}):AccountLocalTools {
  const home=dirs.home ?? HOME
  const provider=providerOf(account)
  const dedupe=(items:string[])=>{
    const seen=new Set<string>(),out:string[]=[]
    for(const item of items){const key=item.toLowerCase();if(item && !seen.has(key)){seen.add(key);out.push(item)}}
    return out
  }
  if(provider==='claude'){
    const claudeJson=account.configDir?join(account.configDir,'.claude.json'):(dirs.claudeGlobalConfig ?? cliGlobalConfigPath())
    const settingsJson=account.configDir?join(account.configDir,'settings.json'):join(home,'.claude','settings.json')
    const names=dedupe([...readJsonMcpServerNames(claudeJson),...readJsonMcpServerNames(settingsJson)])
    const reveal=existsSync(claudeJson)?claudeJson:existsSync(settingsJson)?settingsJson:(account.configDir && existsSync(account.configDir)?account.configDir:undefined)
    return {localTools:names,...(reveal?{mcpConfigPath:reveal}:{})}
  }
  if(provider==='codex'){
    const dir=account.configDir ?? join(home,'.codex')
    const toml=join(dir,'config.toml')
    const names=readCodexTomlMcpServerNames(toml)
    const reveal=existsSync(toml)?toml:existsSync(dir)?dir:undefined
    return {localTools:names,...(reveal?{mcpConfigPath:reveal}:{})}
  }
  if(provider==='antigravity'){
    const profileDir=dirs.googleProfileDir?dirs.googleProfileDir(account.id):antigravityProfile(dirs.storeDir,account.id).profileDir
    const configDir=join(profileDir,'config')
    const mcpFile=join(configDir,'mcp_config.json')
    const names=readJsonMcpServerNames(mcpFile)
    const reveal=existsSync(mcpFile)?mcpFile:existsSync(configDir)?configDir:existsSync(profileDir)?profileDir:undefined
    return {localTools:names,...(reveal?{mcpConfigPath:reveal}:{})}
  }
  if(isGrokProvider(provider)){
    const dir=account.configDir ?? (() => { try { return grokProfileDir(dirs.storeDir,account.id) } catch { return join(home,'.grok') } })()
    const toml=join(dir,'config.toml')
    const names=readCodexTomlMcpServerNames(toml)
    const reveal=existsSync(toml)?toml:existsSync(dir)?dir:undefined
    return {localTools:names,...(reveal?{mcpConfigPath:reveal}:{})}
  }
  return {localTools:[]}
}

interface Deps {store:Store;accounts:Accounts;recurrences:Recurrences;runtimes?:ManagedRuntimes;defaultCwd?:string;homeDir?:string;claudeGlobalConfig?:string;googleProfileDir?:(accountId:string)=>string;binaries?:()=>Promise<{claude:string|null;codex:string|null}>;openTerminal?:(file:string)=>Promise<void>;verifyView?:(bin:string,env:NodeJS.ProcessEnv,account:Account)=>Promise<void>}
/** Portable account setup. Auth remains inside official clients; verification never launches compute. */
export class Onboarding {
  private checks=new Map<string,AccountSetupCheck>()
  private selections=new Map<string,CloudSelectionState>()
  private selectionIdentities=new Map<string,string>()
  private selectionRequests=new Map<string,Promise<void>>()
  private pending=new Map<string,Promise<AccountSetupCheck>>()
  private timers=new Map<string,NodeJS.Timeout>()
  private doneFiles=new Map<string,string>()
  private disposed=false
  constructor(private deps:Deps) {}
  private newWorkspace():string {return this.deps.defaultCwd ?? join(HOME,'Apex')}
  private localToolsOf(account:Account):AccountLocalTools {
    return readAccountLocalTools(account,{home:this.deps.homeDir,storeDir:this.deps.store.dir,googleProfileDir:this.deps.googleProfileDir,claudeGlobalConfig:this.deps.claudeGlobalConfig})
  }
  async snapshot(refresh=false):Promise<SetupSnapshot> {
    if(refresh)refreshBinaryDiscovery()
    const binaries=this.deps.binaries?await this.deps.binaries():await Promise.all([claudeBin(),codexBin()]).then(([claude,codex])=>({claude,codex}))
    const accountTools:Record<string,AccountLocalTools>={}
    for(const account of this.deps.accounts.list())if(account.loggedIn)accountTools[account.id]=this.localToolsOf(account)
    return {claudeAvailable:!!binaries.claude,codexAvailable:!!binaries.codex,defaultCwd:this.deps.store.state.prefs.lastCwd ?? this.newWorkspace(),installations:this.deps.runtimes?.snapshot() ?? [],accountTools,
      checks:[...this.checks.values()].filter(check=>{const a=this.deps.accounts.get(check.accountId);return a?.loggedIn && accountSetupIdentity(a)===check.identity}),selections:[...this.selections.values()].filter(selection=>{const account=this.deps.accounts.get(selection.accountId);return account?.loggedIn && accountSetupIdentity(account)===this.selectionIdentities.get(selection.accountId)})}
  }
  inspect(id:string):Promise<AccountSetupCheck> {
    const pending=this.pending.get(id);if(pending)return pending
    const task=this.inspectOnce(id).finally(()=>this.pending.delete(id));this.pending.set(id,task);return task
  }
  private async inspectOnce(id:string):Promise<AccountSetupCheck> {
    const account=await this.deps.accounts.check(id)
    if(!account?.loggedIn || account.error)throw new Error('Vérifie la connexion de ce compte avant de vérifier ses services.')
    const identity=accountSetupIdentity(account)
    const local=this.localToolsOf(account)
    const check:AccountSetupCheck={accountId:id,identity,checkedAt:Date.now(),cloudAccess:'unsupported',connectors:[],localTools:local.localTools,...(local.mcpConfigPath?{mcpConfigPath:local.mcpConfigPath}:{})}
    if(providerOf(account)==='claude') {
      try {await this.deps.recurrences.cloud(id,true);check.cloudAccess='verified'}
      catch {check.cloudAccess='unavailable';check.cloudError='Le service cloud du compte n’a pas pu être vérifié.'}
      try {const options=await this.deps.recurrences.options(id);check.connectors=options.connectors.map(connector=>connector.name);check.connectorError=options.connectorError}
      catch {check.connectorError='Les connecteurs locaux n’ont pas pu être vérifiés.'}
    }
    const current=this.deps.accounts.get(id)
    if(!current?.loggedIn || accountSetupIdentity(current)!==identity)throw new Error('L’identité du compte a changé pendant la vérification.')
    this.checks.set(id,check);return check
  }
  private async verifyView(bin:string,env:NodeJS.ProcessEnv,account:Account):Promise<void> {
    if(this.deps.verifyView)return this.deps.verifyView(bin,env,account)
    await new Promise<void>((resolve,reject)=>execFile(bin,['auth','status','--json'],{env,timeout:20000,maxBuffer:128*1024},(_error,stdout)=>{
      try {const auth=JSON.parse(stdout);if(auth.loggedIn && auth.email===account.email && auth.orgId===account.orgId){resolve();return}}catch { /* Report identity failure without provider auth payloads. */ }
      reject(new Error('Le sélecteur natif ne retrouve pas l’identité du compte choisi.'))
    }))
  }
  selectCloud(id:string):Promise<void> {
    const pending=this.selectionRequests.get(id);if(pending)return pending
    if(this.timers.has(id))return Promise.resolve()
    const task=this.selectCloudOnce(id).finally(()=>this.selectionRequests.delete(id));this.selectionRequests.set(id,task);return task
  }
  private async selectCloudOnce(id:string):Promise<void> {
    const account=await this.deps.accounts.check(id)
    if(!account?.loggedIn || providerOf(account)!=='claude' || !account.orgId || !account.email)throw new Error('Choisis un compte Claude connecté et vérifié.')
    const identity=accountSetupIdentity(account),bin=this.deps.binaries?(await this.deps.binaries()).claude:await claudeBin()
    if(!bin)throw new Error('Installe le client officiel Claude Code avant de choisir le cloud.')
    const root=join(this.deps.store.dir,'cloud-setup'),view=join(root,id)
    for(const path of [root,view]) {
      mkdirSync(path,{recursive:true,mode:0o700})
      if(lstatSync(path).isSymbolicLink())throw new Error('Dossier du sélecteur invalide.')
    }
    // .claude.json contains public OAuth account metadata, not the provider's credential store.
    const native=JSON.parse(readFileSync(account.configDir?join(account.configDir,'.claude.json'):cliGlobalConfigPath(),'utf8'))
    writeJsonAtomic(join(view,'.claude.json'),{oauthAccount:native.oauthAccount,hasCompletedOnboarding:true})
    const env={...await childEnv(account.configDir),CLAUDE_CONFIG_DIR:view,CLAUDE_SECURESTORAGE_CONFIG_DIR:account.configDir ?? ''}
    await this.verifyView(bin,env,account)
    if(this.disposed)throw new Error('La configuration est fermée.')
    const script=join(view,PICKER),settings=join(view,'settings.json')
    const done=join(view,`selected-${randomUUID()}.done`)
    const started=Date.now()
    writeFileAtomic(script,['#!/bin/zsh','unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_REFRESH_TOKEN CLAUDECODE',
      `export CLAUDE_CONFIG_DIR=${quote(view)}`,`export CLAUDE_SECURESTORAGE_CONFIG_DIR=${quote(account.configDir ?? '')}`,`cd ${quote(view)}`,
      `echo ${quote(`Apex cloud : ${account.email} (${account.orgName ?? account.orgId})`)}`,
      'echo "Choisis un environnement dans le sélecteur officiel. Apex enregistre ce choix automatiquement."',
      `DONE=${quote(done)}`,'PICKER_PARENT=$$',
      '( while /bin/kill -0 "$PICKER_PARENT" 2>/dev/null; do if [[ -f "$DONE" ]]; then /usr/bin/pkill -TERM -P "$PICKER_PARENT" 2>/dev/null; exit; fi; /bin/sleep 1; done ) &',
      'WATCHER=$!','trap \'/bin/kill "$WATCHER" 2>/dev/null || true\' EXIT',
      `${quote(bin)} --settings '{"disableAllHooks":true}' --permission-mode plan /remote-env`,''].join('\n'),{mode:0o700})
    this.doneFiles.set(id,done)
    this.selections.set(id,{accountId:id,state:'selecting'})
    this.selectionIdentities.set(id,identity)
    let committing=false
    const poll=()=>{
      if(committing || this.disposed)return
      const current=this.deps.accounts.get(id)
      if(!current?.loggedIn || accountSetupIdentity(current)!==identity){this.finish(id,{state:'error',error:'Le compte a changé. Recommence sa configuration.'});return}
      if(Date.now()-started>15*60*1000){this.finish(id,{state:'error',error:'Aucun environnement choisi. Relance le sélecteur pour continuer.'});return}
      try {
        const stat=lstatSync(settings)
        if(!stat.isFile() || stat.isSymbolicLink() || stat.size>128*1024 || stat.mtimeMs<started)return
        const environmentId=JSON.parse(readFileSync(settings,'utf8')).remote?.defaultEnvironmentId
        if(typeof environmentId!=='string' || !/^env_[A-Za-z0-9]{8,64}$/.test(environmentId))return
        committing=true
        void this.deps.accounts.check(id).then(verified=>{
          if(this.disposed || this.selections.get(id)?.state!=='selecting' || this.doneFiles.get(id)!==done)return
          if(!verified?.loggedIn || accountSetupIdentity(verified)!==identity){this.finish(id,{state:'error',error:'L’identité a changé pendant le choix du cloud.'});return}
          this.deps.accounts.update(id,{cloudEnvId:environmentId});this.finish(id,{state:'selected',environmentId})
        }).catch(()=>{if(this.doneFiles.get(id)===done)this.finish(id,{state:'error',error:'Identité non confirmée après la sélection.'})})
      }catch { /* Wait for the native selector's atomic settings save. */ }
    }
    const timer=setInterval(poll,1000);timer.unref();this.timers.set(id,timer)
    try {await (this.deps.openTerminal?this.deps.openTerminal(script):new Promise<void>((resolve,reject)=>execFile('/usr/bin/open',['-a','Terminal',script],error=>error?reject(new Error('Impossible d’ouvrir le sélecteur natif.')):resolve())))}
    catch(error){if(this.doneFiles.get(id)===done)this.finish(id,{state:'error',error:(error as Error).message});throw error}
  }
  private finish(id:string,result:Omit<CloudSelectionState,'accountId'>):void {
    const timer=this.timers.get(id);if(timer)clearInterval(timer);this.timers.delete(id)
    this.selections.set(id,{accountId:id,...result})
    const done=this.doneFiles.get(id)
    if(done){try {writeFileSync(done,'',{flag:'wx',mode:0o600});rmSync(join(dirname(done),PICKER),{force:true})}catch { /* The owned picker can still be closed from Terminal. */ };this.doneFiles.delete(id)}
  }
  cancelCloud(id:string):void {if(this.selections.get(id)?.state==='selecting')this.finish(id,{state:'cancelled'})}
  complete(cwd:string,mode?:PermissionMode,accountId?:string):void {
    const accounts=this.deps.accounts.list(),account=accountId!==undefined?accounts.find(account=>account.id===accountId):accounts.find(account=>account.id===this.deps.store.state.prefs.defaultAccountId && setupAccountReady(account)) ?? accounts.find(setupAccountReady)
    if(!account || !setupAccountReady(account))throw new Error('Connecte un compte avec l’identité attendue et ses modèles pour terminer.')
    if(typeof cwd!=='string' || !isAbsolute(cwd))throw new Error('Choisis un dossier de travail existant.')
    if(mode!==undefined && !PERMISSION_MODES.some(option=>option.value===mode))throw new Error('Mode de permissions invalide.')
    if(cwd===this.newWorkspace() && !existsSync(cwd)){try{mkdirSync(cwd,{recursive:true,mode:0o700})}catch{throw new Error('Impossible de créer le dossier Apex. Choisis un autre dossier.')}}
    if(!existsSync(cwd) || !statSync(cwd).isDirectory())throw new Error('Choisis un dossier de travail existant.')
    this.deps.store.rememberCwd(cwd);this.deps.store.patchPrefs({setupCompleted:true,defaultAccountId:account.id,...(mode ? account.provider === 'antigravity' ? {antigravityDefaultMode:accountMode(account,mode)} : {defaultMode:accountMode(account,mode)} : {})})
  }
  dispose():void {this.disposed=true;for(const id of [...this.timers.keys()])this.finish(id,{state:'cancelled'})}
}

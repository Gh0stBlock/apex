import {createHash,randomUUID} from 'node:crypto'
import {chmodSync,existsSync,lstatSync,mkdirSync,readdirSync,realpathSync,renameSync,rmSync} from 'node:fs'
import {open} from 'node:fs/promises'
import {join,dirname} from 'node:path'
import {spawn,execFile} from 'node:child_process'
import {RUNTIME_ARTIFACTS,compareVersions,type EngineKind,type RuntimeArtifact,type RuntimeCompanion,type RuntimeInstall} from '../shared/managedRuntimes'

const hosts=new Set(['downloads.claude.ai','storage.googleapis.com','github.com','release-assets.githubusercontent.com','objects.githubusercontent.com'])
async function writeAll(file:Awaited<ReturnType<typeof open>>,data:Uint8Array):Promise<void> {for(let offset=0;offset<data.byteLength;){const written=await file.write(data,offset,data.byteLength-offset);if(!written.bytesWritten)throw Error('Écriture du moteur interrompue.');offset+=written.bytesWritten}}
export function managedRuntimePath(root:string,engine:EngineKind,arch=process.arch,version?:string):string|undefined {
  if(arch!=='arm64' && arch!=='x64')return undefined
  return join(root,'engines',engine,version ?? RUNTIME_ARTIFACTS[engine][arch].version,arch,engine)
}
function usableRuntime(file:string|undefined):string|undefined {
  if(!file || !existsSync(file))return undefined
  const info=lstatSync(file)
  return info.isFile() && !info.isSymbolicLink() && !(info.mode&0o022) && !!(info.mode&0o100)?file:undefined
}
/** Prepared engines for this Mac, newest version first. */
export function installedManagedRuntimes(root:string,engine:EngineKind,arch=process.arch):{version:string;path:string}[] {
  const folder=join(root,'engines',engine)
  if(!existsSync(folder) || lstatSync(folder).isSymbolicLink())return []
  return readdirSync(folder).filter(version=>/^\d+\.\d+\.\d+$/.test(version)).flatMap(version=>{const path=usableRuntime(managedRuntimePath(root,engine,arch,version));return path?[{version,path}]:[]}).sort((a,b)=>compareVersions(b.version,a.version))
}
/** The executable of every process, without blocking the main process (`ps` takes about 30 ms). */
function processExecutables():Promise<string> {
  return new Promise((resolve,reject)=>execFile('/bin/ps',['-axww','-o','comm='],{encoding:'utf8',timeout:5000,maxBuffer:16*1024*1024},(error,stdout)=>error?reject(error):resolve(stdout)))
}
/** Prepared versions a running process executes now (from any app, including an earlier Apex); null when unknown. */
export async function runningManagedVersions(root:string,engine:EngineKind,list:()=>string|Promise<string>=processExecutables):Promise<string[]|null> {
  let output:string
  try {output=await list()} catch {return null}
  const prefixes=[root,...(()=>{try{return [realpathSync(root)]}catch{return []}})()].map(folder=>join(folder,'engines',engine)+'/')
  return [...new Set(output.split('\n').flatMap(line=>{const prefix=prefixes.find(value=>line.trim().startsWith(value));const version=prefix?line.trim().slice(prefix.length).split('/')[0]:undefined;return version?[version]:[]}))]
}
export function installedManagedRuntime(root:string,engine:EngineKind):string|undefined {
  return installedManagedRuntimes(root,engine)[0]?.path
}
/** Required companion binaries (e.g. codex-code-mode-host) that are missing or unusable beside `binPath`. */
export function missingManagedCompanions(binPath:string,artifact:Pick<RuntimeArtifact,'companions'>):RuntimeCompanion[] {
  const directory=dirname(binPath)
  return (artifact.companions ?? []).filter(c=>/^[a-z0-9-]+$/.test(c.name) && !usableRuntime(join(directory,c.name)))
}
/** Find an engine; if it is missing (for example after a newer Apex pins another version), prepare it once. */
export async function binaryWithPreparation(find:()=>Promise<string|null>,prepare:()=>Promise<void>):Promise<string|null> {
  const found=await find();if(found)return found
  try {await prepare()} catch {return null}
  return find()
}
interface Deps {fetch?:typeof fetch;artifact?:(engine:EngineKind)=>RuntimeArtifact;verify?:(file:string,engine:EngineKind,version:string)=>Promise<void>;idleMs?:number;totalMs?:number}
/** Slow connections may take a long time; only a download that stops receiving data is abandoned. */
const STALL_MS=90_000,TOTAL_MS=2*60*60_000
const STALLED='Téléchargement interrompu : aucune donnée reçue depuis 90 secondes. Vérifie ta connexion et réessaie.'
/** App-private official runtimes. No Homebrew/npm/global install, profile or shell startup edits. */
export class ManagedRuntimes {
  private jobs=new Map<EngineKind,{version:string;task:Promise<string>}>()
  private progress=new Map<EngineKind,RuntimeInstall>()
  private aborts=new Map<EngineKind,AbortController>()
  constructor(private root:string,private deps:Deps={}){}
  snapshot():RuntimeInstall[]{return [...this.progress.values()].map(row=>({...row}))}
  /** Without an artifact, prepares the version pinned in this Apex build. */
  install(engine:EngineKind,artifact?:RuntimeArtifact):Promise<string> {
    const version=(artifact ?? this.deps.artifact?.(engine) ?? RUNTIME_ARTIFACTS[engine][process.arch==='x64'?'x64':'arm64']).version
    const pending=this.jobs.get(engine)
    if(pending?.version===version)return pending.task
    // Another version is being prepared: let it finish, then prepare this one. Never return the wrong engine.
    if(pending)return pending.task.catch(()=>undefined).then(()=>this.install(engine,artifact))
    const job={version,task:this.prepare(engine,artifact).finally(()=>{if(this.jobs.get(engine)===job)this.jobs.delete(engine)})}
    this.jobs.set(engine,job);return job.task
  }
  /** Removes prepared versions other than `keep`. Pass every version a running process uses: an engine can
   *  start its own binary again (search, subagents). A folder with a download in progress is left alone. */
  prune(engine:EngineKind,keep:readonly string[]):void {
    const folder=join(this.root,'engines',engine)
    if(this.jobs.has(engine) || !existsSync(folder) || lstatSync(folder).isSymbolicLink())return
    for(const version of readdirSync(folder)) {
      const path=join(folder,version)
      if(keep.includes(version) || !/^\d+\.\d+\.\d+$/.test(version) || lstatSync(path).isSymbolicLink() || !lstatSync(path).isDirectory())continue
      const downloading=readdirSync(path).some(arch=>{const dir=join(path,arch);return lstatSync(dir).isDirectory() && readdirSync(dir).some(name=>/^\.(download|binary)-/.test(name))})
      if(!downloading)rmSync(path,{recursive:true,force:true})
    }
  }
  private async download(url:string,signal:AbortSignal):Promise<Response> {
    for(let redirects=0;redirects<6;redirects++) {
      const target=new URL(url)
      if(target.protocol!=='https:' || !hosts.has(target.hostname) || target.username || target.password)throw Error('Adresse du moteur officiel refusée.')
      const response=await (this.deps.fetch ?? fetch)(url,{redirect:'manual',signal})
      if([301,302,303,307,308].includes(response.status)) {const location=response.headers.get('location');await response.body?.cancel();if(!location)throw Error('Téléchargement officiel indisponible.');url=new URL(location,url).href;continue}
      if(!response.ok || !response.body){await response.body?.cancel();throw Error('Téléchargement du moteur officiel indisponible. Réessaie.')}
      return response
    }
    throw Error('Redirections du téléchargement refusées.')
  }
  private async prepare(engine:EngineKind,artifact?:RuntimeArtifact):Promise<string> {
    if(process.platform!=='darwin' || !['arm64','x64'].includes(process.arch))throw Error('Ce moteur nécessite un Mac Intel ou Apple Silicon.')
    const spec=artifact ?? this.deps.artifact?.(engine) ?? RUNTIME_ARTIFACTS[engine][process.arch as 'arm64'|'x64']
    if(!/^\d+\.\d+\.\d+$/.test(spec.version))throw Error('Version du moteur invalide.')
    if(!Number.isFinite(Date.parse(spec.publishedAt)) || Date.now()-Date.parse(spec.publishedAt)<14*86400000)throw Error('Cette version du moteur n’a pas encore été approuvée pour Apex.')
    const path=managedRuntimePath(this.root,engine,process.arch,spec.version)!,directory=dirname(path)
    for(const part of [join(this.root,'engines'),join(this.root,'engines',engine),join(this.root,'engines',engine,spec.version),directory]) {
      mkdirSync(part,{recursive:true,mode:0o700});if(lstatSync(part).isSymbolicLink() || !lstatSync(part).isDirectory())throw Error('Dossier du moteur invalide.');chmodSync(part,0o700)
    }
    const companions=spec.companions ?? []
    for(const companion of companions)if(!/^[a-z0-9-]+$/.test(companion.name) || !/^[a-z0-9-]+$/.test(companion.member))throw Error('Archive du moteur invalide.')
    const mainReady=!!usableRuntime(path)
    const missingCompanions=companions.filter(c=>!usableRuntime(join(directory,c.name)))
    if(mainReady && !missingCompanions.length){this.progress.set(engine,{engine,phase:'ready',downloaded:spec.bytes,total:spec.bytes});return path}
    const controller=new AbortController()
    this.aborts.set(engine,controller)
    const idleMs=this.deps.idleMs ?? STALL_MS,timer=setTimeout(()=>controller.abort('timeout'),this.deps.totalMs ?? TOTAL_MS)
    let idle:ReturnType<typeof setTimeout>|undefined
    const alive=()=>{clearTimeout(idle);idle=setTimeout(()=>controller.abort('stalled'),idleMs)}
    const totalBytes=(mainReady?0:spec.bytes)+missingCompanions.reduce((sum,c)=>sum+c.bytes,0)
    const state:RuntimeInstall={engine,phase:'downloading',downloaded:0,total:totalBytes};this.progress.set(engine,state)
    const temps:string[]=[]
    const fetchOne=async(item:{url:string;bytes:number;sha256:string;member?:string},dest:string,verifyMain:boolean)=>{
      const downloaded=join(directory,`.download-${randomUUID()}`),binary=join(directory,`.binary-${randomUUID()}`)
      temps.push(downloaded,binary)
      try {
        alive()
        const response=await this.download(item.url,controller.signal),reader=response.body!.getReader(),file=await open(downloaded,'wx',0o600),hash=createHash('sha256')
        let itemBytes=0
        const stop=()=>{void reader.cancel().catch(()=>{})};controller.signal.addEventListener('abort',stop,{once:true})
        try {while(true){alive();const chunk=await reader.read();if(controller.signal.aborted)throw Error('Téléchargement interrompu.');if(chunk.done)break;itemBytes+=chunk.value.byteLength;state.downloaded+=chunk.value.byteLength;if(itemBytes>item.bytes)throw Error('Taille du moteur officiel incorrecte.');hash.update(chunk.value);await writeAll(file,chunk.value)}await file.sync()}finally{controller.signal.removeEventListener('abort',stop);clearTimeout(idle);await reader.cancel().catch(()=>{});await file.close()}
        state.phase='verifying'
        if(itemBytes!==item.bytes || hash.digest('hex')!==item.sha256)throw Error('Le moteur téléchargé ne correspond pas à la version vérifiée.')
        if(controller.signal.aborted)throw Error('Préparation annulée.')
        if(item.member) {
          // Read exactly one known archive member to a private file, never extract archive paths to disk.
          if(!/^[a-z0-9-]+$/.test(item.member))throw Error('Archive du moteur invalide.')
          const output=await open(binary,'wx',0o600),child=spawn('/usr/bin/tar',['-xOf',downloaded,item.member],{stdio:['ignore','pipe','ignore']})
          const abort=()=>{child.kill('SIGTERM')};controller.signal.addEventListener('abort',abort,{once:true})
          const closed=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
          let bytes=0
          try {for await(const data of child.stdout){bytes+=data.length;if(bytes>512*1024*1024){child.kill();throw Error('Archive du moteur trop volumineuse.')}await writeAll(output,data)}if(await closed!==0 || bytes===0)throw Error('Archive du moteur illisible.');await output.sync()}finally{controller.signal.removeEventListener('abort',abort);child.kill();await output.close()}
        } else renameSync(downloaded,binary)
        chmodSync(binary,0o700)
        if(controller.signal.aborted)throw Error('Préparation annulée.')
        if(verifyMain) {
          if(this.deps.verify)await this.deps.verify(binary,engine,spec.version)
          else await new Promise<void>((resolve,reject)=>execFile(binary,['--version'],{timeout:20000,maxBuffer:8192,signal:controller.signal,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:directory,CLAUDE_CONFIG_DIR:directory,CODEX_HOME:directory,GROK_HOME:directory,GROK_DISABLE_AUTOUPDATER:'1',AGY_CLI_DISABLE_AUTO_UPDATE:'true',DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'}},(error,stdout)=>!error && new RegExp(`(?:^|\\s)${spec.version.replace(/\./g,'\\.')}(?:\\s|$)`).test(stdout)?resolve():reject(Error('La version du moteur n’a pas pu être vérifiée.'))))
        }
        if(controller.signal.aborted)throw Error('Préparation du moteur annulée.')
        renameSync(binary,dest)
      } finally {rmSync(downloaded,{force:true});rmSync(binary,{force:true})}
    }
    try {
      // Install required companions first so the main binary is never published without them.
      for(const companion of missingCompanions) {
        state.phase='downloading'
        await fetchOne(companion,join(directory,companion.name),false)
      }
      if(!mainReady) {
        state.phase='downloading'
        await fetchOne(spec,path,true)
      }
      state.phase='ready';return path
    }catch(error){state.phase=controller.signal.reason==='user-cancelled'?'cancelled':'error';state.error=state.phase==='cancelled'?'Préparation annulée. Tu peux réessayer.':controller.signal.reason==='stalled'?STALLED:controller.signal.aborted?'Préparation du moteur impossible. Vérifie ta connexion et réessaie.':error instanceof Error && /moteur|Archive|Téléchargement|Adresse|Redirection|version/.test(error.message)?error.message:'Préparation du moteur impossible. Vérifie ta connexion et réessaie.';throw Error(state.error)}
    finally {clearTimeout(timer);clearTimeout(idle);this.aborts.delete(engine);for(const file of temps)rmSync(file,{force:true})}
  }
  cancel(engine:EngineKind):void {this.aborts.get(engine)?.abort('user-cancelled')}
  dispose():void {for(const controller of this.aborts.values())controller.abort()}
}

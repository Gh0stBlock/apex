import {execFile,spawn} from 'node:child_process'
import {createHash} from 'node:crypto'
import * as nodeFs from 'node:fs'
import {join,sep} from 'node:path'
import {newerVersion,updateManifest,type UpdateManifest,type UpdatePhase,type UpdateView} from '../shared/updates'
import signing from '../../build/signing.json'

interface Deps {
  dir:string
  currentVersion:string
  canInstall:boolean
  busy:()=>number
  confirm?:(version:string,busy:number)=>Promise<boolean>
  quit:()=>void
  changed:(view:UpdateView)=>void
  verify?:(bundle:string,version:string)=>Promise<void>
}
const BUNDLE_ID='com.apex.desktop'
// Electron's patched fs treats app.asar as a directory. Updates must validate and hash the physical file.
// Keep archive support enabled elsewhere; changing process.noAsar globally would break the running app.
const physicalFs:typeof nodeFs=process.versions.electron?require('original-fs'):nodeFs
const {createReadStream}=physicalFs
const {lstat,open,realpath}=physicalFs.promises
/** The publisher's Apple Team ID, when this build pins one (placeholder profiles do not). */
export function pinnedTeamId(profile:{teamId?:unknown}=signing):string|undefined {
  return typeof profile.teamId==='string' && /^[A-Z0-9]{10}$/.test(profile.teamId) && profile.teamId!=='TEAMID0000'?profile.teamId:undefined
}
/** Designated requirement every update must satisfy: same identifier, Apple anchor and, when pinned, same team. */
export function updateRequirement(team:string|undefined):string {
  return `=identifier "${BUNDLE_ID}" and anchor apple generic${team?` and certificate leaf[subject.OU] = "${team}"`:''}`
}
/** Rejects ad-hoc, unsigned or other-team signatures from `codesign -d --verbose=4` output. */
export function signatureDetailsAllowed(details:string,team:string|undefined):boolean {
  const actual=/^TeamIdentifier=(.+)$/m.exec(details)?.[1]?.trim()
  if(/Signature=adhoc/.test(details) || !actual || actual==='not set')return false
  return !team || actual===team
}
function exec(bin:string,args:string[],withStderr=false):Promise<string> {
  return new Promise((resolve,reject)=>execFile(bin,args,{timeout:30_000,maxBuffer:256*1024},(error,stdout,stderr)=>error?reject(new Error('Vérification du paquet de mise à jour impossible.')):resolve((withStderr?`${stdout}\n${stderr}`:stdout).trim())))
}
async function verifyBundle(bundle:string,version:string):Promise<void> {
  const team=pinnedTeamId()
  await exec('/usr/bin/codesign',['--verify','--deep','--strict',bundle])
  // codesign --verify alone accepts ad-hoc and self-signed bundles: pin the publisher too.
  if(!signatureDetailsAllowed(await exec('/usr/bin/codesign',['-d','--verbose=4',bundle],true),team))throw new Error('Le paquet n’est pas signé par l’éditeur d’Apex.')
  await exec('/usr/bin/codesign',['--verify','--deep','--strict','-R',updateRequirement(team),bundle])
  const plist=join(bundle,'Contents/Info.plist')
  const [id,actual]=await Promise.all([exec('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',plist]),exec('/usr/libexec/PlistBuddy',['-c','Print :CFBundleShortVersionString',plist])])
  if(id!==BUNDLE_ID || actual!==version) throw new Error('Le paquet ne correspond pas à cette version d’Apex.')
}
async function privateEntry(path:string,directory=false):Promise<void> {
  const info=await lstat(path)
  if(info.isSymbolicLink() || (directory?!info.isDirectory():!info.isFile()) || (process.getuid && info.uid!==process.getuid()) || (info.mode & 0o022)) throw new Error('Paquet de mise à jour local non fiable.')
}
async function checksum(path:string):Promise<string> {
  const hash=createHash('sha256')
  for await(const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/** Local, explicitly staged releases only. Checking never downloads, builds, quits or opens an app. */
export class LocalUpdates {
  private manifest?:UpdateManifest
  private installing=false
  private error?:string
  private phase?:UpdatePhase
  private request:Promise<void> | null=null
  private requestedVersion?:string
  private armed?:{bundle:string;version:string;sha256:string}
  private epoch=0
  private channel=true
  constructor(private deps:Deps) {}
  view():UpdateView {
    return {currentVersion:this.deps.currentVersion,...(this.manifest?{availableVersion:this.manifest.version}:{}),notes:this.manifest?.notes ?? [],canInstall:this.deps.canInstall,installing:this.installing,...(this.phase?{phase:this.phase}:{}),...(this.error?{error:this.error}:{}),channel:this.channel}
  }
  async check():Promise<UpdateView> {
    if(this.installing) return this.view()
    this.manifest=undefined;this.error=undefined;this.phase=undefined
    try {
      await privateEntry(this.deps.dir,true)
      const path=join(this.deps.dir,'latest.json')
      await privateEntry(path)
      if((await lstat(path)).size>64*1024) throw new Error('Métadonnées de mise à jour trop volumineuses.')
      const file=await open(path,'r')
      let manifest:UpdateManifest
      try {manifest=updateManifest(JSON.parse(await file.readFile('utf8')))} finally {await file.close()}
      this.channel=true
      if(newerVersion(manifest.version,this.deps.currentVersion)) this.manifest=manifest
    } catch(error) {
      const missing=(error as NodeJS.ErrnoException).code==='ENOENT'
      this.channel=!missing
      if(!missing) this.error=(error as Error).message
    }
    const view=this.view();this.deps.changed(view);return view
  }
  install(expectedVersion?:string):Promise<void> {
    if(this.request) {
      if(expectedVersion!==undefined && this.requestedVersion!==undefined && expectedVersion!==this.requestedVersion) return Promise.reject(new Error('Une autre mise à jour est déjà en préparation.'))
      return this.request
    }
    if(this.installing) return Promise.resolve()
    this.requestedVersion=expectedVersion
    const request=this.prepare(expectedVersion,++this.epoch).finally(()=>{this.request=null;this.requestedVersion=undefined})
    this.request=request;return request
  }
  private async prepare(expectedVersion:string|undefined,epoch:number):Promise<void> {
    await this.check()
    if(epoch!==this.epoch)return
    if(!this.deps.canInstall) throw new Error('Update est disponible dans Apex installé dans Applications.')
    const candidate=this.manifest
    if(!candidate) throw new Error('Aucune nouvelle version préparée.')
    if(expectedVersion!==undefined && candidate.version!==expectedVersion) throw new Error('La version disponible a changé. Vérifie Update avant de confirmer.')
    if(this.deps.busy() && !this.deps.confirm) throw new Error('Des conversations travaillent encore. Termine-les ou arrête-les avant Update.')
    this.installing=true;this.error=undefined;this.setPhase('consent')
    try {
      // Consent covers all local conversations, including work starting while the dialog is open.
      // Do not interrupt any engine until the selected package has also passed verification.
      if(this.deps.confirm && !await this.deps.confirm(candidate.version,this.deps.busy())) {
        if(epoch===this.epoch)this.cancel()
        return
      }
      if(epoch!==this.epoch)return
      this.setPhase('package')
      const release=join(this.deps.dir,'releases',candidate.version)
      const bundle=join(release,'Apex.app')
      await privateEntry(join(this.deps.dir,'releases'),true)
      await privateEntry(release,true)
      await privateEntry(bundle,true)
      const root=await realpath(this.deps.dir),actual=await realpath(bundle)
      if(!actual.startsWith(root+sep)) throw new Error('Paquet situé hors du dossier des mises à jour.')
      const asar=join(bundle,'Contents/Resources/app.asar')
      await privateEntry(asar)
      if(epoch!==this.epoch)return
      this.setPhase('checksum')
      if(await checksum(asar)!==candidate.sha256) throw new Error('Le paquet a changé depuis sa préparation.')
      if(epoch!==this.epoch)return
      this.setPhase('signature')
      await (this.deps.verify ?? verifyBundle)(bundle,candidate.version)
      if(epoch!==this.epoch)return
      if(this.deps.busy() && !this.deps.confirm) throw new Error('Une conversation a démarré. Update est reporté.')
      this.armed={bundle,version:candidate.version,sha256:candidate.sha256}
      this.setPhase('restart')
      this.deps.quit()
    } catch(error) {
      if(epoch!==this.epoch)return
      this.armed=undefined;this.installing=false;this.error=(error as Error).message;this.deps.changed(this.view());throw error
    }
  }
  cancel():void {
    this.epoch++
    this.armed=undefined;this.installing=false;this.phase=undefined;this.deps.changed(this.view())
  }
  private setPhase(phase:UpdatePhase):void {this.phase=phase;this.deps.changed(this.view())}
  /** A verified explicit update already has shutdown consent; do not ask again during before-quit. */
  hasPendingInstall():boolean {return !!this.armed}
  /** Version an armed install restarts into, if any. */
  pendingInstallVersion():string | undefined {return this.armed?.version}
  /** Only called after the app's quit decision and engine shutdown, never from a background check. */
  async launchHelper(script:string):Promise<void> {
    if(!this.armed) return
    const {O_WRONLY,O_APPEND,O_CREAT,O_NOFOLLOW}=physicalFs.constants
    const log=await open(join(this.deps.dir,'install.log'),O_WRONLY|O_APPEND|O_CREAT|O_NOFOLLOW,0o600)
    try {
      // The helper re-checks the publisher and the app.asar digest on the staged copy it installs.
      const child=spawn('/bin/zsh',[script,String(process.pid),this.armed.bundle,this.deps.dir,this.armed.version,this.armed.sha256,pinnedTeamId() ?? ''],{detached:true,stdio:['ignore',log.fd,log.fd],env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:process.env.HOME}})
      await new Promise<void>((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject)})
      child.unref()
    } finally {await log.close()}
  }
}

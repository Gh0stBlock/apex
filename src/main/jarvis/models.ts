// Parakeet model folder and the one-time install (spec 6.1 "Models"). The download runs in the
// helper's --install-models mode only, on the user's click; nothing here touches the network.
import {spawn as nodeSpawn,type ChildProcessWithoutNullStreams} from 'node:child_process'
import {existsSync,rmSync,rmdirSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {parseHelperLine,type HelperEvent} from '../../shared/jarvis/protocol'
import {helperEnv,type SpawnHelper} from './helper'

export const MODEL_FOLDERS=['parakeet-ultra','silero-vad']

/** Both model folders exist. Their files are verified by the helper (manifest, no extra file) when it loads them. */
export function modelsPresent(dir:string):boolean {
  try {return MODEL_FOLDERS.every(name=>statSync(join(dir,name)).isDirectory())} catch {return false}
}

/** Remove speech recognition models without removing the separate synthesis voice. */
export function removeModels(dir:string):void {
  for(const name of MODEL_FOLDERS)rmSync(join(dir,name),{recursive:true,force:true})
  if(existsSync(dir))try{rmdirSync(dir)}catch{/* Keep any other managed assets. */}
}

export class ModelInstaller {
  private child:ChildProcessWithoutNullStreams|null=null
  constructor(private readonly helperPath:()=>string,private readonly dir:string,private readonly spawn:SpawnHelper=nodeSpawn as SpawnHelper) {}
  get running():boolean {return !!this.child}

  start(onEvent:(event:HelperEvent)=>void,onExit:(ok:boolean)=>void,mode:'--install-models'|'--install-voice'='--install-models'):void {
    if(this.child)return
    let child:ChildProcessWithoutNullStreams
    try {child=this.spawn(this.helperPath(),[mode,this.dir],{env:helperEnv(),stdio:['pipe','pipe','pipe']})}
    catch {onExit(false);return}
    this.child=child
    let buffer='',ok=false,finished=false
    const finish=(success:boolean)=>{if(finished)return;finished=true;if(this.child===child)this.child=null;onExit(success)}
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',(chunk:string)=>{
      buffer+=chunk
      for(;;){
        const end=buffer.indexOf('\n')
        if(end<0)break
        const event=parseHelperLine(buffer.slice(0,end))
        buffer=buffer.slice(end+1)
        if(event && (event.type==='installProgress' || event.type==='installDone')){if(event.type==='installDone')ok=event.ok;onEvent(event)}
      }
      if(buffer.length>65536)buffer=''
    })
    child.stderr.on('data',()=>undefined)
    const ignore=()=>undefined
    child.stdin.on('error',ignore);child.stdout.on('error',ignore);child.stderr.on('error',ignore)
    child.on('error',()=>finish(false))
    child.on('exit',code=>finish(ok && code===0))
  }

  /** SIGTERM: the helper deletes its staging folder; nothing partial is kept. */
  cancel():void {
    const child=this.child
    this.child=null
    if(child)try{child.kill('SIGTERM')}catch{/* already gone */}
  }
}

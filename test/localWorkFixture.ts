import {EventEmitter} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Store} from '../src/main/store'
import {Accounts} from '../src/main/accounts'
import {Catalog} from '../src/main/catalog'
import {SessionManager} from '../src/main/sessions'
import {Engines} from '../src/main/engines'
import type {SpawnSpec} from '../src/main/claudeProcess'
import type {RelaisEvent} from '../src/shared/types'

export class LocalWorkProc extends EventEmitter {
  alive=false;stopRequested=false;pid=0;stderr='';sent:string[]=[];requests:{subtype:string;extra:any}[]=[];stopCalls=0
  failTaskStop=false;failStop=false;stopBarrier?:Promise<void>
  constructor(readonly spec:SpawnSpec){super()}
  get usable(){return this.alive && !this.stopRequested}
  get stopping(){return this.stopRequested}
  start(){this.alive=true}
  say(value:any){this.emit('message',value)}
  async request(subtype:string,extra:any={}){
    this.requests.push({subtype,extra})
    if(subtype==='initialize')return {fast_mode_state:'off',fast_mode_disabled_reason:'sdk_opt_in_required'}
    if(subtype==='stop_task'){
      if(this.failTaskStop)throw Error('Task cancellation not acknowledged')
      this.say({type:'system',subtype:'task_notification',task_id:extra.task_id,status:'stopped'})
    }
    return {}
  }
  sendUser(content:unknown,id:string){if(!this.usable)return false;this.sent.push(String(content));this.say({type:'user',uuid:id,message:{role:'user',content}});return true}
  respond(){} respondError(){}
  async stop(){this.stopCalls++;this.stopRequested=true;await this.stopBarrier;if(this.failStop)throw Error('Process exit not acknowledged');if(!this.alive)return;this.alive=false;this.emit('exit',{code:0,signal:null,stderr:''})}
  kill(){this.stopRequested=true;this.alive=false;this.emit('exit',{code:null,signal:'SIGTERM',stderr:''})}
}

export function localWorkFixture(){
  const dir=mkdtempSync(join(tmpdir(),'apex-local-work-')),store=new Store(dir),events:RelaisEvent[]=[],procs:LocalWorkProc[]=[]
  store.state.accounts=[{id:'a',kind:'cli',configDir:null,label:'Personal',letter:'P',color:'#788C5D',loggedIn:true},{id:'b',kind:'cli',configDir:null,label:'Backup',letter:'B',color:'#6A9BCC',loggedIn:true}]
  store.patchPrefs({setupCompleted:true,defaultAccountId:'a'})
  for(const id of ['main','other'])store.patchSession(id,{createdInRelais:true,accountId:'a',cwd:dir,title:`Work ${id}`,archived:false})
  const accounts=new Accounts(store,()=>{});accounts.refreshUsage=async()=>{}
  let manager!:SessionManager,changed=()=>{},emit=(event:RelaisEvent)=>{events.push(event)}
  const catalog=(()=>{const previous=process.env.RELAIS_DATA_DIR;process.env.RELAIS_DATA_DIR=dir
    try{return new Catalog({store,accountForUuid:()=>undefined,accountExists:id=>!!store.account(id),defaultAccountId:()=> 'a',statusOf:id=>manager.statusOf(id),isHeld:()=>false,backgroundState:id=>manager.backgroundState(id),activityMeta:id=>manager.activityMeta(id)})}
    finally{if(previous===undefined)delete process.env.RELAIS_DATA_DIR;else process.env.RELAIS_DATA_DIR=previous}})()
  manager=new SessionManager({store,accounts,catalog,catalogChanged:()=>changed(),emit:event=>emit(event),notify:()=>{},shouldNotify:()=>false,resolveBin:async()=>'/fixture/claude',envFor:async()=>({}),holders:async()=>new Map(),spawn:spec=>{const proc=new LocalWorkProc(spec);procs.push(proc);return proc as any}})
  const engines=new Engines({store,accounts,catalog,claude:manager,codex:{owns:()=>false,summaries:()=>[]} as any,journal:{has:()=>false} as any,changed:()=>changed(),emit:event=>emit(event)})
  const background=async(id='main')=>{await manager.send(id,`Fixture ${id}`);const proc=procs.at(-1)!;proc.say({type:'system',subtype:'task_started',task_id:`background-${id}`,description:`Local task ${id}`});proc.say({type:'result',subtype:'success',is_error:false,result:'Foreground finished',queued_turn_count:0});return proc}
  return {dir,store,accounts,manager,engines,events,procs,background,onEvent:(listener:typeof emit)=>{emit=event=>{events.push(event);listener(event)}},onChanged:(listener:()=>void)=>{changed=listener},dispose:async()=>{for(const proc of procs){proc.failStop=false;proc.stopBarrier=undefined}await manager.shutdown();accounts.dispose();store.flush();rmSync(dir,{recursive:true,force:true})}}
}

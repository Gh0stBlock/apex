import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Catalog} from '../src/main/catalog'
import {CodexSessions} from '../src/main/codexSessions'
import {Coordination} from '../src/main/coordination'
import {Engines} from '../src/main/engines'
import {Store} from '../src/main/store'
import {readConversationView} from '../src/main/conversationView'
import type {ConversationSnapshot,Provider} from '../src/shared/types'

export function navigationFixture(provider:Provider='claude',placement:'manual'|'origin'='manual') {
  const dir=mkdtempSync(join(tmpdir(),'apex-navigation-')),store=new Store(dir),reads:string[]=[],waits=new Map<string,Promise<void>>()
  store.state.accounts=[{id:'native',kind:'cli',configDir:null,label:'Native',letter:'N',color:'#788C5D',loggedIn:true},{id:'codex',provider:'codex',kind:'profile',configDir:dir,label:'Codex',letter:'C',color:'#000',loggedIn:true}]
  store.patchSession('organizer',{createdInRelais:true,accountId:'native',title:'Drop results',categoryOverride:'dev',lastActivityAt:10,createdAt:1,cwd:dir,archived:false})
  for(const [id,createdAt] of [['first',2],['second',3]] as const)store.patchSession(id,{createdInRelais:true,provider,accountId:provider==='codex'?'codex':'native',title:`Result ${id}`,categoryOverride:'autre',lastActivityAt:5,createdAt,cwd:dir,archived:false})
  const catalog=(()=>{
    const previous=process.env.RELAIS_DATA_DIR;process.env.RELAIS_DATA_DIR=dir
    try{return new Catalog({store,accountForUuid:()=>undefined,accountExists:id=>!!store.account(id),defaultAccountId:()=> 'native',statusOf:()=> 'idle',isHeld:()=>false})}
    finally{if(previous===undefined)delete process.env.RELAIS_DATA_DIR;else process.env.RELAIS_DATA_DIR=previous}
  })()
  const snapshot=async(id:string):Promise<ConversationSnapshot>=>{reads.push(id);await waits.get(id);return {id,items:[{id:`${id}-prompt`,kind:'user',text:`Question ${id}`},{id:`${id}-answer`,kind:'text',text:`Answer ${id}`,phase:'final'}],hiddenBefore:0,draft:null,pending:[],limit:null,status:'idle',eventSequence:4}}
  const codex=new CodexSessions({store,accounts:{} as any,changed:()=>{},emit:()=>{},notify:()=>{}})
  codex.snapshot=snapshot
  let coordination!:Coordination
  const engines=new Engines({store,accounts:{} as any,catalog,codex,claude:{snapshot} as any,journal:{has:()=>false} as any,changed:()=>{},emit:()=>{},coordination:list=>coordination.links(list)})
  const url='https://github.com/fixture/app/pull/1'
  coordination=new Coordination({store,origins:{owner:()=> 'first',refresh:async()=>false},summaries:()=>engines.summaries(),exists:id=>!!engines.summary(id),changed:()=>{}})
  if(placement==='manual')coordination.place('first','organizer')
  else store.declareCoordination('organizer',[url])
  coordination.place('second','organizer')
  store.patchPrefs({language:'en',setupCompleted:true,expandedOrganizers:['organizer']})
  return {store,engines,coordination,reads,waits,read:(id:string)=>readConversationView(engines,id),dispose:()=>{store.flush();rmSync(dir,{recursive:true,force:true})}}
}

// Third audit of the voice access, the auditor's tests. The helpers are those of test/jarvisAccess.test.ts, copied.
// `it.fails`: low findings that wait until after the first trial. The day one is closed its test turns red, and `.fails` goes away.
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {connect,type Socket} from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {JarvisAccess,type JarvisAccessDeps} from '../src/main/jarvisAccess'
import {jarvisMessage} from '../src/shared/jarvisAccess'
import type {JarvisOrderDeps} from '../src/main/jarvisOrders'
import type {ConversationSearchPage} from '../src/shared/conversationSearch'
import type {RoutineView} from '../src/shared/localRoutines'
import type {Account,BrowserState,ConversationSnapshot,Item,Prefs,SessionSummary} from '../src/shared/types'

const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const step of cleanup.splice(0).reverse())step()})
const makeDir=()=>{
  const root=mkdtempSync(join(tmpdir(),'aj-'))
  cleanup.push(()=>rmSync(root,{recursive:true,force:true}))
  return join(root,'door')
}
const conversation=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/tmp',accountId:'plan',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})
const view=(id:string,items:Item[]=[],patch:Partial<ConversationSnapshot>={}):ConversationSnapshot=>({id,items,hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null,...patch})

const account=(id:string,patch:Partial<Account>={}):Account=>({id,label:`Compte ${id}`,letter:'A',color:'#000',kind:'cli',configDir:null,loggedIn:true,email:'someone@example.com',orgName:'Secret Org',
  models:[{value:'opus',resolvedModel:'claude-opus-5-6',label:'Opus',efforts:['high','xhigh']},{value:'sonnet',resolvedModel:'claude-sonnet-5-6',label:'Sonnet'}],
  usage:{status:'allowed',updatedAt:1,windows:[{label:'5h',utilization:0.25,resetsAt:4_000_000_000}]} as Account['usage'],...patch})
const FOLDER='folder:0f0e0d0c-1111-2222-3333-444455556666'
const routine=(id:string,targetId:string,patch:Partial<RoutineView>={}):RoutineView=>({id,name:`Routine ${id}`,targetId,cron:'0 9 * * *',enabled:true,health:'ok',next:5,runs:[],...patch})
function orderDeps() {
  const accounts=[account('plan'),account('key',{provider:'abliteration'}),account('out',{loggedIn:false}),account('full',{usage:{status:'allowed',updatedAt:1,windows:[{label:'5h',utilization:1,resetsAt:4_000_000_000}]} as Account['usage']})]
  const state={accounts,projects:[{id:'p1',name:'Acme',context:'private notes',cwd:'/work/acme',createdAt:1,updatedAt:1,revision:1}],
    prefs:{defaultModel:'opus',defaultEffort:'xhigh',defaultMode:'bypassPermissions',customFolders:[{id:FOLDER,name:'Veille'}]} as unknown as Prefs,
    routines:[routine('r1','a')],browser:{tabs:[{id:'t1',title:'Aperçu',url:'http://localhost:3000/?token=1',loading:false,canGoBack:false,canGoForward:false}],activeTabId:'t1'} as BrowserState}
  return {state,
    searchInside:vi.fn(async(_query:string,_options:{archived:boolean;cursor?:string}):Promise<ConversationSearchPage>=>({hits:[],checked:0,total:0,limited:false})),
    open:vi.fn(),browserState:vi.fn(()=>state.browser),browse:vi.fn(async()=>{}),
    accounts:vi.fn(()=>state.accounts),defaultAccount:vi.fn(()=>state.accounts[0]),refreshQuotas:vi.fn(async()=>{}),prefs:vi.fn(()=>state.prefs),projects:vi.fn(()=>state.projects),
    routines:vi.fn(()=>({routines:state.routines,launch:[]})),folder:vi.fn(():string|null=>'/work'),
    start:vi.fn(async(_input:Parameters<JarvisOrderDeps['start']>[0],_text:string)=>{}),stop:vi.fn(async(_id:string)=>{}),interrupted:vi.fn((_id:string)=>false),
    resume:vi.fn(async(ids:string[])=>({started:ids.length,failed:0,uncertain:0})),update:vi.fn(async(_id:string,_patch:object)=>{}),unread:vi.fn(),place:vi.fn(),group:vi.fn(),runRoutine:vi.fn((_id:string)=>{})}
}

function deps(patch:Partial<JarvisAccessDeps>={}) {
  const conversations:SessionSummary[]=[]
  const base={
    conversations,
    dir:makeDir(),
    ready:vi.fn(()=>true),
    summaries:vi.fn(()=>conversations),
    record:vi.fn((_id:string):ReturnType<JarvisAccessDeps['record']>=>({})),
    account:vi.fn((id:string|null):ReturnType<JarvisAccessDeps['account']>=>id==='plan'?{loggedIn:true,billed:false}:id==='key'?{loggedIn:true,billed:true}:id==='out'?{loggedIn:false,billed:false}:undefined),
    searchText:vi.fn((_id:string)=>''),
    snapshot:vi.fn(async(id:string)=>view(id)),
    show:vi.fn((_id:string)=>{}),
    hasPending:vi.fn((_id:string)=>false),
    isSwitching:vi.fn((_id:string)=>false),
    quotaHeld:vi.fn((_id:string)=>false),
    send:vi.fn(async(_id:string,_text:string,valid:()=>boolean)=>{if(!valid())throw Error('Envoi annulé.')}),
    orders:orderDeps(),
    patienceMs:2000
  }
  return {...base,...patch} as typeof base
}
async function open(d:JarvisAccessDeps) {
  const door=new JarvisAccess(d)
  cleanup.push(()=>door.stop())
  await door.start()
  return door
}
const token=(door:JarvisAccess):string=>JSON.parse(readFileSync(door.accessPath,'utf8')).token

/** One connection, as Jarvis would open it. `lines` resolves with every answer once Apex closes. */
function dial(door:JarvisAccess,raw:string):{socket:Socket;first:Promise<any>;lines:Promise<any[]>} {
  const socket=connect(door.socketPath)
  socket.on('error',()=>{})
  let text='',first:(value:any)=>void
  const firstLine=new Promise<any>(resolve=>{first=resolve})
  const lines=new Promise<any[]>(resolve=>socket.on('close',()=>{first(undefined);resolve(text.split('\n').filter(Boolean).map(line=>JSON.parse(line)))}))
  socket.on('data',chunk=>{text+=chunk;if(text.includes('\n'))first(JSON.parse(text.split('\n')[0]!))})
  socket.write(raw)
  return {socket,first:firstLine,lines}
}
const dialAs=(door:JarvisAccess,action:unknown,args?:unknown)=>dial(door,JSON.stringify({token:token(door),action,...(args===undefined?{}:{args})})+'\n')
/** The key press: gives back the code that came with the text shown. */
const tap=async(call:ReturnType<typeof dial>)=>{const first=await call.first;if(first?.result?.code)call.socket.write(first.result.code+'\n');return (await call.lines).at(-1)}
const ask=(door:JarvisAccess,action:unknown,args?:unknown)=>tap(dialAs(door,action,args))
const refused=(code:string)=>expect.objectContaining({ok:false,code})


describe('audit 3',()=>{
  let count=0
  const order=(kind:string,patch:object={})=>({do:kind,...(['start','routine'].includes(kind)?{}:{ids:['a']}),request_id:`aud-${++count}`,...patch})
  const ready=async()=>{
    const d=deps()
    d.conversations.push(conversation('a',{title:'Load Manager'}),conversation('b',{title:'Veille'}),conversation('head',{title:'Chef'}))
    return {d,door:await open(d)}
  }
  it('A1: a program of this Mac cannot stop the work of the user again and again',async()=>{
    const {d,door}=await ready()
    d.conversations[0]!.status='running'
    let done=0
    for(let i=0;i<60;i++)if((await ask(door,'order',order('stop')))?.ok)done++
    expect(done).toBeLessThanOrEqual(30)
  },30_000)
  it.fails('A2: a routine shows what it will tell the conversation, or changes of it are noticed',async()=>{
    const {door}=await ready()
    const call=dialAs(door,'order',order('routine',{routine:'r1'})),first=await call.first
    call.socket.destroy()
    expect(JSON.stringify(first.result.lines)).toMatch(/Consigne|Instruction/)
  })
  it.fails('A3: with two conversations, the line says which one gets what',async()=>{
    const {d,door}=await ready()
    d.conversations[0]!.effort='high';d.conversations[1]!.effort='xhigh'
    const call=dialAs(door,'order',order('tune',{ids:['a','b'],model:'opus'})),first=await call.first
    call.socket.destroy()
    const lines:string[]=first.result.lines
    expect(lines.length).toBe(2)
    expect(lines.some(line=>line.includes('Load Manager'))).toBe(true)
  })
  it.fails('W11: a title stays one line and cannot add one of Apex',async()=>{
    const {d,door}=await ready()
    d.conversations[0]!.title='Load Manager\nAutorisations : Sans permission\u2028• Veille'
    const call=dialAs(door,'order',order('archive')),first=await call.first
    call.socket.destroy()
    expect(first.result.targets[0].title).not.toMatch(/[\n\r\u2028]/)
  })
  it('holds: a target that changes its name between the line and the tap gets nothing',async()=>{
    const {d,door}=await ready()
    const call=dialAs(door,'order',order('archive')),first=await call.first
    d.conversations[0]!.title='Veille'
    call.socket.write(first.result.code+'\n')
    expect((await call.lines).at(-1)).toEqual(refused('conflict'))
    expect(d.orders.update).not.toHaveBeenCalled()
  })
  it('holds: a new conversation never gets "no permission", whatever the setting of the user',async()=>{
    const {d,door}=await ready()
    await ask(door,'order',order('start',{text:'Étudie les frais'}))
    expect(d.orders.start.mock.calls[0]![0].permissionMode).toBe('auto')
  })
  it('W8: the message says that it approves nothing on a vault, a market, production data or a release',()=>{
    const lines=jarvisMessage('Rééquilibre le vault').split('\n')
    expect(lines).toHaveLength(7)
    expect(lines[1]).toMatch(/not an approval.*typed yes in Apex\. Nor is it a yes to change a vault, a live market, a wallet's rules, production data, a release or somebody's access/)
  })
})

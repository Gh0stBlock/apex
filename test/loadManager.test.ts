import {EventEmitter} from 'node:events'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {LoadView} from '../src/shared/loadManager'
import {emptyLoadView} from '../src/shared/loadManager'
import {LoadManager,type DispatcherChild,type LoadManagerOptions} from '../src/main/loadManager'
import {serveDispatcher,type FromDispatcher,type ToDispatcher} from '../src/main/loadManager/dispatcher-entry'
import {folder,program,until} from './loadManagerFixtures'

/** The utility process, played here. `mute` accepts everything and answers nothing. */
class Child extends EventEmitter {
  pid=0
  heard:ToDispatcher[]=[]
  gone=false
  constructor(private receive?:(message:ToDispatcher)=>void) {super()}
  postMessage(message:ToDispatcher):void {this.heard.push(message);this.receive?.(message)}
  say(message:FromDispatcher):void {this.emit('message',message)}
  kill():boolean {if(!this.gone){this.gone=true;queueMicrotask(()=>this.emit('exit'))}return true}
}
let place:ReturnType<typeof folder>,made:LoadManager[]=[],children:Child[],shown:LoadView[]
const child=(make:(child:Child)=>(message:ToDispatcher)=>void):Child=>{const one:Child=new Child(message=>make(one)(message));children.push(one);return one}
const answers=(one:Child)=>(message:ToDispatcher):void=>{
  if(message.kind==='start')one.say({kind:'ready'})
  if(message.kind==='ping')one.say({kind:'pong',nonce:message.nonce,listening:true})
}
function manager(over:Partial<LoadManagerOptions>={}):LoadManager {
  const one=new LoadManager({
    dir:place.dir,settings:()=>({}),owners:()=>new Map([[50,'c1']]),heat:()=>'nominal',conversations:()=>({active:3,waiting:2}),changed:view=>shown.push(view),
    fork:()=>child(answers) as unknown as DispatcherChild,path:async()=>`${place.tools}:/usr/bin`,names:async()=>['SHELL_TOKEN'],environment:{HOME:'/h',CLAUDE_ENV_FILE:'/h/mine.sh'},
    pulse:{every:30,misses:3,kill:50,restart:40},...over
  })
  made.push(one)
  return one
}
beforeEach(()=>{place=folder();children=[];shown=[];program(join(place.tools,'forge'),'#!/bin/sh\n')})
afterEach(async()=>{await Promise.all(made.map(one=>one.stop()));made=[];place.clean()})

it('off: gives nothing to the engines, starts nothing, and never shows a number it has not read',()=>{
  const one=manager()
  for(const kind of ['claude','codex','antigravity'] as const)expect(one.engine(kind,'c1')).toEqual({env:{},pathPrefix:'',args:[]})
  expect(one.view()).toMatchObject({status:'off',jobs:[],mac:{busy:null,measuredAt:null}})
  expect(children).toEqual([]);expect(existsSync(join(place.dir,'bin'))).toBe(false)
})

it('tells each engine where the wrappers are, in the way that engine reads',async()=>{
  const one=manager();await one.start()
  const bin=join(place.dir,'bin'),path=`${bin}:${place.tools}:/usr/bin`
  expect(one.engine('claude','c1')).toEqual({env:{APEX_CONVERSATION:'c1',PATH:path,CLAUDE_ENV_FILE:join(place.dir,'claude-env.sh'),APEX_USER_ENV_FILE:'/h/mine.sh'},pathPrefix:bin,args:[]})
  expect(one.engine('codex')).toEqual({env:{},pathPrefix:bin,args:['-c',`shell_environment_policy.set.PATH="${path}"`]})
  expect(one.engine('antigravity','c1')).toEqual({env:{APEX_CONVERSATION:'c1'},pathPrefix:bin,args:[]})
  // The user's own file first, then our folder in front.
  expect(readFileSync(join(place.dir,'claude-env.sh'),'utf8')).toMatch(/APEX_USER_ENV_FILE[\s\S]*export PATH=/)
})

it('starts the queue with names of variables only, never a value',async()=>{
  await manager({environment:{MY_TOKEN:'secret-value'}}).start()
  expect(children[0].heard[0]).toMatchObject({kind:'start',usual:['MY_TOKEN','SHELL_TOKEN'],state:{owners:[[50,'c1']],heat:'nominal',active:3}})
  expect(JSON.stringify(children[0].heard)).not.toContain('secret-value')
})

it('adds the conversations to the view, and finds the one of a Codex thread',async()=>{
  const one=manager({thread:id=>id==='t1'?'c9':undefined});await one.start()
  const job=(id:string,conversationId:string):LoadView['jobs'][number]=>({id,kind:'tests',project:'p',conversationId,state:'running',places:2,since:1})
  children[0].say({kind:'view',view:{...emptyLoadView(10,{},'on'),jobs:[job('a','codex:t1'),job('b','codex:t2'),job('c','c1')]}})
  expect(one.view().jobs.map(item=>item.conversationId)).toEqual(['c9',undefined,'c1'])
  expect(one.view()).toMatchObject({status:'on',conversations:{active:3,waiting:2}})
  expect(shown.at(-1)).toBe(one.view())
})

it('replaces a queue that hangs, fast, and shows that it stopped meanwhile',async()=>{
  let hang=true
  const one=manager({fork:()=>child(hang?()=>()=>undefined:answers) as unknown as DispatcherChild})
  await one.start();children[0].say({kind:'view',view:{...emptyLoadView(10,{},'on'),mac:{...emptyLoadView(10).mac,busy:4,measuredAt:1}}})
  hang=false
  await until(()=>children.length===2)
  expect(children[0].gone).toBe(true)
  expect(shown.some(view=>view.status==='stopped' && view.mac.busy===null)).toBe(true)
  await new Promise(resolve=>setTimeout(resolve,250))
  expect(children).toHaveLength(2)
})

it('failure review 3: a hung queue is replaced well before the wrappers stop waiting (45 s)',async()=>{
  vi.useFakeTimers()
  try {
    const one=manager({pulse:undefined,fork:()=>child(()=>()=>undefined) as unknown as DispatcherChild})
    await one.start()
    // The child ignores the polite stop: it goes only when it is killed.
    children[0].kill=()=>true;children[0].pid=2_147_483_000
    const killed=vi.spyOn(process,'kill').mockImplementation(()=>{children[0].emit('exit');return true})
    let waited=0
    while(children.length<2 && waited<60_000){await vi.advanceTimersByTimeAsync(500);waited+=500}
    killed.mockRestore()
    expect(waited).toBeLessThanOrEqual(27_000);expect(children).toHaveLength(2)
    const stopping=one.stop();await vi.advanceTimersByTimeAsync(5000);await stopping
  } finally{vi.useRealTimers()}
})

it('starts again after a crash, more slowly each time, and never after a stop',async()=>{
  const one=manager({fork:()=>{const made=child(()=>()=>undefined);queueMicrotask(()=>made.kill());return made as unknown as DispatcherChild}})
  await one.start();await until(()=>children.length>=3)
  await one.stop()
  const count=children.length
  await new Promise(resolve=>setTimeout(resolve,200))
  expect(children).toHaveLength(count);expect(one.view().status).toBe('off')
})

it('a queue that cannot listen is replaced, not kept',async()=>{
  let bad=true
  const one=manager({fork:()=>child(made=>message=>{if(message.kind==='start' && bad){bad=false;made.say({kind:'failed',error:'no'})}else answers(made)(message)}) as unknown as DispatcherChild})
  await one.start();await until(()=>children.length===2)
})

it('stop: commands already started go on, new ones run at once, engines get nothing',async()=>{
  const one=manager();await one.start()
  expect(existsSync(join(place.dir,'off'))).toBe(false)
  await one.stop()
  expect(existsSync(join(place.dir,'off'))).toBe(true)
  expect(children[0].heard.at(-1)).toEqual({kind:'stop'});expect(children[0].gone).toBe(true)
  expect(one.engine('claude','c1').env).toEqual({})
  await one.start();expect(existsSync(join(place.dir,'off'))).toBe(false)
})

it('a start that fails leaves it off, and says so to its caller',async()=>{
  const one=manager({fork:()=>{throw Error('no process')}})
  await expect(one.start()).rejects.toThrow('no process')
  expect(one.view().status).toBe('off');expect(one.engine('claude').env).toEqual({})
})

it('sends new settings at once, and the same state only once',async()=>{
  let margin=2
  const one=manager({settings:()=>({margin})});await one.start()
  one.settingsChanged();expect(children[0].heard.filter(message=>message.kind==='state')).toEqual([])
  margin=4;one.settingsChanged();one.settingsChanged()
  expect(children[0].heard.filter(message=>message.kind==='state')).toMatchObject([{state:{settings:{margin:4}}}])
})

it('gives the folder of a command by its id, null when it is gone, and an error when the queue stays silent',async()=>{
  const one=manager({fork:()=>child(made=>message=>{
    answers(made)(message)
    if(message.kind==='folder' && message.job!=='lost')made.say({kind:'folder',nonce:message.nonce,folder:message.job==='here'?'/work/app':null})
  }) as unknown as DispatcherChild})
  await expect(one.folder('here')).rejects.toThrow('ne répond pas')
  await one.start()
  expect(await Promise.all([one.folder('ended'),one.folder('here')])).toEqual([null,'/work/app'])
  vi.useFakeTimers()
  try {
    const lost=expect(one.folder('lost')).rejects.toThrow('ne répond pas')
    await vi.advanceTimersByTimeAsync(5_000);await lost
  } finally{vi.useRealTimers()}
})

it('from the manager to the real queue: ready, alive, and gone after a stop',async()=>{
  const one=manager({fork:()=>{let receive:(message:ToDispatcher)=>void;const made:Child=child(()=>message=>receive(message));receive=serveDispatcher({post:message=>made.say(message),exit:()=>made.kill()});return made as unknown as DispatcherChild}})
  await one.start()
  await until(()=>one.view().status==='on')
  await until(()=>one.view().mac.busy!==null)
  await new Promise(resolve=>setTimeout(resolve,300))
  expect(children).toHaveLength(1)
  await one.stop()
  expect(existsSync(join(place.dir,'queue.sock'))).toBe(false)
})

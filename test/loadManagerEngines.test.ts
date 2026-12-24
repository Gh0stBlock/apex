import {EventEmitter} from 'node:events'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {CodexAccounts} from '../src/main/codexAccounts'
import {LoadManager,type DispatcherChild} from '../src/main/loadManager'
import {LoadManagerHost} from '../src/main/loadManagerHost'
import {Store} from '../src/main/store'
import {emptyLoadView,type LoadView} from '../src/shared/loadManager'

// What the module costs the main process, and whether every engine really meets the queue.
const temporary=(name:string)=>mkdtempSync(join(tmpdir(),`${name}-`))
const stops:(()=>Promise<void>)[]=[]
afterEach(async()=>{vi.useRealTimers();for(const stop of stops.splice(0))await stop()})
function manager(over:Partial<ConstructorParameters<typeof LoadManager>[0]>={}) {
  const queue={say:(_view:LoadView)=>undefined as void,heard:[] as any[]}
  const made=new LoadManager({
    dir:temporary('lm-engines'),settings:()=>({}),owners:()=>new Map(),heat:()=>'nominal',conversations:()=>({active:1,waiting:0}),changed:()=>undefined,path:async()=>'/usr/bin',
    fork:()=>{
      const child=Object.assign(new EventEmitter(),{pid:undefined,kill:()=>{setImmediate(()=>child.emit('exit'));return true},postMessage:(message:unknown)=>{queue.heard.push(message)}})
      queue.say=view=>{child.emit('message',{kind:'view',view})}
      return child as unknown as DispatcherChild
    },pulse:{every:600_000,misses:3,kill:10,restart:10},...over
  })
  stops.push(()=>made.stop())
  return {made,queue}
}

it('counts the conversations every five seconds, not at each view: there can be thousands of them',async()=>{
  const conversations=vi.fn(()=>({active:2,waiting:1})),{made,queue}=manager({conversations})
  await made.start()
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+10_000)
  conversations.mockClear()
  for(let i=0;i<30;i++)queue.say(emptyLoadView(10,{},'on'))
  expect(conversations).toHaveBeenCalledTimes(1)
  expect(made.view().conversations).toMatchObject({active:2,waiting:1})
  vi.setSystemTime(Date.now()+5_000);queue.say(emptyLoadView(10,{},'on'))
  expect(conversations).toHaveBeenCalledTimes(2)
})

it('an engine that starts while the module starts waits for it, and never keeps a PATH without the queue',async()=>{
  let give=(_path:string)=>undefined as void
  const {made}=manager({path:()=>new Promise(resolve=>{give=resolve as typeof give})})
  const host=new LoadManagerHost({cores:10,enabled:()=>true,settings:()=>({}),save:()=>undefined,create:()=>made,changed:()=>undefined,project:async()=>null,confirmProject:async()=>false})
  const starting=host.sync(),codex=host.ready().then(()=>host.engine('codex'))
  await new Promise(resolve=>setTimeout(resolve,20))
  give('/usr/bin');await starting
  expect((await codex).args.join(' ')).toMatch(/shell_environment_policy\.set\.PATH=".*\/bin:\/usr\/bin"/)
})

it('Codex names the processes that run the commands of its accounts, while they live',async()=>{
  const store=new Store(temporary('lm-codex'))
  store.state.accounts=[{id:'x',provider:'codex',kind:'profile',configDir:null,label:'X',letter:'X',color:'#000',loggedIn:true}]
  const server=Object.assign(new EventEmitter(),{alive:true,pid:4242 as number|undefined,start:async()=>undefined,call:async()=>({}),respond:()=>undefined,reject:()=>undefined,stop:async()=>undefined})
  const accounts=new CodexAccounts({store,changed:()=>undefined,openLogin:async()=>undefined,spawn:async()=>server} as any)
  expect(accounts.processes()).toEqual([])
  await accounts.server('x')
  expect(accounts.processes()).toEqual([4242])
  server.emit('exit')
  expect(accounts.processes()).toEqual([])
})

import {existsSync,mkdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {connect,type Socket} from 'node:net'
import {join} from 'node:path'
import {afterEach,beforeEach,expect,it} from 'vitest'
import type {Connector,ConnectorInfo} from '../src/main/loadManager/connector'
import type {Dispatcher} from '../src/main/loadManager/dispatcher'
import type {LoadProcess} from '../src/main/loadManager/macReading'
import {loadSocket} from '../src/main/loadManager/wrappers'
import {ALLOWED,folder,machine,queue,readings,state,until} from './loadManagerFixtures'

let place:ReturnType<typeof folder>,open:Dispatcher[]=[],sockets:Socket[]=[],processes:Map<number,LoadProcess>,clock:number
const born=(pid:number,ppid=1,cpu=0):void=>{processes.set(pid,{pid,ppid,started:`start ${pid}`,cpu,path:`/x/p${pid}`})}
const list=(over:Parameters<typeof readings>[0]={}):ReturnType<typeof readings>=>readings({processes:async()=>new Map([...processes].map(([pid,process])=>[pid,{...process}])),alive:pid=>processes.has(pid),...over})
const start=async(over:Parameters<typeof queue>[1]={},from?:Parameters<typeof queue>[2]):ReturnType<typeof queue>=>{const made=await queue(place.dir,{readings:list(),now:()=>clock,...over},from);open.push(made.dispatcher);return made}
interface Wrapper {socket:Socket;lines:string[];closed:boolean;send(text:string):void}
/** What the client says, without its shell. */
function ask(pid:number,args:string[]=['build'],more:string[]=[],tool='forge'):Wrapper {
  if(!processes.has(pid))born(pid)
  const socket=connect(loadSocket(place.dir)),made:Wrapper={socket,lines:[],closed:false,send:text=>void socket.write(`${text}\n`)}
  socket.setEncoding('utf8');socket.on('data',(text:string)=>made.lines.push(...text.split('\n').filter(Boolean)));socket.on('close',()=>{made.closed=true});socket.on('error',()=>undefined)
  made.send(['apex 1',`pid ${pid}`,`tool ${tool}`,`cwd ${place.project}`,'names PATH',...more,...args.map(arg=>`arg ${arg}`),'end'].join('\n'))
  sockets.push(socket)
  return made
}
const went=(made:Wrapper):string|undefined=>made.lines.find(line=>line==='mac' || line.startsWith('remote\t'))
const pause=(ms=250):Promise<void>=>new Promise(resolve=>setTimeout(resolve,ms))
const connector=(info:()=>Promise<ConnectorInfo>):()=>Connector=>()=>({program:'/x/connector',info})
const far=(free=8):Promise<ConnectorInfo>=>Promise.resolve({name:'fake',left:null,machines:[machine({free})]})
const settings={...ALLOWED,connector:'/x/connector'}

beforeEach(()=>{place=folder();processes=new Map();clock=1_766_540_000_000})
afterEach(()=>{for(const socket of sockets)socket.destroy();for(const dispatcher of open)dispatcher.stop();open=[];sockets=[];place.clean()})

it('twenty requests of the same instant never pass together',async()=>{
  const {view}=await start(),all=Array.from({length:20},(_,i)=>ask(100+i))
  await until(()=>view().jobs.length===20);await pause()
  // 10 cores, a margin of 2, 1 used by others: 7 places, 4 for the first and 3 for the next.
  expect(all.filter(went)).toHaveLength(2)
  expect(view().jobs.filter(job=>job.state==='running').map(job=>job.places).sort()).toEqual([3,4])
  expect(view().jobs.filter(job=>job.state==='waiting').map(job=>job.ahead)).toEqual(Array.from({length:18},(_,i)=>i))
})

it('writes a start on the disk before it answers, and only in a private folder',async()=>{
  await start()
  const made=ask(100)
  let kept=''
  made.socket.on('data',()=>{if(!kept && went(made))kept=readFileSync(join(place.dir,'running.json'),'utf8')})
  await until(()=>kept)
  expect(JSON.parse(kept).jobs).toMatchObject([{pid:100,started:'start 100',place:'mac',places:4}])
  expect(kept).not.toContain(place.project)
  expect(statSync(loadSocket(place.dir)).mode&0o777).toBe(0o600)
})

it('the same process number with another start is not the same command',async()=>{
  const {view,dispatcher}=await start()
  const made=ask(100);await until(()=>went(made))
  processes.set(100,{...processes.get(100)!,started:'later'});clock+=6000
  await until(()=>view().finished.length===1)
  expect(view().finished[0].end).toBe('unseen')
  dispatcher.stop()
})

it('without the list of processes the command runs at once: it could be waiting for its parent',async()=>{
  await start({readings:list({processes:async()=>null})})
  const made=ask(100)
  await until(()=>made.lines.length)
  expect(made.lines).toEqual(['direct'])
})

it('nothing measured yet: one command at a time, and the view says unknown, never zero',async()=>{
  const {view}=await start({readings:list({cores:()=>null,memory:async()=>{throw Error('no')},disk:async()=>null})})
  const first=ask(100);await until(()=>went(first))
  ask(101);await until(()=>view().jobs.length===2);await pause()
  expect(view().jobs.map(job=>job.state)).toEqual(['running','waiting'])
  expect(view().mac).toMatchObject({busy:null,measuredAt:null,freeDiskBytes:null,memory:'unknown'})
})

it('decides nothing before the first reading, and then in the order of the requests',async()=>{
  let read=false
  const {view}=await start({settle:600,cores:4,readings:list({cores:()=>read?{busy:0}:null})})
  // The younger one is the first to come back.
  const younger=ask(100,['build'],[`job j2 ${clock-1000} 0`]);await pause(200)
  const older=ask(101,['build'],[`job j1 ${clock-9000} 0`]);await until(()=>view().jobs.length===2)
  expect(went(younger)).toBeUndefined();read=true
  await until(()=>went(older));expect(went(younger)).toBeUndefined()
})

it('drops a waiting command whose engine is gone, and tells its wrapper',async()=>{
  born(50)
  const {view}=await start({readings:list({cores:()=>({busy:10})})},state({owners:[[50,'c1']]}))
  born(100,50)
  const made=ask(100)
  await until(()=>view().jobs.length===1)
  expect(view().jobs[0].conversationId).toBe('c1')
  processes.delete(50)
  await until(()=>made.lines.includes('gone'));await until(()=>!view().jobs.length)
})

it('gives the wrapper the process of its engine, even when that engine is known only later',async()=>{
  born(50);born(60)
  const {dispatcher,view}=await start({readings:list({cores:()=>({busy:10})})},state({owners:[[50,'c1']]}))
  born(100,50);born(101,60)
  const known=ask(100),late=ask(101)
  await until(()=>view().jobs.length===2)
  expect(known.lines[0]).toMatch(/^queued [\w-]+ \d+ 50 [\w-]+$/);expect(late.lines[0]).toMatch(/^queued [\w-]+ \d+ 0 [\w-]+$/)
  dispatcher.set(state({owners:[[50,'c1'],[60,'c2']]}))
  await until(()=>late.lines.includes('engine 60'))
  expect(view().jobs.map(job=>job.conversationId)).toEqual(['c1','c2'])
})

it('a command that computes nothing for five minutes gives its places back',async()=>{
  const {view}=await start({readings:list({cores:()=>({busy:0})}),cores:5})
  const quiet=ask(100);await until(()=>went(quiet))
  const next=ask(101);await until(()=>view().jobs.length===2)
  expect(view().jobs[1]).toMatchObject({state:'waiting',reason:'mac-busy'})
  for(let i=0;i<63 && !went(next);i++){clock+=6000;await pause(110)}
  expect(went(next)).toBe('mac')
  expect(view().jobs[0].state).toBe('idle')
},20_000)

it('a Mac that slept ten minutes does not make its commands idle',async()=>{
  const {view}=await start()
  const made=ask(100);await until(()=>went(made))
  for(let i=0;i<3;i++){clock+=6000;await pause(150)}
  clock+=600_000;await pause(300)
  expect(view().jobs[0].state).toBe('running')
})

it('names what holds the cores when it is not the queue',async()=>{
  born(70)
  const {view}=await start({readings:list({cores:()=>({busy:10})})})
  ask(100);await until(()=>view().jobs.length===1)
  processes.get(70)!.cpu=60;clock+=6000
  await until(()=>view().outside.length)
  expect(view().outside[0]).toMatchObject({name:'p70',system:false})
  await until(()=>view().jobs[0].cause);expect(view().jobs[0]).toMatchObject({reason:'mac-taken',cause:'p70'})
})

it('waits a few seconds for the first answer of the machines instead of guessing',async()=>{
  let answer=(_:ConnectorInfo):void=>undefined
  const {view}=await start({connector:connector(()=>new Promise(resolve=>{answer=resolve}))},state({settings,active:0}))
  const made=ask(100);await until(()=>view().jobs.length===1);await pause()
  expect(went(made)).toBeUndefined()
  answer(await far())
  await until(()=>went(made))
  expect(went(made)!.split('\t').slice(0,5)).toEqual(['remote','/x/connector','m1','4','1'])
})

it('knows where each command was started, and neither the view nor the disk says it',async()=>{
  const {view,dispatcher}=await start()
  const made=ask(100);await until(()=>went(made))
  ask(101);await until(()=>view().jobs.length===2)
  const ids=view().jobs.map(job=>job.id)
  expect(ids.map(id=>dispatcher.folder(id))).toEqual([place.project,place.project])
  expect(dispatcher.folder('ended')).toBeNull()
  expect(JSON.stringify(view())+readFileSync(join(place.dir,'running.json'),'utf8')).not.toContain(place.project)
})

it('shows what the connector says it has left and costs, and nothing when it says nothing',async()=>{
  let info:ConnectorInfo={name:'fake',unit:'units',left:12.5,machines:[machine({id:'a',perHour:0.2}),machine({id:'b',state:'silent',perHour:0.1}),machine({id:'c',state:'gone',perHour:9})]}
  const {view}=await start({connector:connector(()=>Promise.resolve(info))},state({settings}))
  await until(()=>view().spending)
  expect(view().spending).toMatchObject({unit:'units',left:12.5});expect(view().spending!.perHour).toBeCloseTo(0.3)
  info={name:'fake',left:null,machines:[machine()]};clock+=61_000
  await until(()=>view().machines[0]?.id==='m1')
  expect(view().spending).toBeUndefined()
})

it('asks the machines once as soon as they are known, even with nothing at work, then leaves them alone',async()=>{
  let asked=0
  const {view}=await start({connector:connector(()=>{asked++;return far()})},state({settings,active:0}))
  await until(()=>view().machines.length===1);expect(asked).toBe(1)
  clock+=61_000;await pause();expect(asked).toBe(1)
})
it('a connector that does not work says so before any command',async()=>{
  const {view}=await start({connector:connector(()=>Promise.reject(Error('broken')))},state({settings,active:0}))
  await until(()=>view().connector.state==='failed');expect(view().connector.error).toBe('broken')
})
it('a connector that fails is shown as failed, and the commands run here',async()=>{
  const {view}=await start({connector:connector(()=>Promise.reject(Error('broken')))},state({settings}))
  const made=ask(100);await until(()=>went(made))
  expect(went(made)).toBe('mac');expect(view().connector).toMatchObject({state:'failed',error:'broken'})
})

it('never gives a machine more than it has between two answers, and sends the next one elsewhere',async()=>{
  const {view}=await start({connector:connector(()=>far()),readings:list({cores:()=>({busy:10})})},state({settings}))
  const all=[ask(100),ask(101),ask(102)]
  await until(()=>view().jobs.length===3);await pause()
  expect(all.map(made=>!!went(made))).toEqual([true,true,false])
  expect(view().machines[0].free).toBe(0)
  expect(view().jobs[2]).toMatchObject({state:'waiting',reason:'machines-full'})
  all[0].send('done 3')
  await until(()=>view().finished.length===1);expect(view().finished[0]).toMatchObject({end:'seen',exit:3})
})

it('a second Apex shows what the first says, and takes over when it stops',async()=>{
  const first=await start(),second=await start()
  const made=ask(100);await until(()=>went(made))
  clock+=2000
  await until(()=>second.view().jobs.length===1)
  expect(second.view().status).toBe('on')
  first.dispatcher.stop()
  await until(()=>existsSync(loadSocket(place.dir)) && second.view().status==='on')
  expect(second.view().jobs).toMatchObject([{state:'running',place:'mac'}])
})

it('listens again when someone removed its socket, without losing those who wait',async()=>{
  let busy=10
  const {view}=await start({readings:list({cores:()=>({busy})})})
  const waiting=ask(100);await until(()=>view().jobs.length===1)
  rmSync(loadSocket(place.dir));clock+=6000
  await until(()=>existsSync(loadSocket(place.dir)))
  const other=ask(101);await until(()=>view().jobs.length===2)
  busy=0;await until(()=>went(waiting) && went(other))
})

it('at the next start, stops what a dead engine left with its children, and nothing it is not sure of',async()=>{
  const stopped:number[]=[],more={readings:list({stop:pid=>void stopped.push(pid)}),cores:40}
  for(const pid of [50,60,70])born(pid)
  const first=await start(more,state({owners:[[50,'c1'],[60,'c2'],[70,'c3']]}))
  born(100,50);born(101,60);born(102,70);born(103);born(104,50)
  const all=[100,101,102,103,104].map(pid=>ask(pid));await until(()=>all.every(went))
  first.dispatcher.stop()
  // 50 died, 60 lives, 70 is now another program, nobody knows who asked for 103, and 104 is another program too.
  processes.delete(50);processes.set(70,{...processes.get(70)!,started:'later'});processes.set(104,{...processes.get(104)!,started:'later'})
  for(const pid of [100,104])processes.get(pid)!.ppid=1
  born(200,100);born(201,200);born(202,101)
  const second=await start(more,state())
  expect(stopped.sort()).toEqual([100,102,200,201])
  expect(second.view().jobs.map(job=>job.state)).toEqual(Array(4).fill('running'))
})

it('without the list of processes, nothing is stopped at the start',async()=>{
  const stopped:number[]=[],stop=(pid:number):void=>void stopped.push(pid)
  born(50);const first=await start({},state({owners:[[50,'c1']]}))
  born(100,50);const made=ask(100);await until(()=>went(made));first.dispatcher.stop()
  processes.delete(50)
  await start({readings:list({processes:async()=>null,stop})});expect(stopped).toEqual([])
})

it('a file of running commands that is damaged, or full of dead ones, starts an empty queue',async()=>{
  mkdirSync(place.dir,{recursive:true})
  writeFileSync(join(place.dir,'running.json'),'{"jobs":[{"id":"a","pid":999,"place":"mac","places":4,"startedAt":1,"askedAt":1},null,{"id":3}],"finished":"no"}')
  expect((await start()).view()).toMatchObject({jobs:[],finished:[]})
  open.pop()!.stop();writeFileSync(join(place.dir,'running.json'),'{"jo')
  expect((await start()).view().jobs).toEqual([])
})

it('garbage on the socket is refused, a request it cannot read runs at once',async()=>{
  const {view}=await start()
  const noise=connect(loadSocket(place.dir));let closed=false;noise.on('close',()=>{closed=true});noise.on('error',()=>undefined);noise.write('GET / HTTP/1.1\r\n\r\n')
  await until(()=>closed)
  const odd=connect(loadSocket(place.dir));let said='';odd.on('data',data=>said+=data);odd.write('apex 1\npid x\nend\n');sockets.push(odd)
  await until(()=>said);expect(said).toBe('direct\n');expect(view().jobs).toEqual([])
})

it('the command that ran alone is counted, an old note about another program is not',async()=>{
  // No queue ever answered it: it does not know its kind.
  const note=(pid:number):void=>writeFileSync(join(place.dir,'alone'),`apex 1\npid ${pid}\ntool forge\ncwd ${place.project}\nend\nkind \n`)
  const at=(ms:number):string=>{const [day,date,month,year,time]=new Date(Date.now()+ms).toUTCString().split(' ');return `${day.slice(0,3)} ${month} ${date} ${time} ${year}`}
  born(100);processes.get(100)!.started=at(-60_000);note(100)
  const first=await start()
  expect(first.view().jobs).toMatchObject([{state:'running',place:'mac',kind:'solidity',places:2}])
  first.dispatcher.stop();rmSync(join(place.dir,'running.json'),{force:true})
  processes.get(100)!.started=at(60_000);note(100)
  expect((await start()).view().jobs).toEqual([])
})

it('does not broadcast a new view when only the measurement timestamp changes',async()=>{
  let busy:number|null=null
  const {views}=await start({tick:50,readings:list({cores:()=>busy===null?null:{busy}})},state({active:0}))
  // Cold state: wait for initial memory/disk publication, then stay quiet across clock ticks.
  await until(()=>views.at(-1)?.mac.memory==='normal' && views.at(-1)?.mac.freeDiskBytes!==null)
  const coldViews=views.length
  for(let i=0;i<3;i++){clock+=6000;await pause(70)}
  expect(views).toHaveLength(coldViews)
  // First measurement broadcasts once.
  busy=1.5;clock+=6000
  await until(()=>views.at(-1)?.mac.busy===1.5)
  const afterFirst=views.length
  // Subsequent ticks with the same load only move measuredAt: no broadcast.
  for(let i=0;i<5;i++){clock+=6000;await pause(70)}
  expect(views).toHaveLength(afterFirst)
  // A real load change broadcasts again with the fresh timestamp.
  busy=2.5;clock+=6000
  await until(()=>views.at(-1)?.mac.busy===2.5)
  expect(views).toHaveLength(afterFirst+1)
  expect(views.at(-1)?.mac.measuredAt).toBe(clock)
})

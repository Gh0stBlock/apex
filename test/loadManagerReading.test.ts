import {expect,it} from 'vitest'
import {connectorInfo} from '../src/main/loadManager/connector'
import {CoreMeter,ancestor,busyBetween,processList,readFreeDisk,readMemory,readProcesses,shareUse,usedBetween,type Ticks} from '../src/main/loadManager/macReading'
import {loadRequest} from '../src/main/loadManager/wire'

const ticks=(...cores:[number,number][]):Ticks=>cores.map(([idle,total])=>({idle,total}))
const line=(pid:number,ppid:number,time:string,path:string,at='04:00:01'):string=>`${String(pid).padStart(5)} ${String(ppid).padStart(5)} Thu Dec 24 ${at} 2026     ${time} ${path}`

it('adds the busy part of each core, and counts the fast ones apart, last in the list',()=>{
  expect(busyBetween(ticks([0,0],[0,0],[0,0],[0,0]),ticks([100,100],[50,100],[0,100],[0,100]),2)).toEqual({busy:2.5,fast:{busy:2,cores:2}})
  expect(busyBetween(ticks([0,0]),ticks([50,100]))).toEqual({busy:0.5})
  expect(busyBetween(ticks([0,0]),ticks([1,1],[1,1]))).toBeNull()
  expect(busyBetween(ticks([5,10]),ticks([5,10]))).toBeNull()
})

it('says nothing before one second, after a sleep of the Mac, or when the reading fails',()=>{
  let idle=0,total=0,broken=false
  const meter=new CoreMeter(()=>{if(broken)throw Error('no');return ticks([idle,total])})
  expect(meter.sample(1000)).toBeNull()
  idle+=500;total+=1000
  expect(meter.sample(2000)).toEqual({busy:0.5})
  total+=60_000
  expect(meter.sample(62_000)).toBeNull()
  broken=true
  expect(meter.sample(63_000)).toBeNull()
})

it('reads the use over the last ten seconds, not since the start',()=>{
  let idle=0,total=0
  const meter=new CoreMeter(()=>ticks([idle,total]))
  for(let second=0;second<30;second++){meter.sample(second*1000);total+=1000;if(second>=15)idle+=1000}
  expect(meter.sample(30_000)).toEqual({busy:0})
})

it('a reading of the memory or the disk that fails is unknown, never zero',async()=>{
  expect(await readMemory(async()=>'2\n41\n')).toEqual({memory:'warning',freeMemory:41})
  expect(await readMemory(async()=>null)).toEqual({memory:'unknown',freeMemory:null})
  expect(await readMemory(async()=>'9\nx')).toEqual({memory:'unknown',freeMemory:null})
  expect(await readFreeDisk(async()=>'35400000000\n')).toBe(35.4e9)
  expect(await readFreeDisk(async()=>null)).toBeGreaterThan(0)
  expect(await readFreeDisk(async()=>null,'/nowhere/at/all')).toBeNull()
})

it('lists processes with their start, and finds an ancestor without looping',()=>{
  const list=processList([line(10,1,'1:02.50','/Apps/Engine'),line(11,10,'01:02:03','/bin/zsh -x'),line(12,11,'0:00.10','/usr/local/bin/node'),line(20,21,'0:00.00','a'),line(21,20,'0:00.00','b'),'garbage'].join('\n'))
  expect(list.size).toBe(5)
  expect(list.get(10)).toEqual({pid:10,ppid:1,started:'Thu Dec 24 04:00:01 2026',cpu:62.5,path:'/Apps/Engine'})
  expect(list.get(11)!.cpu).toBe(3723)
  expect(ancestor(12,list,new Map([[10,'x']]))).toBe(10)
  expect(ancestor(12,list,new Set([99]))).toBeUndefined()
  expect(ancestor(20,list,new Set([99]))).toBeUndefined()
})

it('gives each job the use of its whole tree, and names the rest, heaviest first',()=>{
  const before=processList([line(10,1,'0:10.00','/x/node'),line(11,10,'0:00.00','/x/worker'),line(30,1,'0:00.00','/Applications/Photos.app/Contents/MacOS/Photos'),line(40,1,'0:00.00','/usr/libexec/mds'),line(50,1,'0:00.00','/x/claude'),line(51,50,'0:00.00','/usr/bin/python3')].join('\n'))
  // 11 is another program with the same number: only its own seconds count.
  const after=processList([line(10,1,'0:15.00','/x/node'),line(11,10,'0:05.00','/x/worker','04:09:09'),line(30,1,'0:20.00','/Applications/Photos.app/Contents/MacOS/Photos'),line(40,1,'0:02.00','/usr/libexec/mds'),line(50,1,'0:00.00','/x/claude'),line(51,50,'0:10.00','/usr/bin/python3')].join('\n'))
  const {jobs,outside}=shareUse(after,usedBetween(before,after,5000),new Set([10]),new Map([[50,'c1']]))
  expect(jobs).toEqual(new Map([[10,2]]))
  expect(outside).toEqual([{name:'Photos',cores:4,system:false},{name:'python3',cores:2,system:false,conversationId:'c1'},{name:'mds',cores:0.4,system:true}])
})

it('a start read from the real list is the true one, in any time zone',async()=>{
  const started=(await readProcesses())!.get(process.pid)!.started
  expect(Math.abs(Date.parse(`${started} UTC`)-(Date.now()-process.uptime()*1000))).toBeLessThan(10_000)
})
it.skipIf(process.platform!=='darwin')('reads the real list of this Mac',async()=>{
  const list=await readProcesses()
  expect(list!.get(process.pid)).toMatchObject({ppid:process.ppid})
  expect(ancestor(process.pid,list!,new Set([process.ppid]))).toBe(process.ppid)
})

it('an answer of the connector that is not understood is an error, never "no machine"',()=>{
  expect(()=>connectorInfo('')).toThrow();expect(()=>connectorInfo('{"machines":3}')).toThrow()
  expect(connectorInfo('{"machines":[]}')).toEqual({name:'connector',left:null,machines:[]})
  const info=connectorInfo(JSON.stringify({name:'mine',unit:'units',left:12.5,machines:[{id:'a',state:'ready',places:8,free:99,perHour:0.2},{id:'a',state:'ready',places:8,free:8},{id:'../b',state:'ready'},{id:'c',state:'silent',places:8,free:8},{id:'d',state:'dancing'}]}))
  expect(info).toEqual({name:'mine',unit:'units',left:12.5,machines:[{id:'a',name:'a',state:'ready',places:8,free:8,perHour:0.2},{id:'c',name:'c',state:'silent',places:8,free:0}]})
})

it('reads a request with line breaks and percent signs, and refuses what is not one',()=>{
  const request=loadRequest(['apex 1','pid 42','tool node','cwd /a%0Ab','conversation c-1','thread ','job j1 1766540000000 1','names PATH A-B HOME','arg 50%25','arg ','arg x%0Ay','stay'])
  expect(request).toEqual({pid:42,tool:'node',cwd:'/a\nb',args:['50%','','x\ny'],names:['PATH','HOME'],conversation:'c-1',job:{id:'j1',askedAt:1766540000000,again:true},macOnly:true})
  for(const bad of [['apex 2','pid 42','tool node','cwd /a'],['apex 1','pid 1','tool node','cwd /a'],['apex 1','pid 42','tool node','cwd a'],['apex 1','pid 42','tool a/b','cwd /a'],[]])expect(loadRequest(bad)).toBeNull()
})

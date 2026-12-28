import {mkdtempSync,mkdirSync,realpathSync,rmSync,symlinkSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {LocalServers} from '../src/main/localServers'
import {localServerPorts,localServerPreviewUrl,localServerTabMatches} from '../src/shared/localServers'
import {serverListenerList,serverProcessList,serverProcessOwner,serverWorkingDirectories,type LocalServerSystem} from '../src/main/localServerSystem'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function setup() {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'apex-local-servers-')));dirs.push(dir)
  const nested=join(dir,'worktree');mkdirSync(nested)
  let time=100000
  const sources=new Map(['a','b','parent'].map(id=>[id,{cwd:dir,title:id,paths:[] as string[],texts:[] as string[]}]))
  let system:LocalServerSystem={processes:new Map([[100,{pid:100,ppid:1,started:'claude-birth',command:'claude'}],[101,{pid:101,ppid:100,started:'node-birth',command:'node'}]]),listeners:[{pid:101,port:3000,cwd:dir}]}
  let related:string[]=[]
  const readSystem=vi.fn(async()=>system),owners=new Map([[100,'a']])
  const deps={dir,source:(id:string)=>sources.get(id),processOwners:()=>owners,related:(id:string)=>id==='parent'?related:[],readSystem,now:()=>time}
  return {dir,nested,sources,deps,owners,readSystem,service:new LocalServers(deps),system:()=>system,setSystem:(next:LocalServerSystem)=>{system=next;time+=11000},setRelated:(ids:string[])=>{related=ids}}
}
it('keeps only local ports, without credentials, URL paths, remote hosts or query strings',()=>{
  expect(localServerPorts('http://localhost:3000/?token=private https://127.0.0.1:8443/ http://[::1]:5173/ http://0.0.0.0:8080/')).toEqual([3000,8443,5173,8080])
  expect(localServerPorts('https://localhost.evil:3000 http://localhost@evil.test:4000 http://user:secret@localhost:3001 http://localhost:0 ftp://localhost:3002')).toEqual([])
})
it('builds numeric loopback shortcuts and reuses only a matching local server tab',()=>{
  expect(localServerPreviewUrl(3000)).toBe('http://localhost:3000/')
  for(const port of [0,-1,65536,1.2,NaN])expect(()=>localServerPreviewUrl(port)).toThrow('invalide')
  expect(localServerTabMatches('http://localhost:3000/trade?preview=1',3000)).toBe(true)
  expect(localServerTabMatches('https://127.0.0.1:8443/preview',8443)).toBe(true)
  expect(localServerTabMatches('http://[::1]:3000/',3000)).toBe(true)
  for(const url of ['http://localhost.evil:3000/','http://secret@localhost:3000/','http://localhost:3001/','file:///tmp/localhost:3000','https://example.com:3000/'])expect(localServerTabMatches(url,3000)).toBe(false)
})
it('reads metadata-only process/listener formats, deduplicating IPv4/IPv6 and rejecting non-local binds',()=>{
  const processes=serverProcessList(' 100 1 Mon Oct 19 20:00:00 2026 /native/claude\n 101 100 Mon Oct 19 20:01:00 2026 /native/node\nmalformed')
  expect(processes.get(101)).toMatchObject({ppid:100,started:'Mon Oct 19 20:01:00 2026',command:'node'})
  expect(serverListenerList('p101\nn*:3000\nn[::1]:3000\nn127.0.0.1:5173\nn100.64.0.1:4000\nn*:99999')).toEqual([{pid:101,port:3000},{pid:101,port:5173}])
  expect(serverWorkingDirectories('p101\nn/a folder/worktree\np102\nn/another')).toEqual(new Map([[101,'/a folder/worktree'],[102,'/another']]))
  expect(serverProcessOwner(101,processes,new Map([[100,'a']]))).toBe('a')
  expect(serverProcessOwner(100,processes,new Map([[100,'a']]))).toBeUndefined()
})
it('attributes descendants to their actual conversation, not every conversation sharing a working folder',async()=>{
  const t=setup()
  expect((await t.service.get('a')).servers).toMatchObject([{state:'listening',port:3000,pid:101,conversations:[{id:'a',association:'process'}]}])
  expect((await t.service.get('b')).servers).toEqual([])
  expect(t.readSystem).toHaveBeenCalledTimes(1)
})
it('requires an explicit local reference and exact verified folder for relevance without process ownership',async()=>{
  const t=setup();t.owners.clear();t.sources.get('b')!.texts=['Preview http://localhost:3000/?token=not-stored']
  expect((await t.service.get('a')).servers).toEqual([])
  expect((await t.service.get('b')).servers).toMatchObject([{state:'listening',conversations:[{id:'b',association:'reference'}]}])
  expect(readFileSync(join(t.dir,'local-server-observations.v1.json'),'utf8')).not.toContain('not-stored')
  t.sources.get('a')!.texts=['http://localhost:3000'];t.sources.get('a')!.cwd=t.nested
  expect((await t.service.get('a')).servers).toEqual([])
})
it('does not fabricate an active or stopped server from an example URL alone',async()=>{
  const t=setup();t.owners.clear();t.sources.get('a')!.texts=['Example http://localhost:9999']
  expect((await t.service.get('a')).servers).toEqual([])
})
it('remembers a verified server after its port closes, including after reopening the app',async()=>{
  const t=setup();await t.service.get('a')
  t.setSystem({...t.system(),listeners:[]})
  expect((await t.service.get('a')).servers).toMatchObject([{state:'stopped',port:3000}])
  const reopened=new LocalServers(t.deps)
  expect((await reopened.get('a')).servers).toMatchObject([{state:'stopped',port:3000}])
})
it('keeps observation failures and incomplete identity/cwd reads unknown rather than calling a server stopped',async()=>{
  const t=setup();await t.service.get('a');t.setSystem(t.system())
  t.readSystem.mockRejectedValueOnce(Error('Permission denied'))
  expect(await t.service.get('a')).toMatchObject({unavailable:true,servers:[{state:'unknown'}]})
  t.setSystem({...t.system(),listeners:[{pid:101,port:3000,cwd:''}]})
  expect((await t.service.get('a')).servers[0].state).toBe('unknown')
})
it('does not adopt a reused PID/port in a different process lifetime or workspace',async()=>{
  const t=setup();await t.service.get('a')
  t.setSystem({processes:new Map([[101,{pid:101,ppid:1,started:'different-birth',command:'node'}]]),listeners:[{pid:101,port:3000,cwd:t.nested}]})
  expect((await t.service.get('a')).servers).toMatchObject([{state:'stopped',pid:101}])
})
it('aggregates folded children without double-counting a shared listener or inventing shared launch ownership',async()=>{
  const t=setup();t.sources.get('b')!.texts=['http://localhost:3000'];t.setRelated(['a','b'])
  expect((await t.service.get('parent')).servers).toMatchObject([{port:3000,conversations:[{id:'a',association:'process'},{id:'b',association:'reference'}]}])
  expect((await t.service.get('parent')).servers).toHaveLength(1)
})
it('coalesces concurrent row checks and refreshes native observations only after the TTL',async()=>{
  const t=setup();let finish!:(system:LocalServerSystem)=>void
  t.readSystem.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const first=t.service.get('a'),second=t.service.get('b')
  expect(t.readSystem).toHaveBeenCalledTimes(1);finish(t.system());await Promise.all([first,second])
  await t.service.get('a');expect(t.readSystem).toHaveBeenCalledTimes(1)
  t.setSystem(t.system());await t.service.get('a');expect(t.readSystem).toHaveBeenCalledTimes(2)
})
it('rechecks group membership/deletion after asynchronous reads and cannot resurrect forgotten observations',async()=>{
  const t=setup();t.setRelated(['a']);let finish!:(system:LocalServerSystem)=>void
  t.readSystem.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const checking=t.service.get('parent');t.setRelated([]);t.sources.delete('a');t.service.forget('a')
  finish(t.system());expect((await checking).servers).toEqual([])
  await expect(t.service.get('a')).rejects.toThrow('introuvable')
})
it('reads bounded native history references and associates a pre-existing preview after restart',async()=>{
  const t=setup();t.owners.clear();const path=join(t.dir,'history.jsonl')
  writeFileSync(path,JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Preview: http://localhost:3000/path?private=hidden'}]}})+'\n')
  t.sources.get('b')!.paths=[path]
  expect((await t.service.get('b')).servers).toMatchObject([{state:'listening',conversations:[{id:'b',association:'reference'}]}])
  expect(JSON.stringify(await new LocalServers(t.deps).get('b'))).not.toContain('private=hidden')
})
it('skips OS polling completely when idle with 0 known servers and 0 referenced ports',async()=>{
  const t=setup();t.owners.clear()
  const result=await t.service.get('a')
  expect(result).toMatchObject({servers:[],unavailable:false})
  expect(t.readSystem).not.toHaveBeenCalled()
})
it('writes observations atomically without following a planted .tmp symlink',async()=>{
  const t=setup(),canary=join(t.dir,'canary.txt')
  writeFileSync(canary,'untouched')
  symlinkSync(canary,join(t.dir,'local-server-observations.v1.json.tmp'))
  await t.service.get('a')
  expect(readFileSync(canary,'utf8')).toBe('untouched')
  expect((await new LocalServers(t.deps).get('a')).servers).toHaveLength(1)
})

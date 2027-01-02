import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,mkdirSync,existsSync,readdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {ManagedRuntimes,binaryWithPreparation,installedManagedRuntime,installedManagedRuntimes,managedRuntimePath,missingManagedCompanions,runningManagedVersions} from '../src/main/managedRuntimes'
import {RUNTIME_ARTIFACTS,type RuntimeArtifact} from '../src/shared/managedRuntimes'
const roots:string[]=[]
afterEach(()=>{for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function fixture(){const root=mkdtempSync(join(tmpdir(),'apex-managed-runtime-'));roots.push(root);const bytes=Buffer.from('fixture native runtime'),spec:RuntimeArtifact={version:'2.1.281',publishedAt:'2026-09-23T02:33:18Z',url:'https://downloads.claude.ai/fixture/claude',sha256:createHash('sha256').update(bytes).digest('hex'),bytes:bytes.length},fetcher=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(bytes)),verify=vi.fn(async()=>{}),service=new ManagedRuntimes(root,{artifact:()=>spec,fetch:fetcher,verify});return{root,bytes,spec,fetcher,verify,service}}
it('prepares an app-private verified engine atomically, coalesces clicks and reuses the ready executable',async()=>{
  const t=fixture(),one=t.service.install('claude'),two=t.service.install('claude');expect(one).toBe(two)
  const path=await one;expect(path).toBe(managedRuntimePath(t.root,'claude'));expect(readFileSync(path)).toEqual(t.bytes);expect(statSync(path).mode&0o777).toBe(0o700)
  expect(t.verify).toHaveBeenCalledWith(expect.any(String),'claude','2.1.281');expect(installedManagedRuntime(t.root,'claude')).toBe(path)
  expect(t.service.snapshot()[0].phase).toBe('ready');await t.service.install('claude');expect(t.fetcher).toHaveBeenCalledTimes(1)
})
it('does not publish a truncated, oversized or hash-mismatched download',async()=>{
  for(const bytes of [Buffer.from('bad'),Buffer.alloc(200)]) {
    const t=fixture();t.fetcher.mockResolvedValue(new Response(bytes));await expect(t.service.install('claude')).rejects.toThrow('moteur')
    expect(installedManagedRuntime(t.root,'claude')).toBeUndefined();expect(t.verify).not.toHaveBeenCalled()
  }
})
it('refuses fresh releases before any network call',async()=>{
  const t=fixture();t.spec.publishedAt=new Date().toISOString();await expect(t.service.install('claude')).rejects.toThrow('approuvée');expect(t.fetcher).not.toHaveBeenCalled()
})
it('rejects a redirect to an unrelated host before following it',async()=>{
  const t=fixture();t.fetcher.mockResolvedValue(new Response(null,{status:302,headers:{Location:'https://attacker.test/runtime'}}))
  await expect(t.service.install('claude')).rejects.toThrow('Adresse');expect(t.fetcher).toHaveBeenCalledTimes(1)
})
it('does not write through a symlink engine directory',async()=>{
  const t=fixture(),other=join(t.root,'elsewhere');mkdirSync(other);symlinkSync(other,join(t.root,'engines'))
  await expect(t.service.install('claude')).rejects.toThrow('invalide');expect(t.fetcher).not.toHaveBeenCalled();expect(existsSync(join(other,'claude'))).toBe(false)
})
it('cancels one download without publishing partial bytes, then permits a clean retry',async()=>{
  const t=fixture();t.fetcher.mockImplementationOnce(async(_url,options)=>new Promise((_resolve,reject)=>options?.signal?.addEventListener('abort',()=>reject(Error('aborted fixture download')))))
  const starting=t.service.install('claude'),failed=expect(starting).rejects.toThrow('annulée')
  t.service.cancel('claude');await failed
  expect(t.service.snapshot()[0].phase).toBe('cancelled');expect(installedManagedRuntime(t.root,'claude')).toBeUndefined();expect(readdirSync(dirname(managedRuntimePath(t.root,'claude')!))).toEqual([])
  expect(t.verify).not.toHaveBeenCalled();await t.service.install('claude');expect(t.service.snapshot()[0].phase).toBe('ready')
})
it('a canceled Claude preparation does not cancel a different engine job',async()=>{
  const t=fixture();t.fetcher.mockImplementationOnce(async(_url,options)=>new Promise((_resolve,reject)=>options?.signal?.addEventListener('abort',()=>reject(Error('aborted fixture download')))))
  const claude=t.service.install('claude'),failed=expect(claude).rejects.toThrow('annulée'),codex=t.service.install('codex')
  t.service.cancel('claude');await failed;await codex
  expect(t.service.snapshot().find(row=>row.engine==='codex')?.phase).toBe('ready');expect(installedManagedRuntime(t.root,'codex')).toBeDefined()
})
function slowStream(bytes:Buffer,chunks:number,delayMs:number,signal?:AbortSignal|null){
  let sent=0
  return new ReadableStream<Uint8Array>({start(controller){signal?.addEventListener('abort',()=>controller.error(Error('aborted fixture stream')))},
    async pull(controller){if(sent>=chunks){controller.close();return}await new Promise(resolve=>setTimeout(resolve,delayMs));const size=Math.ceil(bytes.length/chunks);controller.enqueue(new Uint8Array(bytes.subarray(sent*size,(sent+1)*size)));sent++}})
}
it('completes a slow but steady download that lasts longer than the idle limit',async()=>{
  const t=fixture(),service=new ManagedRuntimes(t.root,{artifact:()=>t.spec,fetch:async(_url,options)=>new Response(slowStream(t.bytes,8,25,options?.signal)),verify:t.verify,idleMs:60})
  const started=Date.now();await service.install('claude')
  expect(Date.now()-started).toBeGreaterThan(150);expect(installedManagedRuntime(t.root,'claude')).toBeDefined()
})
it('abandons only a stalled download, with a clear message, then permits a clean retry',async()=>{
  const t=fixture()
  const stalled=new ManagedRuntimes(t.root,{artifact:()=>t.spec,verify:t.verify,idleMs:50,fetch:async(_url,options)=>new Response(new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(t.bytes.subarray(0,4)));options?.signal?.addEventListener('abort',()=>controller.error(Error('aborted fixture stream')))}}))})
  await expect(stalled.install('claude')).rejects.toThrow('aucune donnée reçue')
  expect(stalled.snapshot()[0]).toMatchObject({phase:'error'});expect(installedManagedRuntime(t.root,'claude')).toBeUndefined()
  expect(readdirSync(dirname(managedRuntimePath(t.root,'claude')!))).toEqual([])
  await stalled.install('claude').catch(()=>undefined)
  await t.service.install('claude');expect(installedManagedRuntime(t.root,'claude')).toBeDefined()
})
it('prepares a missing engine once when looking it up, and reports unavailability without throwing',async()=>{
  let installed=false
  const prepare=vi.fn(async()=>{installed=true}),find=vi.fn(async()=>installed?'/fixture/engine':null)
  expect(await binaryWithPreparation(find,prepare)).toBe('/fixture/engine');expect(prepare).toHaveBeenCalledTimes(1)
  expect(await binaryWithPreparation(find,prepare)).toBe('/fixture/engine');expect(prepare).toHaveBeenCalledTimes(1)
  expect(await binaryWithPreparation(async()=>null,async()=>{throw Error('offline')})).toBeNull()
})
it('reports an offline failure without private diagnostics and allows a subsequent successful download',async()=>{
  const t=fixture();t.fetcher.mockRejectedValueOnce(Error('offline fixture private diagnostic'))
  await expect(t.service.install('claude')).rejects.toThrow('connexion');expect(JSON.stringify(t.service.snapshot())).not.toContain('private')
  await t.service.install('claude');expect(t.service.snapshot()[0].phase).toBe('ready')
})
it('prepares a later official release beside the pinned one, prefers the newest and prunes the rest',async()=>{
  const t=fixture(),pinned=await t.service.install('claude'),later={...t.spec,version:'2.1.311'}
  const path=await t.service.install('claude',later)
  expect(path).toBe(managedRuntimePath(t.root,'claude',process.arch,'2.1.311'));expect(pinned).not.toBe(path)
  expect(t.verify).toHaveBeenLastCalledWith(expect.any(String),'claude','2.1.311')
  expect(installedManagedRuntimes(t.root,'claude').map(row=>row.version)).toEqual(['2.1.311','2.1.281']);expect(installedManagedRuntime(t.root,'claude')).toBe(path)
  await expect(t.service.install('claude',{...t.spec,version:'../2.1.311'})).rejects.toThrow('invalide')
  t.service.prune('claude',['2.1.311']);expect(installedManagedRuntimes(t.root,'claude').map(row=>row.version)).toEqual(['2.1.311'])
})
it('returns the requested engine when another version is still being prepared',async()=>{
  const t=fixture(),pinned=t.service.install('claude'),later=t.service.install('claude',{...t.spec,version:'2.1.311'})
  expect(await pinned).toBe(managedRuntimePath(t.root,'claude'));expect(await later).toBe(managedRuntimePath(t.root,'claude',process.arch,'2.1.311'))
  expect(installedManagedRuntimes(t.root,'claude').map(row=>row.version)).toEqual(['2.1.311','2.1.281'])
})
it('finds the prepared versions running processes execute, and never prunes one being downloaded',async()=>{
  const t=fixture(),engines=join(t.root,'engines','claude')
  const ps=()=>[`${engines}/2.1.290/arm64/claude`,'/Users/fixture/.local/bin/claude',`${engines}/2.1.300/x64/claude --flag`,'/Applications/Apex.app/Contents/MacOS/Apex',''].join('\n')
  expect(await runningManagedVersions(t.root,'claude',ps)).toEqual(['2.1.290','2.1.300'])
  expect(await runningManagedVersions(t.root,'claude',async()=>ps())).toEqual(['2.1.290','2.1.300'])
  expect(await runningManagedVersions(t.root,'claude',()=>{throw Error('ps failed')})).toBeNull()
  expect(await runningManagedVersions(t.root,'claude',async()=>{throw Error('ps failed')})).toBeNull()
  // The real `ps` runs asynchronously (it used to block the main process before the first window).
  const pending=runningManagedVersions(t.root,'claude');expect(pending).toBeInstanceOf(Promise);expect(await pending).toEqual([])
  await t.service.install('claude')
  const partial=join(engines,'2.1.250',process.arch);mkdirSync(partial,{recursive:true});writeFileSync(join(partial,'.download-fixture'),'')
  mkdirSync(join(engines,'2.1.240',process.arch),{recursive:true})
  t.service.prune('claude',['2.1.281']);expect(readdirSync(engines).sort()).toEqual(['2.1.250','2.1.281'])
})
it('installs verified companion binaries beside Codex and repairs a missing companion without redownloading the main binary',async()=>{
  const root=mkdtempSync(join(tmpdir(),'apex-managed-companion-'));roots.push(root)
  const stage=join(root,'stage');mkdirSync(stage)
  const mainPayload=Buffer.from('fixture-codex-main'),compPayload=Buffer.from('fixture-code-mode-host')
  writeFileSync(join(stage,'codex-aarch64-apple-darwin'),mainPayload)
  writeFileSync(join(stage,'codex-code-mode-host-aarch64-apple-darwin'),compPayload)
  execFileSync('/usr/bin/tar',['-czf',join(stage,'main.tar.gz'),'-C',stage,'codex-aarch64-apple-darwin'])
  execFileSync('/usr/bin/tar',['-czf',join(stage,'comp.tar.gz'),'-C',stage,'codex-code-mode-host-aarch64-apple-darwin'])
  const mainTar=readFileSync(join(stage,'main.tar.gz')),compTar=readFileSync(join(stage,'comp.tar.gz'))
  const spec:RuntimeArtifact={
    version:'0.172.0',publishedAt:'2026-10-01T00:00:00Z',
    url:'https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-aarch64-apple-darwin.tar.gz',
    sha256:createHash('sha256').update(mainTar).digest('hex'),bytes:mainTar.length,member:'codex-aarch64-apple-darwin',
    companions:[{
      name:'codex-code-mode-host',
      url:'https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-code-mode-host-aarch64-apple-darwin.tar.gz',
      sha256:createHash('sha256').update(compTar).digest('hex'),bytes:compTar.length,member:'codex-code-mode-host-aarch64-apple-darwin'
    }]
  }
  const fetched:string[]=[]
  const fetcher=vi.fn<typeof fetch>(async input=>{
    const u=String(input);fetched.push(u)
    return new Response(u.includes('code-mode-host')?compTar:mainTar)
  })
  const verify=vi.fn(async()=>{})
  const service=new ManagedRuntimes(root,{fetch:fetcher,verify})
  const bin=await service.install('codex',spec)
  const compPath=join(dirname(bin),'codex-code-mode-host')
  expect(readFileSync(bin)).toEqual(mainPayload);expect(readFileSync(compPath)).toEqual(compPayload)
  expect(statSync(compPath).mode&0o777).toBe(0o700)
  expect(missingManagedCompanions(bin,spec)).toEqual([])
  expect(fetched).toHaveLength(2)
  // Remove only the companion: repairing fetches only the companion, not the main binary.
  rmSync(compPath);expect(missingManagedCompanions(bin,spec)).toHaveLength(1)
  fetched.length=0
  await service.install('codex',spec)
  expect(fetched).toEqual([spec.companions![0].url])
  expect(readFileSync(compPath)).toEqual(compPayload)
})
it('pins an official reviewed Grok binary for arm64 and x64 from an allowlisted host',()=>{
  for(const arch of ['arm64','x64'] as const) {
    const spec=RUNTIME_ARTIFACTS.grok[arch]
    expect(spec.version).toMatch(/^\d+\.\d+\.\d+$/)
    expect(new URL(spec.url).hostname).toBe('storage.googleapis.com')
    expect(spec.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(spec.bytes).toBeGreaterThan(100_000_000)
    expect(Date.now()-Date.parse(spec.publishedAt)).toBeGreaterThanOrEqual(14*86_400_000)
  }
  expect(managedRuntimePath('/fixture/data','grok','arm64')).toBe(`/fixture/data/engines/grok/${RUNTIME_ARTIFACTS.grok.arm64.version}/arm64/grok`)
})

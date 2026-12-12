import {expect,it,vi} from 'vitest'
import {CodexEngineUpdates,eligibleCodexRelease,ENGINE_MIN_AGE_MS} from '../src/main/engineUpdates'

const NOW=Date.parse('2026-11-17T18:00:00Z'),OLD=new Date(NOW-20*86400000).toISOString(),FRESH=new Date(NOW-86400000).toISOString()
const registry='https://registry.npmjs.org/@openai%2Fcodex'
const name='codex-aarch64-apple-darwin.tar.gz',url=`https://github.com/openai/codex/releases/download/rust-v0.166.0/${name}`
function releases(change:Record<string,unknown>={},assetChange:Record<string,unknown>={}) {
  return vi.fn<typeof fetch>(async input=>{
    if(String(input)===registry)return new Response(JSON.stringify({'dist-tags':{latest:'0.169.0'},versions:{'0.166.0':{},'0.169.0':{}},time:{'0.166.0':OLD,'0.169.0':FRESH}}),{headers:{date:new Date(NOW).toUTCString()}})
    return new Response(JSON.stringify({tag_name:'rust-v0.166.0',draft:false,prerelease:false,published_at:OLD,assets:[{name,browser_download_url:url,size:100,digest:`sha256:${'a'.repeat(64)}`,created_at:OLD,updated_at:OLD,...assetChange}],...change}))
  })
}
it('discovers official Codex updates without installing releases younger than fourteen days',async()=>{
  const fetcher=releases(),release=await eligibleCodexRelease({fetch:fetcher,now:NOW,arch:'arm64'})
  expect(release).toEqual({version:'0.166.0',publishedAt:OLD,url,bytes:100,sha256:'a'.repeat(64),member:'codex-aarch64-apple-darwin'})
  expect(NOW-Date.parse(release!.publishedAt)).toBeGreaterThanOrEqual(ENGINE_MIN_AGE_MS)
  expect(fetcher.mock.calls.map(call=>String(call[0]))).not.toContain('https://api.github.com/repos/openai/codex/releases/tags/rust-v0.169.0')
})
it('rejects replaced, unverified, redirected and unpublished Codex artifacts',async()=>{
  for(const changes of [{updated_at:FRESH},{created_at:FRESH},{digest:null},{digest:'sha256:invalid'},{browser_download_url:'https://example.test/codex'},{size:0}])expect(await eligibleCodexRelease({fetch:releases({},changes),now:NOW,arch:'arm64'})).toBeUndefined()
  for(const changes of [{published_at:FRESH},{draft:true},{prerelease:true},{tag_name:'rust-v0.999.0'}])expect(await eligibleCodexRelease({fetch:releases(changes),now:NOW,arch:'arm64'})).toBeUndefined()
})
it('coalesces background Codex checks and announces an installed engine only once',async()=>{
  const installed=vi.fn(),install=vi.fn(async()=>'/engines/codex/0.166.0/arm64/codex')
  const updater=new CodexEngineUpdates({fetch:releases(),now:()=>NOW,arch:'arm64',platform:'darwin',currentVersion:async()=>'0.163.0',install,installed})
  const first=updater.check();expect(updater.check()).toBe(first)
  expect(await first).toMatchObject({status:'installed',version:'0.166.0',previous:'0.163.0'})
  expect(install).toHaveBeenCalledTimes(1);expect(installed).toHaveBeenCalledTimes(1)
})
it('stops on GitHub rate limits rather than retrying older releases',async()=>{
  const normal=releases(),fetcher=vi.fn<typeof fetch>((input,init)=>String(input)===registry?normal(input,init):Promise.resolve(new Response('limited',{status:403})))
  await expect(eligibleCodexRelease({fetch:fetcher,now:NOW,arch:'arm64'})).rejects.toThrow('HTTP 403')
  expect(fetcher).toHaveBeenCalledTimes(2)
})
it('attaches verified codex-code-mode-host companion and repairs an installed version missing it',async()=>{
  const compName='codex-code-mode-host-aarch64-apple-darwin.tar.gz',compUrl=`https://github.com/openai/codex/releases/download/rust-v0.166.0/${compName}`
  const withCompanion=(compChange:Record<string,unknown>={})=>vi.fn<typeof fetch>(async input=>{
    if(String(input)===registry)return new Response(JSON.stringify({'dist-tags':{latest:'0.166.0'},versions:{'0.166.0':{}},time:{'0.166.0':OLD}}),{headers:{date:new Date(NOW).toUTCString()}})
    return new Response(JSON.stringify({tag_name:'rust-v0.166.0',draft:false,prerelease:false,published_at:OLD,assets:[
      {name,browser_download_url:url,size:100,digest:`sha256:${'a'.repeat(64)}`,created_at:OLD,updated_at:OLD},
      {name:compName,browser_download_url:compUrl,size:50,digest:`sha256:${'b'.repeat(64)}`,created_at:OLD,updated_at:OLD,...compChange}
    ]}))
  })
  const release=await eligibleCodexRelease({fetch:withCompanion(),now:NOW,arch:'arm64'})
  expect(release?.companions).toEqual([{name:'codex-code-mode-host',url:compUrl,sha256:'b'.repeat(64),bytes:50,member:'codex-code-mode-host-aarch64-apple-darwin'}])
  expect(await eligibleCodexRelease({fetch:withCompanion({updated_at:FRESH}),now:NOW,arch:'arm64'})).toBeUndefined()
  expect(await eligibleCodexRelease({fetch:withCompanion({digest:'sha256:bad'}),now:NOW,arch:'arm64'})).toBeUndefined()
  const installed=vi.fn(),install=vi.fn(async()=>'/engines/codex/0.166.0/arm64/codex')
  const updater=new CodexEngineUpdates({fetch:withCompanion(),now:()=>NOW,arch:'arm64',platform:'darwin',currentVersion:async()=>'0.166.0',needsRepair:()=>true,install,installed})
  expect(await updater.check()).toMatchObject({status:'installed',version:'0.166.0',previous:'0.166.0'})
  expect(install).toHaveBeenCalledTimes(1);expect(installed).toHaveBeenCalledTimes(1)
})

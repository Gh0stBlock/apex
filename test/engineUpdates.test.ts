import {expect,it,vi} from 'vitest'
import {ClaudeEngineUpdates,eligibleClaudeRelease} from '../src/main/engineUpdates'

const NOW=Date.parse('2026-11-10T00:45:00Z'),DAY=86400000
const iso=(ms:number)=>new Date(ms).toISOString()
const SHA='a'.repeat(64)
/** Release history as of 2026-11-10: 2.1.321 (Fable 5.2) shipped the same day, 2.1.311 is just past 14 days. */
const registry={
  'dist-tags':{latest:'2.1.321',stable:'2.1.311'},
  versions:{'2.1.321':{},'2.1.319':{},'2.1.312':{},'2.1.311':{},'2.1.310':{},'2.1.309':{deprecated:'broken'},'2.1.281':{}},
  time:{created:iso(NOW-400*DAY),modified:iso(NOW),'2.1.321':iso(NOW-6*3600000),'2.1.319':iso(NOW-4*DAY),'2.1.313':iso(NOW-20*DAY),'2.1.312':iso(NOW-13.3*DAY),'2.1.311':iso(NOW-14.2*DAY),'2.1.310':iso(NOW-17*DAY),'2.1.309':iso(NOW-18*DAY),'2.1.281':iso(NOW-48*DAY),'3.0.0-beta.1':iso(NOW-30*DAY)}
}
const manifest=(version:string,built:number,platform:Record<string,unknown>={binary:'claude',checksum:SHA,size:276185504})=>({version,buildDate:iso(built),platforms:{'darwin-arm64':platform,'linux-x64':{binary:'claude',checksum:SHA,size:1}}})
const R='https://downloads.claude.ai/claude-code-releases'
/** Bodies by URL, plus each object's upload date (`last-modified`) and the registry's clock (`date`). */
function releases(overrides:Record<string,unknown>={},uploaded:Record<string,number>={},served=NOW) {
  const files:Record<string,unknown>={
    'https://registry.npmjs.org/@anthropic-ai/claude-code':registry,
    [`${R}/2.1.311/manifest.json`]:manifest('2.1.311',NOW-14.21*DAY),
    [`${R}/2.1.310/manifest.json`]:manifest('2.1.310',NOW-17*DAY),
    [`${R}/2.1.311/darwin-arm64/claude`]:'binary',
    [`${R}/2.1.310/darwin-arm64/claude`]:'binary',
    ...overrides
  }
  const dates:Record<string,number>={[`${R}/2.1.311/manifest.json`]:NOW-14.21*DAY,[`${R}/2.1.311/darwin-arm64/claude`]:NOW-14.21*DAY,[`${R}/2.1.310/manifest.json`]:NOW-17*DAY,[`${R}/2.1.310/darwin-arm64/claude`]:NOW-17*DAY,...uploaded}
  return vi.fn<typeof fetch>(async (input,init)=>{
    const url=String(input),body=files[url]
    if(body===undefined)return new Response('missing',{status:404})
    const headers:Record<string,string>={'last-modified':new Date(dates[url] ?? NOW).toUTCString(),...(url.includes('registry')?{date:new Date(served).toUTCString()}:{})}
    if(init?.method==='HEAD')return new Response(null,{headers:{...headers,'content-length':'276185504'}})
    return new Response(JSON.stringify(body),{headers})
  })
}

it('picks the newest release at least fourteen days old, skipping unpublished, deprecated and prerelease versions',async()=>{
  const fetcher=releases()
  expect(await eligibleClaudeRelease({fetch:fetcher,now:NOW,arch:'arm64'})).toEqual({version:'2.1.311',publishedAt:iso(NOW-14.2*DAY),url:'https://downloads.claude.ai/claude-code-releases/2.1.311/darwin-arm64/claude',sha256:SHA,bytes:276185504})
  // 2.1.313 has a publication time but no version entry: it was unpublished.
  expect(fetcher.mock.calls.map(call=>String(call[0]))).not.toContain('https://downloads.claude.ai/claude-code-releases/2.1.313/manifest.json')
  for(const call of fetcher.mock.calls)expect(call[1]).toMatchObject({redirect:call[1]?.method==='HEAD'?'manual':'error'})
  expect(fetcher.mock.calls.find(call=>call[1]?.method==='HEAD')?.[0]).toBe(`${R}/2.1.311/darwin-arm64/claude`)
})

it('does not let a binary re-uploaded later, a clock running ahead or a withdrawn latest tag bypass the 14 days',async()=>{
  // Same version number, bytes replaced two days ago: no longer 14 days old.
  for(const url of [`${R}/2.1.311/darwin-arm64/claude`,`${R}/2.1.311/manifest.json`])
    expect((await eligibleClaudeRelease({fetch:releases({},{[url]:NOW-2*DAY}),now:NOW,arch:'arm64'}))?.version).toBe('2.1.310')
  // The Mac thinks it is 10 hours later than the registry: 2.1.311 is not old enough on the registry's clock.
  expect((await eligibleClaudeRelease({fetch:releases({},{},NOW-10*3600000),now:NOW,arch:'arm64'}))?.version).toBe('2.1.310')
  // `latest` moved back to 2.1.310: the newer release was withdrawn.
  expect((await eligibleClaudeRelease({fetch:releases({'https://registry.npmjs.org/@anthropic-ai/claude-code':{...registry,'dist-tags':{latest:'2.1.310'}}}),now:NOW,arch:'arm64'}))?.version).toBe('2.1.310')
})

it('falls back to an older release when the newest eligible one lacks a valid binary or was built too recently',async()=>{
  for(const broken of [manifest('2.1.311',NOW-14.21*DAY,{binary:'claude',checksum:'not-a-sha',size:5}),manifest('2.1.311',NOW-2*DAY),manifest('2.1.999',NOW-20*DAY),{version:'2.1.311',buildDate:iso(NOW-20*DAY),platforms:{}}])
    expect((await eligibleClaudeRelease({fetch:releases({'https://downloads.claude.ai/claude-code-releases/2.1.311/manifest.json':broken}),now:NOW,arch:'arm64'}))?.version).toBe('2.1.310')
  expect(await eligibleClaudeRelease({fetch:releases(),now:NOW,arch:'ia32'})).toBeUndefined()
})

function updater(current:string|null,overrides:Partial<ConstructorParameters<typeof ClaudeEngineUpdates>[0]>={}) {
  const install=vi.fn(async(artifact:{version:string})=>`/data/engines/claude/${artifact.version}/arm64/claude`),installed=vi.fn()
  const service=new ClaudeEngineUpdates({install,installed,currentVersion:async()=>current,fetch:releases(),now:()=>NOW,arch:'arm64',platform:'darwin',...overrides})
  return {service,install,installed}
}

it('installs a newer eligible engine once and announces it so models are reread',async()=>{
  const t=updater('2.1.281'),[one,two]=[t.service.check(),t.service.check()]
  expect(await one).toEqual({status:'installed',version:'2.1.311',previous:'2.1.281'});expect(await two).toEqual(await one)
  expect(t.install).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({version:'2.1.311',sha256:SHA}))
  expect(t.installed).toHaveBeenCalledExactlyOnceWith('2.1.311','2.1.281')
  expect(t.service.last).toMatchObject({status:'installed',checkedAt:NOW})
})

it('leaves setup alone while no engine is readable, and refuses an install that returned another version',async()=>{
  const none=updater(null);expect(await none.service.check()).toEqual({status:'none'});expect(none.install).not.toHaveBeenCalled()
  const wrong=updater('2.1.281',{install:vi.fn(async()=>'/data/engines/claude/2.1.281/arm64/claude')})
  expect(await wrong.service.check()).toMatchObject({status:'error',error:expect.stringContaining('version attendue')});expect(wrong.installed).not.toHaveBeenCalled()
})

it('stops instead of settling for an older engine when the newest one cannot be read right now',async()=>{
  const flaky=(failing:string,response:()=>Promise<Response>)=>{const real=releases();return vi.fn<typeof fetch>(async(input,init)=>String(input)===failing?response():real(input,init))}
  for(const failing of [`${R}/2.1.311/manifest.json`,`${R}/2.1.311/darwin-arm64/claude`]) {
    await expect(eligibleClaudeRelease({fetch:flaky(failing,async()=>{throw TypeError('fetch failed')}),now:NOW,arch:'arm64'})).rejects.toThrow('fetch failed')
    await expect(eligibleClaudeRelease({fetch:flaky(failing,async()=>new Response('busy',{status:503})),now:NOW,arch:'arm64'})).rejects.toThrow('HTTP 503')
    // Not published at all: a definitive answer, so the previous release is the right one.
    expect((await eligibleClaudeRelease({fetch:flaky(failing,async()=>new Response('missing',{status:404})),now:NOW,arch:'arm64'}))?.version).toBe('2.1.310')
  }
  // A bucket redirect is followed to an allowed host only.
  const moved=(location:string)=>{const real=releases();return vi.fn<typeof fetch>(async(input,init)=>String(input)===`${R}/2.1.311/darwin-arm64/claude` && init?.method==='HEAD'?new Response(null,{status:302,headers:{location}}):String(input).startsWith('https://storage.googleapis.com/')?new Response(null,{headers:{'last-modified':new Date(NOW-15*DAY).toUTCString(),'content-length':'276185504'}}):real(input,init))}
  expect((await eligibleClaudeRelease({fetch:moved('https://storage.googleapis.com/claude-code-dist/2.1.311/claude'),now:NOW,arch:'arm64'}))?.version).toBe('2.1.311')
  await expect(eligibleClaudeRelease({fetch:moved('https://attacker.test/claude'),now:NOW,arch:'arm64'})).rejects.toThrow('refusée')
})

it('leaves an engine that is already current or newer, and reports failures without installing',async()=>{
  for(const current of ['2.1.311','2.1.321']){const t=updater(current);expect(await t.service.check()).toEqual({status:'current',version:current});expect(t.install).not.toHaveBeenCalled()}
  const offline=updater('2.1.281',{fetch:vi.fn<typeof fetch>(async()=>{throw Error('offline')})})
  expect(await offline.service.check()).toEqual({status:'error',error:'offline'});expect(offline.install).not.toHaveBeenCalled()
  const failed=updater('2.1.281',{install:vi.fn(async()=>{throw Error('Le moteur téléchargé ne correspond pas à la version vérifiée.')})})
  expect(await failed.service.check()).toMatchObject({status:'error'});expect(failed.installed).not.toHaveBeenCalled()
  expect(await updater('2.1.281',{platform:'linux'}).service.check()).toEqual({status:'unsupported'})
})

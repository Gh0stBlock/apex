// Explicit opt-in. Prepares only an official engine older than fourteen days, then reads model metadata
// through its existing ChatGPT login. No auth file is read, no inference or UI is launched.
import {expect,it} from 'vitest'
import {eligibleCodexRelease} from '../src/main/engineUpdates'
import {ManagedRuntimes} from '../src/main/managedRuntimes'
import {codexBin,codexEnv,dataDir,refreshBinaryDiscovery} from '../src/main/env'
import {CodexServer} from '../src/main/codexRpc'

it.skipIf(process.env.APEX_CODEX_MODELS_LIVE!=='1')('prepares an eligible official Codex engine and reads its live model catalog',async()=>{
  const artifact=await eligibleCodexRelease();expect(artifact).toBeDefined()
  const bin=await new ManagedRuntimes(dataDir()).install('codex',artifact!)
  refreshBinaryDiscovery();expect(await codexBin()).toBe(bin)
  const server=new CodexServer(bin,await codexEnv(null))
  try {
    await server.start()
    expect((await server.call('account/read',{})).account?.type).toBe('chatgpt')
    const models=await server.call('model/list',{limit:100})
    const slugs=models.data.map((model:any)=>model.model)
    console.log(JSON.stringify({engine:artifact!.version,publishedAt:artifact!.publishedAt,models:slugs}))
    expect(slugs.length).toBeGreaterThan(0)
    for(const model of (process.env.APEX_EXPECT_CODEX_MODELS ?? '').split(',').filter(Boolean))expect(slugs).toContain(model)
  } finally {await server.stop()}
},180000)

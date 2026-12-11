// Opt in: reads the public npm registry and Anthropic's release bucket, downloads the eligible official
// engine into a temporary folder and starts it on an anonymous profile. No account, sign-in or model turn.
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {expect,it} from 'vitest'
import {ClaudeEngineUpdates,ENGINE_MIN_AGE_MS,eligibleClaudeRelease} from '../src/main/engineUpdates'
import {ManagedRuntimes,installedManagedRuntimes} from '../src/main/managedRuntimes'
import {ClaudeProcess} from '../src/main/claudeProcess'

it.skipIf(process.env.APEX_TEST_RUNTIME_DOWNLOADS!=='1')('installs the newest official Claude engine at least fourteen days old and lists its models',async()=>{
  const release=await eligibleClaudeRelease()
  expect(release).toBeDefined();expect(Date.now()-Date.parse(release!.publishedAt)).toBeGreaterThanOrEqual(ENGINE_MIN_AGE_MS)
  const root=mkdtempSync(join(tmpdir(),'apex-engine-update-')),runtimes=new ManagedRuntimes(root),announced:string[]=[]
  try {
    const updates=new ClaudeEngineUpdates({install:artifact=>runtimes.install('claude',artifact),currentVersion:async()=>'2.1.281',installed:version=>announced.push(version)})
    const result=await updates.check()
    console.log('engine update',JSON.stringify(result),release!.publishedAt)
    expect(result).toMatchObject({status:'installed',version:release!.version});expect(announced).toEqual([release!.version])
    const [engine]=installedManagedRuntimes(root,'claude');expect(engine.version).toBe(release!.version)
    const home=join(root,'home'),proc=new ClaudeProcess({bin:engine.path,cwd:root,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:home,CLAUDE_CONFIG_DIR:home,DISABLE_AUTOUPDATER:'1',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},sessionId:randomUUID(),resume:false,mode:'default',noPersist:true,settings:{disableAllHooks:true}} as any)
    try {
      proc.start()
      const init=await proc.request('initialize',{},60000)
      console.log('models',JSON.stringify((init.models as any[] ?? []).map(model=>[model.value,model.resolvedModel])))
      expect(Array.isArray(init.models)).toBe(true)
    } finally {await proc.stop(1500)}
  } finally {rmSync(root,{recursive:true,force:true})}
},20*60*1000)

import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {CloudTasks} from '../src/main/cloudTasks'

it.skipIf(!process.env.APEX_CLOUD_TRANSCRIPT)('discovers the existing cloud references without hydrating or starting native threads',async()=>{
  const account={id:'acme',provider:'claude',orgId:'fixture-acme',email:'fixture@example.com',configDir:null,loggedIn:true}
  const service=new CloudTasks({dir:mkdtempSync(join(tmpdir(),'apex-cloud-discovery-')),accounts:{get:()=>account} as any,source:()=>({accountId:'acme',paths:[process.env.APEX_CLOUD_TRANSCRIPT!],texts:[]})})
  const snapshot=await service.list('existing-cloud-conversation')
  console.log(`Read-only local discovery: ${snapshot.tasks.length} explicit cloud session references.`)
  expect(snapshot.tasks.length).toBeGreaterThanOrEqual(25)
  expect(snapshot.tasks.every(task=>task.state==='unknown')).toBe(true)
})

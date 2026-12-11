import {expect,it} from 'vitest'
import {Deliveries} from '../src/main/delivery'

// Read-only: Git optional locks/hooks/fsmonitor disabled; no fetch, checkout, workflow dispatch or model.
it.skipIf(!process.env.APEX_DELIVERY_REPOSITORY)('reads the actual team pipeline, deployments and published Autofix risk',async()=>{
  const service=new Deliveries({sources:()=>[{id:'fixture',title:'Local repository',cwd:process.env.APEX_DELIVERY_REPOSITORY!,at:Date.now()}]})
  const repos=await service.repositories(),repository=repos.repos.find(repo=>repo.id.toLowerCase()==='example-org/web-app')
  expect(repository).toBeDefined()
  const snapshot=await service.snapshot(repository!.id)
  expect(snapshot.remoteUnavailable).toBe(false);expect(snapshot.stale).toBe(false)
  expect(snapshot.environments.staging.active?.state).toBe('success')
  expect(snapshot.environments.production.active?.state).toBe('success')
  const autofix=snapshot.items.find(item=>item.number===278)
  expect(autofix?.autofix?.grade).toBe('B')
  expect(autofix?.autofix?.binding).toBe('unverified')
  for(const item of snapshot.items.filter(item=>item.stage==='production'))expect(item.proofs.production).toBe('confirmed')
  console.log(JSON.stringify({repository:repository!.id,viewer:snapshot.viewer,items:snapshot.items.length,local:snapshot.items.filter(item=>item.stage==='local').length,stagingSha:snapshot.environments.staging.active?.sha,productionSha:snapshot.environments.production.active?.sha,autofix278:autofix?.autofix?.grade,readOnly:true,warnings:snapshot.warnings}))
},120000)

import {expect,it} from 'vitest'
import {PullRequests} from '../src/main/pullRequests'

it.skipIf(process.env.APEX_LIVE_PULL_REQUESTS!=='1')('reads an existing PR using the official GitHub CLI without changing it',async()=>{
  const service=new PullRequests({source:()=>({paths:[],texts:['https://github.com/example-org/web-app/pull/243']})})
  const result=await service.get('fixture')
  expect(result.unavailable).toBe(0)
  expect(result.pullRequests[0]).toMatchObject({repository:'example-org/web-app',number:243,state:'merged',base:'dev'})
},20_000)

import {mkdtempSync,mkdirSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach,expect,it,vi} from 'vitest'
import {autofixNote,deliveryContains,deliveryCounts,deliveryPrItem,deliveryRepository,type DeliveryPullRequest,type DeliveryRemote} from '../src/shared/delivery'
import {Deliveries,deliveryRemote} from '../src/main/delivery'
import {DeliveryGitCatalog,deliveryDirty,deliveryWorktrees,repositoryFilters,type DeliveryGit} from '../src/main/deliveryGit'

const a='a'.repeat(40),b='b'.repeat(40),c='c'.repeat(40),d='d'.repeat(40)
const branch=(name:string,sha:string,commits:string[]=[])=>({name,sha,commits,complete:false})
const pr=(patch:Partial<DeliveryPullRequest>={}):DeliveryPullRequest=>({number:1,title:'A change',url:'https://github.com/team/app/pull/1',branch:'feature/work',head:a,base:'dev',merged:false,draft:false,author:'Alex',assignees:[],updatedAt:1,checks:'SUCCESS',checkHead:a,review:'',mergeState:'CLEAN',...patch})
const remote=(patch:Partial<DeliveryRemote>={}):DeliveryRemote=>({viewer:'alex',prs:[],branches:{dev:branch('dev',b,[a]),staging:branch('staging',c,[a]),production:branch('main',d,[a])},environments:{staging:{},production:{}},partial:false,...patch})
it('requires approval, current-head checks and clean merge status for the approved step',()=>{
  expect(deliveryPrItem(pr(),remote()).stage).toBe('pr')
  expect(deliveryPrItem(pr({review:'APPROVED'}),remote()).stage).toBe('validated')
  for(const patch of [{draft:true},{checkHead:b},{checks:'PENDING' as const},{mergeState:'BLOCKED'}])expect(deliveryPrItem(pr({review:'APPROVED',...patch}),remote()).stage).toBe('pr')
  expect(deliveryPrItem(pr({checks:'FAILURE'}),remote()).blocked).toBe(true)
})
it('never calls a merge into dev/main or a green PR check a production deployment',()=>{
  const row=deliveryPrItem(pr({merged:true,mergeSha:a}),remote())
  expect(row.stage).toBe('dev');expect(row.proofs.production).not.toBe('confirmed')
  const main=deliveryPrItem(pr({merged:true,base:'main',mergeSha:a}),remote())
  expect(main.proofs.production).not.toBe('confirmed')
})
it('promotes only when the successful deployment contains the feature commit',()=>{
  const data=remote()
  data.environments.staging={active:{sha:c,state:'success',at:1,environment:'staging'},history:branch('staging',c,[a])}
  expect(deliveryPrItem(pr({merged:true,mergeSha:a}),data).stage).toBe('staging')
  data.environments.production={active:{sha:d,state:'success',at:2,environment:'Production'},history:branch('main',d,[a])}
  expect(deliveryPrItem(pr({merged:true,mergeSha:a}),data).stage).toBe('production')
  data.environments.production.history={sha:d,commits:[],complete:true}
  expect(deliveryPrItem(pr({merged:true,mergeSha:a}),data).stage).toBe('staging')
})
it('keeps incomplete ancestry unknown and handles a failed pending promotion',()=>{
  expect(deliveryContains({sha:b,commits:[],complete:false},a)).toBe('unknown')
  expect(deliveryContains({sha:b,commits:[],complete:true},a)).toBe('pending')
  const data=remote();data.environments.staging={latest:{sha:c,state:'failure',at:1,environment:'staging'}}
  expect(deliveryPrItem(pr({merged:true,mergeSha:a}),data).proofs.staging).toBe('blocked')
})
it('filters own authorship, assigned PRs, Apex origins and local items without hiding the team by default',()=>{
  const authored=deliveryPrItem(pr(),remote()),assigned=deliveryPrItem(pr({number:2,author:'Teammate',assignees:['ALEX']}),remote()),team=deliveryPrItem(pr({number:3,author:'Teammate'}),remote()),origin=deliveryPrItem(pr({number:4,author:'Bot'}),remote(),'conversation')
  expect([authored.mine,assigned.mine,team.mine,origin.mine]).toEqual([true,true,false,true])
  expect(deliveryCounts([authored,assigned,team,origin]).pr).toBe(4)
  expect(deliveryCounts([authored,assigned,team,origin],true).pr).toBe(3)
})
it('reads published Autofix risk grades, distinguishing unbound, older and conflicting evidence',()=>{
  expect(autofixNote('## Autofix grade: B\n<!-- autofix-grade: B -->',['autofix:B'],a)).toEqual({grade:'B',binding:'unverified',source:'body'})
  expect(autofixNote(`<!-- autofix-grade: A --><!-- autofix-head: ${a} -->`,[],a)?.binding).toBe('matched')
  expect(autofixNote(`<!-- autofix-grade: C --><!-- autofix-head: ${b} -->`,[],a)?.binding).toBe('older')
  expect(autofixNote('<!-- autofix-grade: A -->',['autofix:B'],a)?.binding).toBe('conflict')
  expect(autofixNote('The title mentions autofix',[],a)).toBeUndefined()
})
it('parses metadata without leaking origin credentials or counting rename records twice',()=>{
  expect(deliveryRepository('https://user:private@github.com/team/app.git')).toBe('team/app')
  expect(deliveryRepository('git@github.com:team/app.git')).toBe('team/app')
  expect(deliveryRepository('https://github.com.evil/team/app')).toBeUndefined()
  expect(deliveryDirty(' M src/file.ts\0R  new.ts\0old.ts\0?? untracked.ts\0')).toEqual({changed:2,untracked:1})
  expect(deliveryWorktrees(`worktree /a path\nHEAD ${a}\nbranch refs/heads/feature/work\n\nworktree /detached\nHEAD ${b}\ndetached\n`)).toEqual([{path:'/a path',head:a,branch:'feature/work'},{path:'/detached',head:b,branch:'HEAD'}])
})

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function setup(enabled?:()=>boolean) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'apex-delivery-')));dirs.push(dir);mkdirSync(join(dir,'.git'))
  let time=100000
  const tip=(name:string,sha:string,commits:string[])=>({name,target:{oid:sha,history:{nodes:commits.map(oid=>({oid})),pageInfo:{hasNextPage:true}}}})
  const rawPr={number:1,title:'Feature',url:'https://github.com/team/app/pull/1',state:'MERGED',headRefName:'feature/work',headRefOid:a,baseRefName:'dev',isDraft:false,mergedAt:'2026-10-20T00:00:00Z',updatedAt:'2026-10-20T00:00:00Z',mergeCommit:{oid:a},author:{login:'alex'},assignees:{nodes:[]},labels:{nodes:[{name:'autofix:B'}]},body:'<!-- autofix-grade: B -->',commits:{nodes:[{commit:{oid:a,statusCheckRollup:{state:'SUCCESS'}}}]}}
  const data={data:{viewer:{login:'alex'},repository:{nameWithOwner:'team/app',dev:tip('dev',b,[a]),staging:tip('staging',c,[a]),production:tip('main',d,[]),open:{nodes:[],pageInfo:{hasNextPage:false}},merged:{nodes:[rawPr],pageInfo:{hasNextPage:false}},published:{nodes:[{headRefName:'feature/work',headRefOid:a}],pageInfo:{hasNextPage:false,endCursor:null as string|null}}}}}
  const github=vi.fn(async(args:string[]):Promise<unknown>=>{
    if(args[1]==='graphql')return data
    const path=args[1]
    if(path.includes('/deployments?'))return [{id:path.includes('staging')?11:12,sha:path.includes('staging')?c:d,environment:path.includes('staging')?'staging':'Production',created_at:'2026-10-20T01:00:00Z'}]
    if(path.includes('/11/statuses'))return [{state:'success',created_at:'2026-10-20T01:01:00Z',environment_url:'https://staging.example.com/?token=private'}]
    if(path.includes('/12/statuses'))return [{state:'success',created_at:'2026-10-20T01:01:00Z',environment_url:'https://app.example.com'}]
    throw Error('Unexpected metadata query')
  })
  const git=vi.fn<DeliveryGit>(async(_cwd,args)=>{
    if(args[0]==='remote')return 'https://github.com/team/app.git'
    if(args[0]==='rev-parse')return '.git'
    if(args[0]==='worktree')return `worktree ${dir}\nHEAD ${a}\nbranch refs/heads/feature/work\n\n`
    if(args[0]==='status')return ''
    if(args[0]==='show')return '100'
    if(args.includes('--left-right'))return '0\t0'
    if(args[0]==='rev-list')throw Error('Object missing in stale clone')
    throw Error('Unexpected Git command')
  })
  const sources=()=>[{id:'conversation',title:'Working on feature',cwd:dir,at:1000}]
  return {dir,data,rawPr,github,git,service:new Deliveries({enabled,sources,github,git,now:()=>time}),advance:()=>{time+=61000}}
}
it('does not discover, read GitHub or serve cached delivery data while the optional module is disabled',async()=>{
  let enabled=false;const t=setup(()=>enabled)
  expect(await t.service.repositories()).toEqual({repos:[],partial:false})
  await expect(t.service.snapshot('team/app')).rejects.toThrow('Active Delivery')
  expect(t.git).not.toHaveBeenCalled();expect(t.github).not.toHaveBeenCalled()
  enabled=true;await t.service.snapshot('team/app')
  enabled=false;const git=t.git.mock.calls.length,github=t.github.mock.calls.length
  await expect(t.service.snapshot('team/app')).rejects.toThrow('Active Delivery');expect(await t.service.repositories(true)).toEqual({repos:[],partial:false})
  expect(t.git).toHaveBeenCalledTimes(git);expect(t.github).toHaveBeenCalledTimes(github)
})
it('stops initiating follow-up reads when the module is disabled during a remote observation',async()=>{
  let enabled=true;const t=setup(()=>enabled)
  t.github.mockImplementationOnce(async()=>{enabled=false;return t.data})
  await expect(t.service.snapshot('team/app')).rejects.toThrow('Active Delivery')
  expect(t.github).toHaveBeenCalledTimes(1)
})
it('uses GitHub ancestry when the clone is stale and keeps deployment URL credentials out of snapshots',async()=>{
  const t=setup(),repos=await t.service.repositories()
  expect(repos.repos[0].id).toBe('team/app')
  const result=await t.service.snapshot('team/app')
  expect(result.items[0].stage).toBe('staging');expect(result.items[0].autofix?.grade).toBe('B')
  expect(result.environments.staging.active?.url).toBe('https://staging.example.com/')
  expect(JSON.stringify(result)).not.toContain('token=private')
  expect(t.git.mock.calls.some(([,args])=>args.some(arg=>['fetch','push','merge','checkout','commit'].includes(arg)))).toBe(false)
})
it('coalesces snapshot requests and labels cached GitHub data stale after a failed refresh',async()=>{
  const t=setup();await t.service.repositories()
  const first=t.service.snapshot('team/app'),second=t.service.snapshot('team/app')
  expect(first).toBe(second);await first
  const count=t.github.mock.calls.length;await t.service.snapshot('team/app');expect(t.github).toHaveBeenCalledTimes(count)
  t.advance();t.github.mockRejectedValue(Error('Offline'))
  const stale=await t.service.snapshot('team/app')
  expect(stale.stale).toBe(true);expect(stale.remoteCheckedAt).toBe(100000);expect(stale.warnings.join(' ')).toContain('dernier état connu')
})
it('retains dirty local changes even after the branch has a PR, without claiming an entirely new clean local task',async()=>{
  const t=setup();t.git.mockImplementation(async(_cwd,args)=>args[0]==='status'?' M changed.ts\0':args[0]==='remote'?'https://github.com/team/app.git':args[0]==='rev-parse'?'.git':args[0]==='worktree'?`worktree ${t.dir}\nHEAD ${a}\nbranch refs/heads/feature/work\n\n`:args[0]==='show'?'100':args.includes('--left-right')?'0\t0':Promise.reject(Error('Object missing')))
  const result=await t.service.snapshot('team/app')
  expect(result.items.some(item=>item.stage==='local' && item.local?.changed===1)).toBe(true)
  expect(result.items.some(item=>item.number===1)).toBe(true)
})
it('rejects unknown repository requests and mismatched GitHub identities',async()=>{
  const t=setup();await expect(t.service.snapshot('other/repo')).rejects.toThrow('introuvable')
  expect(t.github).not.toHaveBeenCalled()
  expect(()=>deliveryRemote(t.data,'other/repo')).toThrow('non confirmé')
})
it('does not assume an earlier deployment is active when a newer outcome is unverified',async()=>{
  const t=setup(),original=t.github.getMockImplementation()!
  t.data.data.repository.production.target.history.nodes=[{oid:a}]
  t.github.mockImplementation(async args=>{
    if(args[1].includes('/deployments?environment=Production'))return [{id:13,sha:b,environment:'Production',created_at:'2026-10-20T02:00:00Z'},{id:12,sha:d,environment:'Production',created_at:'2026-10-20T01:00:00Z'}]
    if(args[1].includes('/13/statuses'))throw Error('Status unavailable')
    return original(args)
  })
  const result=await t.service.snapshot('team/app')
  expect(result.environments.production.latest?.state).toBe('unknown')
  expect(result.environments.production.active).toBeUndefined()
  expect(result.items[0].stage).not.toBe('production')
})
it('does not call a clean branch local-only because its cached upstream ref is stale',async()=>{
  const t=setup(),original=t.git.getMockImplementation()!
  t.rawPr.headRefName='renamed-published-branch'
  t.git.mockImplementation(async(cwd,args)=>args.includes('--left-right')?'12\t0':original(cwd,args))
  const result=await t.service.snapshot('team/app')
  expect(result.items.some(item=>item.stage==='local')).toBe(false)
})
it.each(['','0\t0'])('includes clean pre-PR work with upstream state %j, including an already-pushed branch',async tracking=>{
  const t=setup(),original=t.git.getMockImplementation()!
  t.rawPr.headRefName='older-feature';t.rawPr.headRefOid=b;t.rawPr.mergeCommit.oid=b
  t.data.data.repository.dev.target.history.nodes=[{oid:b}];t.data.data.repository.staging.target.history.nodes=[{oid:b}]
  t.data.data.repository.published.nodes=[{headRefName:'older-feature',headRefOid:b}]
  t.git.mockImplementation(async(cwd,args)=>args.includes('--left-right')?tracking:original(cwd,args))
  expect((await t.service.snapshot('team/app')).items.some(item=>item.stage==='local')).toBe(true)
  const other=setup(),otherOriginal=other.git.getMockImplementation()!
  other.rawPr.headRefName='older-feature';other.rawPr.headRefOid=b;other.data.data.repository.dev.target.history.nodes=[{oid:b}];other.data.data.repository.staging.target.history.nodes=[{oid:b}]
  other.data.data.repository.published.nodes=[{headRefName:'feature/work',headRefOid:b}]
  other.git.mockImplementation(async(cwd,args)=>args.includes('--left-right')?tracking:otherOriginal(cwd,args))
  expect((await other.service.snapshot('team/app')).items.some(item=>item.stage==='local')).toBe(false)
})
it('loads bounded lightweight older PR references instead of treating their old worktrees as new work',async()=>{
  const t=setup(),original=t.github.getMockImplementation()!
  t.data.data.repository.published={nodes:[],pageInfo:{hasNextPage:true,endCursor:'next-page'}}
  t.github.mockImplementation(async args=>args.includes('cursor=next-page')?{data:{repository:{nameWithOwner:'team/app',published:{nodes:[{headRefName:'feature/work',headRefOid:a}],pageInfo:{hasNextPage:false,endCursor:null}}}}}:original(args))
  await t.service.snapshot('team/app')
  expect(t.github.mock.calls.some(([args])=>args.includes('cursor=next-page'))).toBe(true)
})
it('treats malformed deployment timestamps as unverified rather than choosing an older success',async()=>{
  const t=setup(),original=t.github.getMockImplementation()!
  t.github.mockImplementation(async args=>args[1].includes('/12/statuses')?[{state:'success',created_at:'invalid'},{state:'success',created_at:'2026-10-20T01:00:00Z'}]:original(args))
  const result=await t.service.snapshot('team/app')
  expect(result.environments.production.latest?.state).toBe('unknown')
  expect(result.environments.production.active).toBeUndefined()
})
it('never runs git status in a worktree with repository-defined filters or belonging to another repository (P2-13)',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'apex-delivery-filters-')));mkdirSync(join(dir,'.git'))
  const head='a'.repeat(40),calls:string[][]=[]
  for(const [config,common,expected] of [['local\tfilter.evil.clean sh -c id','.git',0],['global\tfilter.lfs.clean git-lfs clean -- %f','.git',1],['',`/elsewhere/.git`,0]] as const){
    calls.length=0
    const git:DeliveryGit=async(cwd,args)=>{
      calls.push(args)
      if(args[0]==='remote')return 'https://github.com/team/app.git'
      if(args[0]==='rev-parse')return cwd===dir && calls.filter(call=>call[0]==='rev-parse').length===1?'.git':common
      if(args[0]==='worktree')return `worktree ${dir}\nHEAD ${head}\nbranch refs/heads/main\n\n`
      if(args[0]==='config')return config
      if(args[0]==='status')return ''
      if(args[0]==='show')return '100'
      return ''
    }
    const catalog=new DeliveryGitCatalog(()=>[{id:'c',title:'t',cwd:dir,at:1}],git),{repos}=await catalog.repositories(true)
    const result=await catalog.locals(repos[0])
    expect(result.items).toHaveLength(expected)
    expect(calls.some(call=>call[0]==='status')).toBe(expected===1)
  }
  expect(repositoryFilters('worktree\tfilter.x.process run')).toBe(true);expect(repositoryFilters('system\tfilter.lfs.clean x')).toBe(false)
  rmSync(dir,{recursive:true,force:true})
})

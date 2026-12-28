import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {Antigravity} from '../src/main/antigravity'
import {Catalog} from '../src/main/catalog'
import {CodexSessions} from '../src/main/codexSessions'
import {Coordination} from '../src/main/coordination'
import {Engines} from '../src/main/engines'
import {Store,type SessionRecord} from '../src/main/store'
import {summaryInputs} from '../src/main/summaryList'
import type {Account,Prefs} from '../src/shared/types'

const cleanups:(()=>void)[]=[]
afterEach(()=>{while(cleanups.length)cleanups.pop()!()})

/** The real engines twice over the same data: one recomputes what may have changed, the other everything. */
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'apex-summaries-')),store=new Store(dir)
  const account=(id:string,provider:Account['provider']):Account=>({id,provider,kind:'profile',configDir:dir,label:id,letter:'X',color:'#000',loggedIn:true})
  store.state.accounts=[account('claude-a','claude'),account('claude-b','claude'),account('codex-a','codex'),account('google-a','antigravity')]
  store.state.prefs={...store.state.prefs,defaultAccountId:'claude-a'}
  for(let n=0;n<24;n++) {
    const provider=(['claude','codex','antigravity'] as const)[n%3]
    store.patchSession('c'+n,{createdInRelais:true,provider,accountId:{claude:'claude-a',codex:'codex-a',antigravity:'google-a'}[provider],title:'Conversation '+n,lastActivityAt:1000-n,createdAt:1,cwd:'/work',...(n<9?{}:{permissionMode:'default'})})
  }
  const runtime={claude:new Map<string,{status:'running';at:number}>(),origin:undefined as string|undefined},owned={version:0,owner:()=>runtime.origin}
  const previous=process.env.RELAIS_DATA_DIR;process.env.RELAIS_DATA_DIR=dir
  const catalog=new Catalog({store,accountForUuid:uuid=>store.state.accounts.find(a=>a.accountUuid===uuid)?.id,accountExists:id=>!!store.account(id),defaultAccountId:()=>store.state.prefs.defaultAccountId ?? null,
    statusOf:id=>runtime.claude.get(id)?.status ?? 'idle',isHeld:()=>false,activityMeta:id=>runtime.claude.has(id)?{lastSignalAt:runtime.claude.get(id)!.at}:{}})
  if(previous===undefined)delete process.env.RELAIS_DATA_DIR;else process.env.RELAIS_DATA_DIR=previous
  const codex=new CodexSessions({store,accounts:{} as never,changed:()=>{},emit:()=>{},notify:()=>{}})
  const antigravity:Antigravity=Object.create(Antigravity.prototype)
  Object.assign(antigravity,{deps:{store,journal:{has:()=>false}},sessions:new Map()})
  const engines=(inputs:boolean)=>{
    const coordination=new Coordination({store,origins:owned as never,summaries:()=>[],exists:()=>true,changed:()=>{}})
    return new Engines({store,accounts:{} as never,claude:{} as never,codex,antigravity,catalog,journal:{} as never,changed:()=>{},emit:()=>{},memoizeSummaries:true,coordination:list=>coordination.links(list),
      ...(inputs?{summaryInputs:()=>summaryInputs(store,[catalog,codex,owned]),liveSummaries:()=>[...runtime.claude.keys(),...codex.liveIds(),...antigravity.liveIds()]}:{})})
  }
  cleanups.push(()=>{store.flush();rmSync(dir,{recursive:true,force:true})})
  return {store,runtime,owned,kept:engines(true),full:engines(false)}
}

it('notices every record, account and preference a summary reads',()=>{
  const f=fixture()
  const same=(what:string)=>{
    f.kept.invalidateSummaries();f.full.invalidateSummaries()
    expect(f.kept.summaries(),what).toEqual(f.full.summaries())
  }
  same('at first')
  const records:SessionRecord[]=[{title:'Renamed'},{pinned:true},{pinnedInFolder:true},{archived:true},{unread:true},{model:'other'},{effort:'low'},{permissionMode:'plan'},{fastMode:true},{projectId:'p'},{cwd:'/else'},{categoryOverride:'operation'},
    {lastActivityAt:5000},{coordinatorId:'c1'},{coordinatorDismissed:['c1']},{coordinatorDetached:true},{coordinatedPullRequests:['https://github.com/fixture/app/pull/1'],coordinatedAt:4},{launchRelaunch:{} as never},{threadId:'t'},{antigravitySessionId:'g'},{googleRecoveryTracked:true},
    {claudeSessionId:'native'},{nativeSegments:[{provider:'codex',accountId:'codex-a',nativeId:'t'}]},{autoTitle:'Auto',title:undefined},{firstPrompt:'Prompt',autoTitle:undefined},{deleted:true}]
  for(const patch of records)for(const id of ['c3','c4','c5']){f.store.patchSession(id,patch);same(`${id} ${JSON.stringify(patch)}`)}
  f.store.patchSession('c6',{accountId:'claude-b'});same('a conversation moved to another account')
  f.runtime.origin='c7';f.owned.version++;same('a pull request got its creator')
  const accounts:Partial<Account>[]=[{loggedIn:false},{accountUuid:'u'},{defaultModel:'gpt-9'},{defaultEffort:'low'},{models:[{value:'gpt-7-astra',label:'A',efforts:['low']}] as never},{label:'Other'},{usage:{updatedAt:1} as never}]
  for(const patch of accounts)for(const {id} of f.store.state.accounts){f.store.patchAccount(id,patch);same(`${id} ${JSON.stringify(patch)}`)}
  const prefs:Partial<Prefs>[]=[{defaultMode:'plan'},{antigravityDefaultMode:'acceptEdits'},{defaultModel:'other'},{defaultEffort:'low'},{defaultAccountId:'claude-b'}]
  f.store.createFolder('Fictional folder');same('a folder is created')
  for(const patch of prefs){f.store.patchPrefs(patch);same(JSON.stringify(patch))}
  f.runtime.claude.set('c0',{status:'running',at:9});same('a turn starts');f.runtime.claude.delete('c0');same('its engine stops')
  f.store.state.accounts=f.store.state.accounts.filter(account=>account.id!=='codex-a');same('an account is removed')
})

it('does not read thousands of conversations again when a quota is refreshed or an agent works',()=>{
  const f=fixture()
  f.runtime.claude.set('c0',{status:'running',at:1});f.kept.summaries()
  const builds=f.kept.list.work.builds
  for(let step=0;step<50;step++) {
    f.store.patchAccount('claude-a',{usage:{updatedAt:step} as never,checkedAt:step})
    f.runtime.claude.set('c0',{status:'running',at:step});f.store.patchSession('c0',{lastActivityAt:2000+step})
    f.kept.invalidateSummaries()
    expect(f.kept.listed('c0')).toMatchObject({lastSignalAt:step,lastActivityAt:2000+step})
  }
  expect(f.kept.list.work.builds).toBe(builds)
})

it('does not patch an account or rebuild summaries when account models are structurally identical',()=>{
  const f=fixture()
  const models=[{value:'opus',label:'Opus',efforts:['high','xhigh']},{value:'sonnet',label:'Sonnet',efforts:['high']}] as never
  f.store.patchAccount('claude-a',{models,defaultModel:'opus'})
  f.kept.invalidateSummaries()
  f.kept.summaries()
  const builds=f.kept.list.work.builds,rev=f.store.revision,savedModels=f.store.account('claude-a')!.models
  // Identical fresh models array: no revision bump, no SummaryList rebuild, same models identity.
  f.store.patchAccount('claude-a',{models:structuredClone(models),defaultModel:'opus'})
  expect(f.store.revision).toBe(rev)
  expect(f.store.account('claude-a')!.models).toBe(savedModels)
  f.kept.invalidateSummaries();f.kept.summaries()
  expect(f.kept.list.work.builds).toBe(builds)
  // Identical fresh models array paired with a usage update: usage saves, models keeps identity, no SummaryList rebuild.
  f.store.patchAccount('claude-a',{models:structuredClone(models),usage:{status:'allowed',updatedAt:99} as never})
  expect(f.store.account('claude-a')!.models).toBe(savedModels)
  f.kept.invalidateSummaries();f.kept.summaries()
  expect(f.kept.list.work.builds).toBe(builds)
  // Actually different models: saves and rebuilds summaries.
  f.store.patchAccount('claude-a',{models:[{value:'opus',label:'Opus',efforts:['high']}] as never})
  f.kept.invalidateSummaries();f.kept.summaries()
  expect(f.kept.list.work.builds).toBe(builds+1)
})

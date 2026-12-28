import {appendFileSync,existsSync,mkdtempSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,expect,it,vi} from 'vitest'
import {COORDINATION_INSTRUCTIONS,PullRequestCreationTracker,canGroupConversation,coordinatedPullRequests,coordinationDescendants,coordinationLinks,coordinationTree,isPullRequestCreate,transcriptPullRequestCreations} from '../src/shared/coordination'
import {PullRequestOrigins} from '../src/main/pullRequestOrigins'
import {GroupPullRequestLinks} from '../src/main/groupPullRequestLinks'
import {Coordination} from '../src/main/coordination'
import {Store} from '../src/main/store'
import {BROWSER_TOOLS} from '../src/main/browserMcp'
import type {SessionSummary} from '../src/shared/types'

const pr=(n:number)=>`https://github.com/example-org/web-app/pull/${n}`
const createUse=(id:string,command=`cd /repo && gh pr create --base dev --title "Fix" --body-file /tmp/body.md`)=>({type:'assistant',timestamp:'2026-10-19T10:00:00Z',message:{content:[{type:'tool_use',id,name:'Bash',input:{command}}]}})
const createResult=(id:string,output:string,isError=false)=>({type:'user',timestamp:'2026-10-19T10:00:05Z',message:{content:[{type:'tool_result',tool_use_id:id,is_error:isError,content:output}]}})
const line=(value:unknown)=>JSON.stringify(value)+'\n'
const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:'cli',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})

describe('Organizer declarations and PR creation evidence',()=>{
  it('accepts canonical PR identities only, deduplicated and bounded per call',()=>{
    expect(coordinatedPullRequests([pr(1)+'/files',pr(1),' '+pr(2),'#3','https://github.com/o/r/issues/4',42])).toEqual({urls:[pr(1),pr(2)],invalid:3})
    expect(()=>coordinatedPullRequests('not a list')).toThrow()
    expect(()=>coordinatedPullRequests(Array.from({length:21},(_,i)=>pr(i+1)))).toThrow('20')
  })
  it('recognizes an executed gh pr create, not quoted text or other PR commands',()=>{
    expect(isPullRequestCreate('git push -u origin fix && gh pr create --fill')).toBe(true)
    expect(isPullRequestCreate('gh pr create')).toBe(true)
    for(const command of ['gh pr view 12','echo "gh pr create later"','gh pr merge 12 --squash','gh pr created',undefined]) expect(isPullRequestCreate(command)).toBe(false)
  })
  it('follows live Claude and Codex tool items, ignoring failures and earlier output URLs',()=>{
    const tracker=new PullRequestCreationTracker()
    expect(tracker.observe([{id:'claude',kind:'tool',name:'Bash',input:{command:'gh pr create --fill'},done:false}])).toEqual([])
    expect(tracker.observe([{id:'claude',result:`Pushed, see ${pr(1)} for context\n${pr(2)}`,done:true}])).toEqual([pr(2)])
    expect(tracker.observe([{id:'codex',kind:'tool',name:'Bash',input:{command:'gh pr create --fill'},result:pr(3),done:true,isError:false}])).toEqual([pr(3)])
    expect(tracker.observe([{id:'failed',kind:'tool',name:'Bash',input:{command:'gh pr create'},done:false},{id:'failed',result:`a pull request already exists: ${pr(4)}`,isError:true,done:true}])).toEqual([])
    expect(tracker.observe([{id:'view',kind:'tool',name:'Bash',input:{command:'gh pr view 5'},result:pr(5),done:true}])).toEqual([])
  })
  it('reads native transcript blocks, including subagent work, with the result time',()=>{
    const pending=new Set<string>()
    expect(transcriptPullRequestCreations({...createUse('a'),isSidechain:true},pending)).toEqual([])
    expect(transcriptPullRequestCreations(createResult('a',[{type:'text',text:pr(7)}] as any),pending)).toEqual([{url:pr(7),at:Date.parse('2026-10-19T10:00:05Z')}])
    transcriptPullRequestCreations(createUse('b'),pending)
    expect(transcriptPullRequestCreations(createResult('b',pr(8),true),pending)).toEqual([])
    expect(pending.size).toBe(0)
  })
  it('tells agents when and how to declare, without exposing other conversations',()=>{
    expect(COORDINATION_INSTRUCTIONS).toContain('set_coordinated_pull_requests')
    expect(COORDINATION_INSTRUCTIONS).toContain('Do not include pull requests created in this conversation')
    expect(COORDINATION_INSTRUCTIONS).not.toContain('\u2014')
    expect(COORDINATION_INSTRUCTIONS).toContain('relaunch these agents each time I open Apex')
    expect(COORDINATION_INSTRUCTIONS).toContain('list_launch_relaunch_conversations')
    expect(COORDINATION_INSTRUCTIONS).toContain('manage_routine')
    expect(BROWSER_TOOLS.find(tool=>tool.name==='set_coordinated_pull_requests')?.inputSchema).toMatchObject({required:['conversation_id','pull_requests'],properties:{pull_requests:{maxItems:20}}})
  })
})

describe('Organizer links',()=>{
  const creators:Record<string,string>={[pr(1)]:'worker-a',[pr(2)]:'worker-b',[pr(3)]:'organizer',[pr(4)]:'worker-c'}
  const creator=(url:string)=>creators[url]
  it('groups the creators of declared PRs, excluding its own PRs and unknown origins',()=>{
    const links=coordinationLinks([{id:'organizer',pullRequests:[pr(1),pr(2),pr(3),pr(9)],declaredAt:10},{id:'worker-a'},{id:'worker-b'}],creator)
    expect([...links]).toEqual([['worker-a','organizer'],['worker-b','organizer']])
  })
  it('keeps the first organizer, manual placements and explicit dismissals stable',()=>{
    const records=[{id:'review',pullRequests:[pr(1),pr(2),pr(4)],declaredAt:20},{id:'organizer',pullRequests:[pr(1),pr(2)],declaredAt:10},{id:'worker-a'},{id:'worker-b',dismissed:['organizer']},{id:'worker-c',coordinatorId:'organizer'}]
    expect(Object.fromEntries(coordinationLinks(records,creator))).toEqual({'worker-a':'organizer','worker-b':'review','worker-c':'organizer'})
  })
  it('keeps an explicitly detached conversation out of every automatic PR group until an explicit add',()=>{
    const records=[{id:'organizer',pullRequests:[pr(1)],declaredAt:1},{id:'review',pullRequests:[pr(1)],declaredAt:2},{id:'worker-a',detached:true}]
    expect(coordinationLinks(records,creator).has('worker-a')).toBe(false)
    expect(coordinationLinks([...records.slice(0,2),{id:'worker-a',coordinatorId:'review',detached:false}],creator).get('worker-a')).toBe('review')
  })
  it('refuses cycles and links to conversations that are no longer listed',()=>{
    const records=[{id:'worker-a',pullRequests:[pr(2)],declaredAt:1},{id:'worker-b',pullRequests:[pr(1)],declaredAt:2},{id:'ghost-child',coordinatorId:'missing'}]
    expect(Object.fromEntries(coordinationLinks(records,creator))).toEqual({'worker-b':'worker-a'})
  })
})

describe('Organizer navigation tree',()=>{
  it('previews manual grouping across categories/providers but rejects self, ancestor and stale drags',()=>{
    const parent=summary('parent'),child=summary('child',{provider:'codex',categoryOverride:'productivite',pinned:true}),leaf=summary('leaf')
    const parents=new Map([['child','parent'],['leaf','child']])
    expect(canGroupConversation(child,parent,parents)).toBe(true)
    expect(canGroupConversation(leaf,parent,parents)).toBe(true)
    expect(canGroupConversation(parent,leaf,parents)).toBe(false)
    expect(canGroupConversation(child,child,parents)).toBe(false)
    expect(canGroupConversation(undefined,parent,parents)).toBe(false)
    expect(canGroupConversation(summary('archived',{archived:true}),parent,parents)).toBe(false)
    expect(canGroupConversation(summary('another'),parent,new Map([['parent','child'],['child','parent']]))).toBe(false)
  })
  it('nests by creation order, across levels, while pins and archive mismatches stay top-level',()=>{
    const sessions=[summary('organizer'),summary('second',{coordinatorId:'organizer',createdAt:20}),summary('first',{coordinatorId:'organizer',createdAt:10}),summary('nested',{coordinatorId:'first',createdAt:30}),summary('pinned',{coordinatorId:'organizer',pinned:true}),summary('archived',{coordinatorId:'organizer',archived:true})]
    const tree=coordinationTree(sessions)
    expect(tree.children.get('organizer')!.map(item=>item.id)).toEqual(['first','second'])
    expect([...tree.nested].sort()).toEqual(['first','nested','second'])
    expect(tree.root('nested')).toBe('organizer')
    expect(coordinationDescendants(tree.children,'organizer').map(item=>item.id)).toEqual(['first','nested','second'])
  })
  it('shows inconsistent cycles at top level instead of hiding conversations',()=>{
    const tree=coordinationTree([summary('a',{coordinatorId:'b'}),summary('b',{coordinatorId:'a'}),summary('c',{coordinatorId:'c'})])
    expect(tree.nested.size).toBe(0)
  })
})

describe('Local PR origin index',()=>{
  it('reads transcripts incrementally, keeps pending creations and persists without rereading',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-origins-')),path=join(dir,'worker.jsonl')
    writeFileSync(path,line({type:'user',message:{content:'Open the PR'}})+line(createUse('tool-1')))
    const changed=vi.fn(),transcripts=vi.fn(()=>[{id:'worker',path}])
    const origins=new PullRequestOrigins({dir,transcripts,changed})
    expect(await origins.refresh()).toBe(false)
    appendFileSync(path,line(createResult('tool-1',`https://github.com/example-org/web-app/pull/256`)))
    expect(await origins.refresh()).toBe(true)
    expect(origins.owner(pr(256))).toBe('worker')
    expect(changed).toHaveBeenCalledTimes(1)
    origins.flush()
    const reloaded=new PullRequestOrigins({dir,transcripts})
    expect(reloaded.owner(pr(256)+'/files')).toBe('worker')
    expect(await reloaded.refresh()).toBe(false)
  })
  it('keeps the earliest creator and rereads a replaced transcript',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-origins-')),early=join(dir,'early.jsonl'),late=join(dir,'late.jsonl')
    writeFileSync(late,line({...createUse('late'),timestamp:'2026-10-19T12:00:00Z'})+line({...createResult('late',pr(10)),timestamp:'2026-10-19T12:00:01Z'}))
    writeFileSync(early,line(createUse('early'))+line(createResult('early',pr(10))))
    const origins=new PullRequestOrigins({dir,transcripts:()=>[{id:'late',path:late},{id:'early',path:early}]})
    await origins.refresh()
    expect(origins.owner(pr(10))).toBe('early')
    writeFileSync(late,line(createUse('new'))+line({...createResult('new',pr(11)),timestamp:'2026-10-18T09:00:00Z'}))
    await origins.refresh()
    expect(origins.owner(pr(11))).toBe('late')
  })
  it('records live creations for engines whose native files are not scanned',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-origins-')),changed=vi.fn()
    const origins=new PullRequestOrigins({dir,transcripts:()=>[],changed,now:()=>5})
    origins.observe('cx:codex:thread',[{id:'cmd',kind:'tool',name:'Bash',input:{command:'gh pr create --fill'},result:pr(12),done:true}])
    expect(origins.owner(pr(12))).toBe('cx:codex:thread');expect(changed).toHaveBeenCalledTimes(1)
  })
  it('writes pull-request-origins and group-pull-requests atomically without following planted .tmp symlinks',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-pr-atomic-')),canaryA=join(dir,'canary-a.txt'),canaryB=join(dir,'canary-b.txt')
    writeFileSync(canaryA,'untouched');writeFileSync(canaryB,'untouched')
    symlinkSync(canaryA,join(dir,'pull-request-origins.json.tmp'))
    symlinkSync(canaryB,join(dir,'group-pull-requests.json.tmp'))
    // Cold state: nothing saved yet.
    const links=new GroupPullRequestLinks(dir)
    expect(links.get('org')).toEqual([])
    links.remember('org',pr(99))
    const origins=new PullRequestOrigins({dir,transcripts:()=>[],now:()=>5})
    origins.observe('worker',[{id:'cmd',kind:'tool',name:'Bash',input:{command:'gh pr create --fill'},result:pr(99),done:true}])
    ;(origins as {flush?:()=>void}).flush?.()
    expect(readFileSync(canaryA,'utf8')).toBe('untouched')
    expect(readFileSync(canaryB,'utf8')).toBe('untouched')
    expect(new GroupPullRequestLinks(dir).get('org')).toEqual([pr(99).toLowerCase()])
    expect(new PullRequestOrigins({dir,transcripts:()=>[]}).owner(pr(99))).toBe('worker')
  })
  it('saves pull-request-origins.json at most once per 5 minutes and on quit',async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
    try {
      const dir=mkdtempSync(join(tmpdir(),'apex-origins-debounce-')),path=join(dir,'worker.jsonl'),file=join(dir,'pull-request-origins.json')
      writeFileSync(path,line({type:'user',message:{content:'Start'}}))
      const origins=new PullRequestOrigins({dir,transcripts:()=>[{id:'worker',path}],now:()=>10})
      // Cold state: nothing on disk yet.
      expect(existsSync(file)).toBe(false)
      await origins.refresh()
      // Transcript grew: dirty, but NOT written immediately.
      expect(existsSync(file)).toBe(false)
      vi.advanceTimersByTime(5*60_000-1)
      appendFileSync(path,line(createUse('t1'))+line(createResult('t1',pr(300))))
      await origins.refresh()
      expect(existsSync(file)).toBe(false)
      vi.advanceTimersByTime(1)
      await (origins as {saveAsync?:()=>Promise<void>}).saveAsync?.()
      expect(existsSync(file)).toBe(true)
      expect(new PullRequestOrigins({dir,transcripts:()=>[]}).owner(pr(300))).toBe('worker')
      // Change after save waits for quit flush.
      origins.observe('worker',[{id:'c2',kind:'tool',name:'Bash',input:{command:'gh pr create'},result:pr(301),done:true}])
      expect(new PullRequestOrigins({dir,transcripts:()=>[]}).owner(pr(301))).toBeUndefined()
      ;(origins as {flush:()=>void}).flush()
      expect(new PullRequestOrigins({dir,transcripts:()=>[]}).owner(pr(301))).toBe('worker')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Organizer state and service',()=>{
  it('persists explicit top-level placement across PR declarations and restart, then allows re-adding',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-detach-group-'))),base=['parent','review','child'].map(id=>summary(id))
    let service!:Coordination
    const summaries=()=>{const links=service.links(base);return base.map(item=>({...item,coordinatorId:links.get(item.id)}))}
    service=new Coordination({store,origins:{owner:()=> 'child',refresh:async()=>false},summaries,exists:id=>base.some(item=>item.id===id),changed:vi.fn()})
    await service.declare('parent',[pr(1)]);await service.declare('review',[pr(1)])
    expect(summaries().find(item=>item.id==='child')?.coordinatorId).toBe('parent')
    service.place('child',null);store.flush()
    expect(new Store(store.dir).session('child')).toMatchObject({coordinatorDetached:true,coordinatorDismissed:['parent']})
    await service.declare('review',[pr(1)])
    expect(summaries().find(item=>item.id==='child')?.coordinatorId).toBeUndefined()
    service.place('child','review')
    expect(store.session('child').coordinatorDetached).toBeUndefined()
    expect(summaries().find(item=>item.id==='child')?.coordinatorId).toBe('review');store.flush()
  })
  it('groups an arbitrary pinned conversation durably without PRs, indexing or changing native metadata',()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-manual-group-')))
    store.patchSession('child',{pinned:true,provider:'codex',accountId:'codex',threadId:'native-thread',categoryOverride:'productivite',firstPrompt:'Research task'})
    const base=[summary('parent',{categoryOverride:'operation'}),summary('child',{pinned:true,provider:'codex',categoryOverride:'productivite'})]
    const refresh=vi.fn(),owner=vi.fn()
    let service!:Coordination
    const summaries=()=>{
      const list=base.map(item=>({...item,pinned:store.session(item.id).pinned ?? item.pinned}))
      const links=service.links(list)
      return list.map(item=>({...item,coordinatorId:links.get(item.id)}))
    }
    service=new Coordination({store,origins:{owner,refresh},summaries,exists:id=>base.some(item=>item.id===id),changed:vi.fn()})
    service.place('child','parent')
    expect(coordinationTree(summaries()).children.get('parent')?.map(item=>item.id)).toEqual(['child'])
    expect(refresh).not.toHaveBeenCalled();expect(owner).not.toHaveBeenCalled()
    store.flush()
    const saved=new Store(store.dir)
    expect(saved.session('child')).toMatchObject({coordinatorId:'parent',pinned:false,provider:'codex',accountId:'codex',threadId:'native-thread',categoryOverride:'productivite',firstPrompt:'Research task'})
  })
  it('refuses a manual grouping across archive views without changing either conversation',()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-manual-group-')))
    const summaries=[summary('parent'),summary('archived',{archived:true})]
    const service=new Coordination({store,origins:{owner:()=>undefined,refresh:async()=>false},summaries:()=>summaries,exists:id=>summaries.some(item=>item.id===id),changed:vi.fn()})
    expect(()=>service.place('archived','parent')).toThrow('même vue')
    expect(store.state.sessions).toEqual({})
    store.flush()
  })
  it('stores declarations additively, keeps placement time and sanitizes saved state',()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-coordination-')))
    store.patchSession('organizer',{createdInRelais:true})
    store.declareCoordination('organizer',[pr(1)])
    const at=store.session('organizer').coordinatedAt
    store.declareCoordination('organizer',[pr(1),pr(2)])
    expect(store.session('organizer')).toMatchObject({coordinatedPullRequests:[pr(1),pr(2)],coordinatedAt:at})
    store.patchSession('broken',{coordinatedPullRequests:['#4',pr(5)] as string[],coordinatorId:'' ,coordinatorDismissed:[3 as unknown as string,'organizer']})
    expect(store.patchPrefs({expandedOrganizers:['organizer','organizer',7 as unknown as string]}).expandedOrganizers).toEqual(['organizer'])
    store.flush()
    const reloaded=new Store(store.dir)
    expect(reloaded.session('broken')).toMatchObject({coordinatedPullRequests:[pr(5)],coordinatorDismissed:['organizer']})
    expect(reloaded.session('broken').coordinatorId).toBeUndefined()
  })
  it('resolves native segments, returns counts only and lets manual corrections stick',async()=>{
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-coordination-')))
    store.patchSession('worker-b',{claudeSessionId:'native-b'})
    const owners:Record<string,string>={[pr(1)]:'worker-a',[pr(2)]:'native-b',[pr(3)]:'organizer'}
    const base=['organizer','worker-a','worker-b','other'].map(id=>summary(id))
    let coordination!:Coordination
    const summaries=()=>{const links=coordination.links(base);return base.map(item=>links.has(item.id)?{...item,coordinatorId:links.get(item.id)}:item)}
    const changed=vi.fn()
    coordination=new Coordination({store,origins:{owner:url=>owners[url],refresh:async()=>false},summaries,exists:id=>base.some(item=>item.id===id),changed,wait:10})
    const result=await coordination.declare('organizer',[pr(1),pr(2),pr(3),pr(4),'bad'])
    expect(result).toEqual({declared:4,groupedConversations:2,createdHere:1,awaitingOrigin:1,invalid:1})
    expect(JSON.stringify(result)).not.toContain('worker')
    expect(changed).toHaveBeenCalled()
    expect(()=>coordination.place('organizer','worker-a')).toThrow('organise déjà')
    coordination.place('worker-a',null)
    expect(summaries().find(item=>item.id==='worker-a')?.coordinatorId).toBeUndefined()
    await coordination.declare('organizer',[pr(1)])
    expect(summaries().find(item=>item.id==='worker-a')?.coordinatorId).toBeUndefined()
    coordination.place('other','organizer')
    expect(summaries().find(item=>item.id==='other')?.coordinatorId).toBe('organizer')
    await expect(coordination.declare('missing',[pr(1)])).rejects.toThrow('introuvable')
    store.flush()
  })
})

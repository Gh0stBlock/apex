import {mkdirSync,mkdtempSync,readFileSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Store} from '../src/main/store'
import {QuotaHeldError} from '../src/main/limitManager'
import {Coordination} from '../src/main/coordination'
import {MAX_ACTIVE_SPAWNED_WORKERS as SLOTS,Orchestration,WORKER_QUEUE_CHECK_MS} from '../src/main/orchestration'
import {conversationRoom} from '../src/shared/conversationRoom'
import {conversationSearchTexts,orchestrationExcerpt,orchestrationHistory,orchestrationMatch,orchestrationQuery,savedWorkerStarts} from '../src/shared/orchestration'
import {BROWSER_TOOLS} from '../src/main/browserMcp'
import {LocalRoutines} from '../src/main/localRoutines'
import {providerOf,type ConversationSnapshot,type NewSessionInput,type SessionPatch,type SessionSummary} from '../src/shared/types'

function deferred<T>() {let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done});return {promise,resolve}}
function setup(reopen?:string) {
  const store=new Store(reopen ?? mkdtempSync(join(tmpdir(),'apex-orchestration-')))
  store.state.accounts=[{id:'a',kind:'cli',configDir:null,label:'A',letter:'A',color:'#000',loggedIn:true}]
  const cwd=store.dir
  const entries=new Map<string,SessionSummary>([['parent',{id:'parent',title:'Photo album feature',cwd,accountId:'a',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'plan',pinned:false,archived:false,status:'running',source:'relais',hasTranscript:true,heldElsewhere:false,lastActivityAt:10}]])
  const add=(id:string,patch:Partial<SessionSummary>={})=>entries.set(id,{...entries.get('parent')!,id,title:id,status:'idle',...patch})
  add('worker',{title:'Photo album funding'});add('unrelated',{title:'Personal travel plan'})
  let coordination!:Coordination
  const summaries=()=>{
    const list=[...entries.values()].filter(entry=>!store.session(entry.id).deleted).map(entry=>({...entry,pinned:store.session(entry.id).pinned ?? entry.pinned}))
    const links=coordination.links(list)
    return list.map(entry=>({...entry,coordinatorId:links.get(entry.id)}))
  }
  coordination=new Coordination({store,origins:{owner:()=>undefined,refresh:async()=>false},summaries,exists:id=>entries.has(id) && !store.session(id).deleted,changed:()=>{}})
  const snapshot=vi.fn(async(id:string):Promise<ConversationSnapshot>=>({id,items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null}))
  const start=vi.fn(async(input:NewSessionInput,_prompt:string,valid:()=>boolean)=>{
    if(!valid())throw new Error('Cancelled')
    store.patchSession(input.id!,{createdInRelais:true,coordinatorId:input.coordinatorId,accountId:input.accountId,autoTitle:input.autoTitle,cwd:input.cwd,projectId:input.projectId})
    add(input.id!,{title:input.autoTitle!,status:'running',...input})
    return input.id!
  })
  const send=vi.fn(async(_id:string,_text:string,valid:()=>boolean)=>{if(!valid())throw Error('Cancelled')})
  const hasPending=vi.fn((_id:string)=>false)
  const configure=vi.fn(async(id:string,patch:SessionPatch,valid:()=>boolean)=>{
    if(!valid())throw Error('Cancelled')
    const target=entries.get(id)!
    Object.assign(target,patch)
    if(patch.accountId)target.provider=providerOf(store.account(patch.accountId))
  })
  const configNotice=vi.fn()
  const deps={store,summaries,searchText:(id:string)=>store.session(id).firstPrompt ?? '',snapshot,place:(id:string,parent:string|null)=>coordination.place(id,parent),start,send,hasPending,configure,configNotice,changed:()=>{}}
  const service=new Orchestration(deps)
  return {store,entries,add,summaries,coordination,snapshot,start,send,hasPending,configure,configNotice,deps,service}
}
afterEach(()=>{vi.useRealTimers()})
const task={request_id:'album-checks-1',title:'Check Album integration',prompt:'Verify the checks and conflicts for the Album feature.'}

describe('Feature discovery and grouping',()=>{
  it('does not reopen a group the user folded when the organizer groups the same workers again',()=>{
    const t=setup()
    t.service.group('parent',['worker'])
    t.store.setOrganizerExpanded('parent',false)
    expect(t.service.group('parent',['worker']).results).toEqual([{id:'worker',state:'already_grouped'}])
    expect(t.store.state.prefs.expandedOrganizers).not.toContain('parent')
    expect(t.store.state.prefs.collapsedOrganizers).toContain('parent')
    t.store.flush()
  })
  it('does not let two generic title words satisfy a longer feature query',()=>{
    const terms=orchestrationQuery('Recipe Hub nouvelles recettes')
    expect(orchestrationMatch(terms,'Funding history Recipehub','Funding research').score).toBe(0)
    expect(orchestrationMatch(terms,'Tableau de bord des ventes','Ajouter automatiquement les nouvelles recettes Recipehub').score).toBeGreaterThan(0)
  })
  it('uses visible evolved-task context, excluding tools, reasoning and skill injections',()=>{
    expect(conversationSearchTexts({type:'assistant',message:{content:[{type:'thinking',thinking:'PRIVATE'},{type:'tool_use',input:{secret:'PRIVATE'}},{type:'text',text:'Auto-listing is now on feature/recipes-auto-list'}]}})).toEqual(['Auto-listing is now on feature/recipes-auto-list'])
    expect(conversationSearchTexts({type:'user',message:{content:[{type:'tool_result',content:'PRIVATE'}]}})).toEqual([])
    expect(conversationSearchTexts({type:'user',isMeta:true,message:{content:'PRIVATE'}})).toEqual([])
    expect(conversationSearchTexts({type:'user',message:{content:'Base directory for this skill: PRIVATE'}})).toEqual([])
    const context='Initial unrelated description. '.repeat(80)+'The new work is auto listing.'
    expect(orchestrationExcerpt(context,['auto','listing'])).toContain('auto listing')
  })
  it('finds relevant existing conversations before PR creation, with no full-history reads or model calls',()=>{
    const t=setup();t.store.patchSession('worker',{firstPrompt:'Album funding integration task'})
    const result=t.service.search('parent','Photo album')
    expect(result.conversations.map(item=>item.id)).toEqual(['worker'])
    expect(result.conversations[0].excerpt).toContain('funding')
    expect(t.snapshot).not.toHaveBeenCalled();expect(t.start).not.toHaveBeenCalled()
    expect(t.service.group('parent',['worker']).results).toEqual([{id:'worker',state:'grouped'}])
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBe('parent')
    expect(t.store.state.prefs.expandedOrganizers).toContain('parent')
    t.store.flush()
  })
  it('requires concrete search terms and searches across projects even when the caller has a project',()=>{
    const t=setup();t.entries.get('parent')!.projectId='garden'
    t.add('project-worker',{title:'Photo album notes',projectId:'garden'})
    expect(t.service.search('parent','Photo album').conversations.map(item=>item.id).sort()).toEqual(['project-worker','worker'])
    for(const query of ['', '*','all conversations','cette feature'])expect(()=>t.service.search('parent',query)).toThrow()
    expect(orchestrationQuery('Élévation Album')).toEqual(['elevation','album'])
    t.store.flush()
  })
  it('allows an explicit add to override an existing group or earlier removal, while rejecting missing ids and cycles',()=>{
    const t=setup();t.add('other-parent');t.add('occupied');t.add('detached')
    t.coordination.place('occupied','other-parent')
    t.store.patchSession('detached',{coordinatorDismissed:['parent']})
    const result=t.service.group('parent',['occupied','detached','missing','parent'])
    expect(result.results.map(item=>item.state)).toEqual(['grouped','grouped','skipped','skipped'])
    expect(t.summaries().find(item=>item.id==='occupied')?.coordinatorId).toBe('parent')
    expect(t.store.session('detached').coordinatorDismissed).toBeUndefined()
    t.store.flush()
  })
  it('rejects calls after organizer deletion or account disconnection',()=>{
    const t=setup();t.store.state.accounts[0].loggedIn=false
    expect(()=>t.service.search('parent','Album')).toThrow('Reconnecte')
    t.store.state.accounts[0].loggedIn=true;t.store.patchSession('parent',{deleted:true})
    expect(()=>t.service.group('parent',['worker'])).toThrow('introuvable')
    expect(()=>t.service.search('worker','Album',()=>false)).toThrow('annulé')
    t.store.flush()
  })
})

describe('Organization available to every conversation',()=>{
  it('shows and manages another provider’s sidebar entry in both directions',()=>{
    const t=setup(),show=vi.fn(),unread=vi.fn((id:string,value:boolean)=>t.store.setUnread(id,value))
    t.add('google',{provider:'antigravity'})
    const service=new Orchestration({...t.deps,show,unread})
    service.group('google',['worker'])
    service.manage('parent','worker','pin',undefined)
    expect(t.summaries().find(row=>row.id==='worker')).toMatchObject({pinned:true,coordinatorId:undefined})
    service.manage('google','worker','unpin',undefined)
    service.manage('worker','google','mark_unread',undefined)
    expect(unread).toHaveBeenCalledWith('google',true)
    service.manage('worker','google','mark_read',undefined)
    expect(t.store.session('google').unread).toBe(false)
    service.manage('google','worker','archive',undefined)
    expect(t.store.session('worker').archived).toBe(true)
    expect(service.manage('google','worker','show',undefined).state).toBe('open_requested')
    expect(show).toHaveBeenCalledExactlyOnceWith('worker')
    service.manage('google','worker','unarchive',undefined)
    expect(t.store.session('worker').archived).toBe(false)
    expect(service.manage('worker','google','move_before','unrelated').state).toBe('order_saved')
    expect(()=>service.manage('worker','google','move_after',undefined)).toThrow()
    expect(t.send).not.toHaveBeenCalled()
    t.store.flush()
  })
  it('confirms a single deletion, coalesces retries, and retains its receipt across restart',async()=>{
    const t=setup(),decision=deferred<boolean>(),confirmDelete=vi.fn(()=>decision.promise)
    const remove=vi.fn(async(id:string,valid:()=>boolean)=>{expect(valid()).toBe(true);t.store.patchSession(id,{deleted:true})})
    const service=new Orchestration({...t.deps,confirmDelete,remove})
    const first=service.deleteConversation('parent','worker','delete-worker')
    const retry=service.deleteConversation('parent','worker','delete-worker')
    await vi.waitFor(()=>expect(confirmDelete).toHaveBeenCalledTimes(1))
    expect(remove).not.toHaveBeenCalled()
    const pending=new Store(t.store.dir)
    expect(Object.values(pending.session('parent').deleteRequests!)[0].state).toBe('unconfirmed')
    decision.resolve(true)
    expect(await first).toEqual({targetId:'worker',state:'deleted'})
    expect(await retry).toEqual(await first)
    const reopened=new Orchestration({...t.deps,store:new Store(t.store.dir),confirmDelete,remove})
    expect(await reopened.deleteConversation('parent','worker','delete-worker')).toEqual(await first)
    await expect(reopened.deleteConversation('parent','unrelated','delete-worker')).rejects.toThrow('autre conversation')
    expect(remove).toHaveBeenCalledTimes(1)
    expect(confirmDelete).toHaveBeenCalledTimes(1)
    t.store.flush()
  })
  it('honors cancellation and a route change during native confirmation',async()=>{
    const t=setup(),decision=deferred<boolean>(),confirmDelete=vi.fn(()=>decision.promise),remove=vi.fn()
    const service=new Orchestration({...t.deps,confirmDelete,remove})
    await expect(service.deleteConversation('parent','parent','self-delete')).rejects.toThrow()
    const request=service.deleteConversation('parent','worker','remove-one')
    await vi.waitFor(()=>expect(confirmDelete).toHaveBeenCalledTimes(1))
    t.entries.get('worker')!.transition='switching'
    decision.resolve(true)
    expect((await request).state).toBe('cancelled')
    t.entries.get('worker')!.transition=undefined
    confirmDelete.mockResolvedValue(false)
    expect((await service.deleteConversation('parent','worker','remove-two')).state).toBe('cancelled')
    expect((await service.deleteConversation('parent','worker','remove-two')).state).toBe('cancelled')
    expect(confirmDelete).toHaveBeenCalledTimes(2)
    expect(remove).not.toHaveBeenCalled()
    t.store.flush()
  })
  it('lists custom folders and moves selected work into them without changing projects or starting a model',()=>{
    const t=setup(),folder=t.store.createFolder('Research')
    t.service.group('parent',['worker']);t.store.patchSession('worker',{projectId:'keep-project'})
    expect(t.service.folders('unrelated').folders).toContainEqual(folder)
    expect(t.service.move('unrelated',['worker'],null,undefined,folder.id).results[0].state).toBe('moved_to_folder')
    expect(t.store.session('worker')).toMatchObject({categoryOverride:folder.id,pinned:false,coordinatorDetached:true,projectId:'keep-project'})
    expect(()=>t.service.move('unrelated',['worker'],'parent',undefined,folder.id)).toThrow()
    expect(t.start).not.toHaveBeenCalled();t.store.flush()
  })
  it('creates sidebar folders idempotently and returns existing built-in or custom folders by name',()=>{
    const t=setup()
    const created=t.service.createFolder('unrelated','  Growth & PR  ')
    expect(created.created).toBe(true)
    expect(created.folder.name).toBe('Growth & PR')
    expect(created.folders).toContainEqual(created.folder)
    // Repeating with different casing/accents or requesting a built-in folder returns it idempotently.
    const repeat=t.service.createFolder('unrelated','growth & pr')
    expect(repeat.created).toBe(false)
    expect(repeat.folder).toEqual(created.folder)
    const builtIn=t.service.createFolder('unrelated','marketing')
    expect(builtIn.created).toBe(false)
    expect(builtIn.folder).toEqual({id:'marketing',name:'Marketing'})
    expect(t.service.move('unrelated',['worker'],null,undefined,created.folder.id).results[0].state).toBe('moved_to_folder')
    expect(()=>t.service.createFolder('unrelated','   ')).toThrow()
    expect(t.start).not.toHaveBeenCalled();t.store.flush()
  })
  it('lets an unrelated conversation remove the 12 completed workers while preserving the three ongoing ones',async()=>{
    const t=setup(),done=Array.from({length:12},(_,i)=>`done-${i}`),ongoing=Array.from({length:3},(_,i)=>`ongoing-${i}`)
    for(const id of [...done,...ongoing]) {
      t.add(id,{status:ongoing.includes(id)?'running':'idle'})
      t.store.patchSession(id,{unread:true,threadId:`native-${id}`,firstPrompt:'Original task'})
    }
    t.service.group('parent',[...done,...ongoing])
    const result=t.service.ungroup('unrelated',done)
    expect(result.results).toHaveLength(12);expect(result.results.every(item=>item.state==='ungrouped')).toBe(true)
    expect((await t.service.list('unrelated',0,undefined,'parent')).conversations.map(item=>item.id).sort()).toEqual(ongoing)
    expect(done.every(id=>!t.summaries().find(item=>item.id===id)?.coordinatorId)).toBe(true)
    const reopened=new Store(t.store.dir)
    for(const id of done)expect(reopened.session(id)).toMatchObject({coordinatorDetached:true,unread:true,threadId:`native-${id}`,firstPrompt:'Original task'})
    expect(t.service.ungroup('worker',done).results.every(item=>item.state==='already_ungrouped')).toBe(true)
    expect(t.entries.get(ongoing[0])?.status).toBe('running');expect(t.start).not.toHaveBeenCalled();expect(t.snapshot).not.toHaveBeenCalled()
    t.store.flush()
  })
  it('moves conversations between groups across projects on the caller account, never pulling another account or looser conversation',()=>{
    const t=setup()
    t.store.state.accounts.push({id:'b',kind:'cli',provider:'codex',configDir:null,label:'B',letter:'B',color:'#000',loggedIn:true})
    t.add('caller',{accountId:'b',provider:'codex',projectId:'caller-project'})
    t.add('destination',{projectId:'another-project'})
    t.service.group('parent',['worker'])
    expect(t.service.move('caller',['worker'],'destination').results).toEqual([{id:'worker',state:'skipped',reason:'not_permitted'}])
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBe('parent')
    t.add('looser',{permissionMode:'bypassPermissions'})
    expect(t.service.group('parent',['looser']).results).toEqual([{id:'looser',state:'skipped',reason:'not_permitted'}])
    t.add('mover',{projectId:'mover-project'})
    const result=t.service.move('mover',['worker','worker'],'destination')
    expect(result.results).toEqual([{id:'worker',state:'grouped',previousOrganizerId:'parent'}])
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBe('destination')
    expect(new Store(t.store.dir).session('worker').coordinatorId).toBe('destination')
    expect(t.service.group('mover',['worker'],undefined,'parent').results[0].state).toBe('grouped')
    expect(t.service.move('mover',['worker'],null).results[0].state).toBe('ungrouped')
    expect(t.start).not.toHaveBeenCalled();expect(t.snapshot).not.toHaveBeenCalled();t.store.flush()
  })
  it('keeps a moved organizer’s descendants together and recomputes cycles against the latest placement',()=>{
    const t=setup();t.add('destination');t.add('leaf');t.add('nested')
    t.service.group('parent',['worker']);t.service.group('worker',['leaf']);t.service.group('leaf',['nested'])
    expect(t.service.move('unrelated',['parent'],'destination').results[0].state).toBe('grouped')
    expect(t.summaries().find(item=>item.id==='leaf')?.coordinatorId).toBe('worker')
    expect(t.service.move('unrelated',['destination'],'nested').results[0]).toMatchObject({state:'skipped',reason:'invalid_placement'})
    t.service.ungroup('unrelated',['worker'])
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBeUndefined()
    expect(t.summaries().find(item=>item.id==='leaf')?.coordinatorId).toBe('worker');t.store.flush()
  })
  it('validates batches and destinations before writing, reports missing/archive mismatches and preserves caller scope',()=>{
    const t=setup(),before=JSON.stringify(t.store.state)
    for(const values of [[],['worker',42],Array(21).fill('worker')])expect(()=>t.service.move('parent',values,'worker')).toThrow()
    for(const parent of [undefined,'missing','',42])expect(()=>t.service.move('parent',['worker'],parent)).toThrow()
    expect(JSON.stringify(t.store.state)).toBe(before)
    t.add('archived',{archived:true})
    expect(t.service.move('parent',['missing','archived'],'parent').results).toEqual([{id:'missing',state:'skipped',reason:'missing'},{id:'archived',state:'skipped',reason:'archive_mismatch'}])
    expect(()=>t.service.ungroup('parent',['worker'],()=>false)).toThrow('annulé')
    t.store.state.accounts[0].loggedIn=false
    expect(()=>t.service.move('parent',['worker'],null)).toThrow('Reconnecte');t.store.flush()
  })
  it('lists metadata across groups and projects with pagination and optional archives, never reading histories',()=>{
    const t=setup();t.entries.get('parent')!.projectId='one';t.add('archive',{archived:true});t.add('deleted');t.store.patchSession('deleted',{deleted:true})
    t.add('other',{projectId:'two',provider:'codex'});t.service.group('parent',['worker'])
    const first=t.service.catalog('parent',{limit:2}),second=t.service.catalog('parent',{limit:2,offset:first.next_offset})
    expect(first.total).toBe(4);expect(first.next_offset).toBe(2);expect(second.next_offset).toBeNull()
    expect(new Set([...first.conversations,...second.conversations].map(item=>item.id)).size).toBe(4)
    expect(t.service.catalog('worker',{include_archived:true}).conversations.map(item=>item.id)).toContain('archive')
    for(const options of [{offset:-1},{limit:101},{include_archived:'true'}])expect(()=>t.service.catalog('parent',options)).toThrow('Pagination')
    expect(t.start).not.toHaveBeenCalled();expect(t.snapshot).not.toHaveBeenCalled();t.store.flush()
  })
})

describe('Grouped reports and status',()=>{
  it('reads only members and strips thinking, tool payloads, attachments and approval inputs',async()=>{
    const t=setup();t.service.group('parent',['worker'])
    t.snapshot.mockResolvedValueOnce({id:'worker',items:[{kind:'user',id:'u',text:'Check the feature'},{kind:'thinking',id:'secret-thought',text:'PRIVATE_THINKING'},{kind:'tool',id:'cmd',name:'Bash',input:{command:'PRIVATE_COMMAND'},result:'PRIVATE_OUTPUT',done:true},{kind:'text',id:'answer',phase:'final',text:'Checks passed. https://github.com/o/r/pull/123'}],hiddenBefore:0,status:'idle',draft:null,pending:[{requestId:'approval',toolName:'Bash',input:{private:'PRIVATE_APPROVAL'}}],limit:null})
    const report=await t.service.read('parent','worker')
    expect(report.messages).toHaveLength(2);expect(report.pullRequests).toEqual(['https://github.com/o/r/pull/123'])
    expect(report.waitingForUser).toBe(true);expect(JSON.stringify(report)).not.toContain('PRIVATE_')
    await expect(t.service.read('parent','unrelated')).rejects.toThrow('ne fait pas partie')
    expect(t.snapshot).toHaveBeenCalledTimes(1)
    t.store.flush()
  })
  it('does not return a report if the worker is moved out while its snapshot is loading',async()=>{
    const t=setup();t.service.group('parent',['worker'])
    const pending=deferred<ConversationSnapshot>();t.snapshot.mockReturnValueOnce(pending.promise)
    const reading=t.service.read('parent','worker')
    t.coordination.place('worker',null)
    pending.resolve({id:'worker',items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null})
    await expect(reading).rejects.toThrow('retirée du groupe')
    t.store.flush()
  })
  it('does not expose the pending report after the organizer request loses its account scope',async()=>{
    const t=setup();t.service.group('parent',['worker'])
    let valid=true
    const pending=deferred<ConversationSnapshot>();t.snapshot.mockReturnValueOnce(pending.promise)
    const reading=t.service.read('parent','worker',()=>valid)
    valid=false
    pending.resolve({id:'worker',items:[{kind:'text',id:'answer',text:'Do not expose after scope loss'}],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null})
    await expect(reading).rejects.toThrow('annulé');t.store.flush()
  })
  it('waits for a reported state change without sending another prompt',async()=>{
    vi.useFakeTimers()
    const t=setup();t.entries.get('worker')!.status='running';t.service.group('parent',['worker'])
    const waiting=t.service.list('parent',20)
    t.entries.get('worker')!.status='idle';await vi.advanceTimersByTimeAsync(250)
    expect((await waiting).changed).toBe(true);expect(t.start).not.toHaveBeenCalled();expect(t.snapshot).not.toHaveBeenCalled()
    await expect(t.service.list('parent',21)).rejects.toThrow('20')
    t.store.flush()
  })
  it('does not reuse an earlier completed plan for a newer user task',()=>{
    const report=orchestrationHistory({id:'worker',items:[{kind:'user',id:'old',text:'Old request'},{kind:'plan',id:'old-plan',steps:[{label:'Done',status:'completed'}]},{kind:'text',id:'old-answer',phase:'final',text:'Old work finished'},{kind:'user',id:'new',text:'Now check conflicts'}],hiddenBefore:0,status:'running',draft:null,pending:[],limit:null})
    expect(report.progress).toBeUndefined()
  })
})

describe('Messaging existing conversations',()=>{
  it('loads a held target’s timeline before its synchronous delivery and receipt checks, cold or failing',async()=>{
    const t=setup()
    t.entries.get('worker')!.status='waiting'
    const order:string[]=[]
    let fail=false
    const service=new Orchestration({...t.deps,deliverHeld:()=>{order.push('deliver')},includedMessage:()=>{order.push('included');return false},
      warmMessages:async id=>{order.push('warm:'+id);if(fail)throw Error('unreadable')}})
    expect(await service.sendMessage('parent',{request_id:'held-1',target_id:'worker',message:'Later.'})).toMatchObject({delivery:'delivered',execution:'inbox_only'})
    expect(order).toEqual(['warm:worker','deliver','included'])
    // A failed load only loses the speed-up: the delivery still happens.
    fail=true;order.length=0
    expect(await service.sendMessage('parent',{request_id:'held-2',target_id:'worker',message:'Again.'})).toMatchObject({delivery:'delivered'})
    expect(order).toEqual(['warm:worker','deliver','included'])
    t.store.flush()
  })
  const message={request_id:'message-1',target_id:'worker',message:'Please verify the tests.'}
  it('sends to an existing conversation without regrouping or changing its account',async()=>{
    const t=setup()
    t.store.state.accounts.push({id:'b',kind:'cli',provider:'codex',configDir:null,label:'B',letter:'B',color:'#000',loggedIn:true})
    t.entries.get('worker')!.accountId='b';t.entries.get('worker')!.provider='codex'
    const result=await t.service.sendMessage('parent',message)
    expect(result).toMatchObject({conversationId:'worker',delivery:'submitted',duplicate:false})
    expect(t.send).toHaveBeenCalledTimes(1)
    expect(t.send.mock.calls[0][0]).toBe('worker')
    expect(t.send.mock.calls[0][1]).toContain('[Message from Apex conversation: Photo album feature]')
    expect(t.send.mock.calls[0][1]).toContain('Source: apex://conversation/parent')
    expect(t.send.mock.calls[0][1]).toContain(message.message)
    expect(t.summaries().find(item=>item.id==='worker')).toMatchObject({accountId:'b',provider:'codex'})
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBeUndefined()
    expect(await t.service.sendMessage('parent',message)).toMatchObject({duplicate:true,delivery:'submitted'})
    expect(t.send).toHaveBeenCalledTimes(1);t.store.flush()
  })
  it('coalesces duplicates and keeps the receipt before dispatch, including after restart',async()=>{
    const t=setup(),pending=deferred<void>()
    t.send.mockImplementationOnce(async()=>{expect(Object.values(new Store(t.store.dir).session('parent').conversationMessages!)[0].state).toBe('unconfirmed');return pending.promise})
    const first=t.service.sendMessage('parent',message),second=t.service.sendMessage('parent',message)
    expect(first).toBe(second)
    await Promise.resolve();pending.resolve();await first
    expect(t.send).toHaveBeenCalledTimes(1)
    const reopened=setup(t.store.dir)
    expect(await reopened.service.sendMessage('parent',message)).toMatchObject({duplicate:true,delivery:'submitted'})
    expect(reopened.send).not.toHaveBeenCalled()
    expect(()=>t.service.sendMessage('parent',{...message,message:'different'})).toThrow('autre message')
    t.store.flush();reopened.store.flush()
  })
  it('never retries a send with an uncertain result, including after restart',async()=>{
    const t=setup();t.send.mockRejectedValueOnce(Error('Reply lost'))
    expect(await t.service.sendMessage('parent',message)).toMatchObject({delivery:'unconfirmed'})
    const reopened=setup(t.store.dir)
    expect(await reopened.service.sendMessage('parent',message)).toMatchObject({duplicate:true,delivery:'unconfirmed'})
    expect(reopened.send).not.toHaveBeenCalled();t.store.flush();reopened.store.flush()
  })
  it.each([{status:'waiting' as const},{transition:'switching' as const},{archived:true},{heldElsewhere:true}])('keeps a message in the local mailbox when its target is unavailable %j',async patch=>{
    const t=setup(),deliverHeld=vi.fn(),service=new Orchestration({...t.deps,deliverHeld})
    Object.assign(t.entries.get('worker')!,patch)
    const receipt=await service.sendMessage('parent',message)
    expect(receipt.delivery).toBe('delivered')
    expect(deliverHeld).toHaveBeenCalledExactlyOnceWith('worker',expect.stringMatching(/^inbox:/),'parent',expect.stringContaining(message.message))
    expect(t.send).not.toHaveBeenCalled()
    expect((await service.sendMessage('parent',message)).duplicate).toBe(true)
    expect(deliverHeld).toHaveBeenCalledTimes(1);t.store.flush()
  })
  it('refuses waiting, archived or held targets before dispatch',()=>{
    const t=setup()
    for(const patch of [{status:'waiting' as const},{archived:true},{heldElsewhere:true}]) {
      t.entries.set('worker',{...t.entries.get('worker')!,status:'idle',archived:false,heldElsewhere:false,...patch})
      expect(()=>t.service.sendMessage('parent',message)).toThrow()
    }
    t.entries.set('worker',{...t.entries.get('worker')!,status:'idle',archived:false,heldElsewhere:false})
    t.hasPending.mockReturnValueOnce(true)
    expect(()=>t.service.sendMessage('parent',message)).toThrow('réponse')
    expect(t.send).not.toHaveBeenCalled();expect(t.store.session('parent').conversationMessages).toBeUndefined();t.store.flush()
  })
  it('rechecks authorization and pending user requests right before a deferred send',async()=>{
    const t=setup(),gate=deferred<void>()
    t.send.mockImplementationOnce(async(_id,_text,valid)=>{await gate.promise;if(!valid())throw Error('Cancelled')})
    const sent=t.service.sendMessage('parent',message)
    await Promise.resolve()
    t.entries.get('worker')!.status='waiting';gate.resolve()
    expect(await sent).toMatchObject({delivery:'unconfirmed'});t.store.flush()
  })
  it('keeps its own send valid while Apex moves an automatically routed conversation to another account',async()=>{
    const t=setup(),worker=t.entries.get('worker')!
    t.store.state.accounts.push(...['g1','g2'].map(id=>({id,kind:'profile' as const,provider:'antigravity' as const,configDir:null,label:id,letter:'G',color:'#000',loggedIn:true})))
    Object.assign(worker,{accountId:'g1',provider:'antigravity'})
    t.store.patchSession('worker',{provider:'antigravity',accountId:'g1',accountRouting:'auto'})
    const seen:boolean[]=[]
    t.send.mockImplementation(async(_id,_text,valid)=>{
      worker.transition='switching';seen.push(valid());worker.accountId='g2';worker.transition=undefined;seen.push(valid())
      if(seen.includes(false))throw Error('Changement annulé.')
    })
    expect(await t.service.sendMessage('parent',message)).toMatchObject({delivery:'submitted'})
    expect(seen).toEqual([true,true])
    // Without an explicit choice, the switch itself writes `manual`: it must not cancel its own send either.
    seen.length=0;worker.accountId='g1';t.store.patchSession('worker',{accountRouting:undefined});t.store.state.prefs.autoSwitch=true
    t.send.mockImplementationOnce(async(_id,_text,valid)=>{t.store.patchSession('worker',{accountRouting:'manual'});worker.accountId='g2';seen.push(valid())})
    expect(await t.service.sendMessage('parent',{...message,request_id:'message-3'})).toMatchObject({delivery:'submitted'});expect(seen).toEqual([true])
    // A manual account choice in flight still cancels the send.
    seen.length=0;worker.accountId='g1';t.store.patchSession('worker',{accountRouting:'manual'})
    expect(await t.service.sendMessage('parent',{...message,request_id:'message-2'})).toMatchObject({delivery:'unconfirmed'})
    expect(seen).toEqual([false,false]);t.store.flush()
  })
  it('limits repeated cross-conversation messages without losing old receipts',async()=>{
    const t=setup(),at=Date.now()
    const receipts=Object.fromEntries(Array.from({length:30},(_,i)=>[i.toString(16).padStart(64,'0'),{targetId:'worker',payloadHash:'a'.repeat(64),state:'submitted' as const,createdAt:at}]))
    t.store.patchSession('parent',{conversationMessages:receipts})
    expect(()=>t.service.sendMessage('parent',message)).toThrow('30 messages')
    expect(t.send).not.toHaveBeenCalled();expect(Object.keys(t.store.session('parent').conversationMessages!)).toHaveLength(30)
    t.store.flush()
  })
  it('reads another conversation without regrouping and pages its entire final reply',async()=>{
    const t=setup(),text='a'.repeat(20000)
    t.snapshot.mockResolvedValue({id:'unrelated',items:[{kind:'text',id:'answer',phase:'final',text}],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null})
    const first=await t.service.readConversation('parent','unrelated'),second=await t.service.readConversation('parent','unrelated',first.lastReply.nextOffset,0,first.lastReply.revision)
    expect(first.lastReply).toMatchObject({totalLength:20000,nextOffset:16000})
    expect(first.lastReply.text+second.lastReply.text).toBe(text)
    expect(second.lastReply.nextOffset).toBeNull()
    t.snapshot.mockResolvedValueOnce({id:'unrelated',items:[{kind:'text',id:'new-answer',phase:'final',text:'New response'}],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null})
    await expect(t.service.readConversation('parent','unrelated',16000,0,first.lastReply.revision)).rejects.toThrow('changé')
    expect(t.send).not.toHaveBeenCalled();t.store.flush()
  })
  it('waits for a running conversation to finish before reading its reply',async()=>{
    vi.useFakeTimers()
    const t=setup();t.entries.get('worker')!.status='running'
    const read=t.service.readConversation('parent','worker',0,20)
    expect(t.snapshot).not.toHaveBeenCalled()
    t.entries.get('worker')!.status='idle';await vi.advanceTimersByTimeAsync(250)
    await read
    expect(t.snapshot).toHaveBeenCalledWith('worker')
    t.store.flush()
  })
})

describe('Configuring other conversations',()=>{
  const change={request_id:'settings-1',target_id:'worker',model:'sonnet',effort:'high'}
  it('lists usable accounts and models without returning account paths or credentials',()=>{
    const t=setup()
    t.store.state.accounts[0].configDir='/private/profile'
    const options=t.service.configurationOptions('parent','worker')
    expect(options.current).toMatchObject({accountId:'a',provider:'claude',permissionMode:'plan'})
    expect(options.accounts[0].defaultPermissionMode).toBe(t.store.state.prefs.defaultMode)
    expect(options.accounts[0].models.some(model=>model.value==='sonnet')).toBe(true)
    expect(JSON.stringify(options)).not.toContain('/private/profile')
    expect(t.service.configurationOptions('parent').current.accountId).toBe('a')
    t.store.flush()
  })
  it.each(['claude','codex','antigravity','experiential','abliteration'] as const)('shares other accounts’ quota windows with a %s caller',provider=>{
    const t=setup(),reset=Date.now()/1000+7200
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'caller-account',provider})
    Object.assign(t.entries.get('parent')!,{accountId:'caller-account',provider})
    Object.assign(t.store.state.accounts[0],{configDir:'/PRIVATE',email:'PRIVATE_EMAIL',usage:{status:'allowed',updatedAt:Date.now(),sevenDay:{utilization:.4,resetsAt:reset},scoped:[{label:'Fable',utilization:1,resetsAt:reset}]},models:[{value:'fable',label:'Fable'}]})
    t.entries.get('worker')!.model='fable'
    const view=t.service.configurationOptions('parent','worker')
    expect(view.current.quota).toMatchObject({status:'blocked'})
    expect(view.accounts[0].quota.windows[1]).toMatchObject({model:'Fable',usedPercent:100,remainingPercent:0})
    expect(view.accounts[0].models.find(m=>m.value==='fable')?.quota).toEqual(view.current.quota)
    expect(JSON.stringify(view)).not.toContain('PRIVATE')
    t.store.flush()
  })
  it('changes another conversation model and effort once, retaining an idempotent receipt',async()=>{
    const t=setup(),result=await t.service.configureConversation('parent',change)
    expect(result).toMatchObject({conversationId:'worker',state:'applied',current:{model:'sonnet',effort:'high'}})
    expect(t.configure).toHaveBeenCalledTimes(1)
    expect(t.configNotice).toHaveBeenCalledTimes(1)
    expect(await t.service.configureConversation('parent',change)).toMatchObject({duplicate:true,state:'applied'})
    expect(t.configure).toHaveBeenCalledTimes(1)
    expect(()=>t.service.configureConversation('parent',{...change,model:'opus'})).toThrow('autre changement')
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBeUndefined()
    t.store.flush()
  })
  it('configures its own model and schedules a subscription handover once, including across restart',async()=>{
    const t=setup()
    expect((await t.service.configureConversation('parent',{...change,target_id:'parent'})).state).toBe('applied')
    t.store.state.accounts.push({id:'google',kind:'cli',provider:'antigravity',configDir:null,label:'Google Ultra',letter:'G',color:'#000',loggedIn:true,models:[{value:'gemini-pro',label:'Gemini Pro'}],defaultModel:'gemini-pro'})
    const route={request_id:'self-google',target_id:'parent',account_id:'google',model:'gemini-pro'}
    expect((await t.service.configureConversation('parent',route)).state).toBe('scheduled')
    await expect(t.service.settleSelfRoute('parent',true)).rejects.toThrow('fin de la réponse')
    await t.service.settleSelfRoute('parent')
    expect(t.configure).toHaveBeenCalledTimes(1)
    const saved=new Store(t.store.dir),service=new Orchestration({...t.deps,store:saved})
    t.entries.get('parent')!.status='idle'
    await Promise.all([service.settleSelfRoute('parent'),service.settleSelfRoute('parent',true)])
    expect(t.configure).toHaveBeenCalledTimes(2)
    expect(await service.configureConversation('parent',route)).toMatchObject({state:'applied',duplicate:true,current:{accountId:'google'}})
    t.store.flush();saved.flush()
  })
  it('keeps a manual override made after a self-requested switch',async()=>{
    const t=setup()
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'b'})
    const input={target_id:'parent',request_id:'switch-self',account_id:'b'}
    expect((await t.service.configureConversation('parent',input)).state).toBe('scheduled')
    Object.assign(t.entries.get('parent')!,{status:'idle',model:'sonnet'})
    await expect(t.service.settleSelfRoute('parent')).rejects.toThrow('réglages ont changé')
    expect((await t.service.configureConversation('parent',input)).state).toBe('unconfirmed')
    expect(t.configure).not.toHaveBeenCalled();t.store.flush()
  })
  it('switches between Claude and ChatGPT accounts in either direction',async()=>{
    const t=setup()
    t.store.state.accounts.push({id:'gpt',kind:'cli',provider:'codex',configDir:null,label:'ChatGPT',letter:'C',color:'#000',loggedIn:true,models:[{value:'gpt-5.5',label:'GPT 5.5',efforts:['high','xhigh']}],defaultModel:'gpt-5.5'})
    const toGpt=await t.service.configureConversation('parent',{request_id:'to-gpt',target_id:'worker',account_id:'gpt',model:'gpt-5.5',effort:'xhigh'})
    expect(toGpt).toMatchObject({state:'applied',current:{accountId:'gpt',provider:'codex',model:'gpt-5.5'}})
    const toClaude=await t.service.configureConversation('unrelated',{request_id:'to-claude',target_id:'worker',account_id:'a',model:'sonnet'})
    expect(toClaude).toMatchObject({state:'applied',current:{accountId:'a',provider:'claude',model:'sonnet'}})
    expect(t.configure).toHaveBeenCalledTimes(2);t.store.flush()
  })
  it('refuses account changes during work, pending user decisions and permission mutations',()=>{
    const t=setup()
    t.store.state.accounts.push({id:'b',kind:'cli',configDir:null,label:'B',letter:'B',color:'#000',loggedIn:true})
    t.entries.get('worker')!.status='running'
    expect(()=>t.service.configureConversation('parent',{...change,account_id:'b'})).toThrow('Attends')
    t.entries.get('worker')!.status='waiting'
    expect(()=>t.service.configureConversation('parent',change)).toThrow('réponse')
    t.entries.get('worker')!.status='idle';t.hasPending.mockReturnValueOnce(true)
    expect(()=>t.service.configureConversation('parent',change)).toThrow('réponse')
    expect(()=>t.service.configureConversation('parent',{...change,permission_mode:'bypassPermissions'} as any)).toThrow('invalide')
    expect(t.configure).not.toHaveBeenCalled();t.store.flush()
  })
  it('rejects unknown accounts, models, efforts and unsupported fast mode',()=>{
    const t=setup()
    for(const input of [{...change,account_id:'missing'},{...change,model:'unknown-model'},{...change,effort:'wrong'},{...change,fast_mode:true}])expect(()=>t.service.configureConversation('parent',input)).toThrow()
    expect(t.configure).not.toHaveBeenCalled();t.store.flush()
  })
  it('allows an available fast mode after the model change and refuses a non-atomic combined opt-in',async()=>{
    const t=setup(),account=t.store.state.accounts[0]
    account.fastMode={available:true,checkedAt:Date.now()}
    account.models=[{value:'sonnet',label:'Sonnet',supportsFastMode:true,efforts:['high']}]
    expect(()=>t.service.configureConversation('parent',{...change,fast_mode:true})).toThrow('Change le modèle')
    expect((await t.service.configureConversation('parent',change)).state).toBe('applied')
    expect(()=>t.service.configureConversation('parent',{request_id:'fast-0',target_id:'worker',fast_mode:true})).toThrow('mode rapide')
    const confirmMetered=vi.fn(async()=>false);Object.assign(t.deps,{confirmMetered})
    expect(await t.service.configureConversation('parent',{request_id:'fast-declined',target_id:'worker',fast_mode:true})).toMatchObject({state:'unconfirmed',error:expect.stringContaining('refusé')})
    expect(t.configure).toHaveBeenCalledTimes(1)
    confirmMetered.mockResolvedValue(true)
    const result=await t.service.configureConversation('parent',{request_id:'fast-1',target_id:'worker',fast_mode:true})
    expect(result).toMatchObject({state:'applied',current:{model:'sonnet',fastMode:true}})
    expect(confirmMetered).toHaveBeenLastCalledWith(expect.objectContaining({id:'worker'}),expect.objectContaining({id:'parent'}),expect.objectContaining({fastMode:true}),expect.any(Function))
    t.store.flush()
  })
  it('coalesces concurrent requests and never repeats an unconfirmed change after restart',async()=>{
    const t=setup(),wait=deferred<void>()
    t.configure.mockImplementationOnce(async()=>{await wait.promise;throw Error('Response lost')})
    const first=t.service.configureConversation('parent',change),second=t.service.configureConversation('parent',change)
    expect(first).toBe(second)
    await Promise.resolve();wait.resolve()
    expect(await first).toMatchObject({state:'unconfirmed'})
    const reopened=setup(t.store.dir)
    expect(await reopened.service.configureConversation('parent',change)).toMatchObject({state:'unconfirmed',duplicate:true})
    expect(reopened.configure).not.toHaveBeenCalled();t.store.flush();reopened.store.flush()
  })
  it('invalidates a delayed change if the target or caller scope changes',async()=>{
    const t=setup(),wait=deferred<void>()
    t.configure.mockImplementationOnce(async(_id,_patch,valid)=>{await wait.promise;if(!valid())throw Error('Cancelled')})
    const pending=t.service.configureConversation('parent',change)
    await Promise.resolve();t.entries.get('worker')!.status='waiting';wait.resolve()
    expect(await pending).toMatchObject({state:'unconfirmed'});expect(t.configNotice).not.toHaveBeenCalled();t.store.flush()
  })
})

describe('Durable worker creation',()=>{
  it('counts active delegated workers with one catalog pass however many were ever started, from a cold history',async()=>{
    const t=setup()
    const summaries=vi.fn(t.summaries)
    const service=new Orchestration({...t.deps,summaries})
    // Cold: no worker was ever started, so the count reads no catalog at all.
    const first=await service.create('parent',task)
    expect(first.delivery).toBe('started')
    const cold=summaries.mock.calls.length
    // 600 earlier workers of another organizer (finished or gone), and this organizer one worker short of the limit.
    t.store.patchSession('unrelated',{workerStarts:Object.fromEntries(Array.from({length:600},(_,n)=>['old-'+n,{childId:'old-'+n,payloadHash:'h',state:'started' as const,createdAt:1}]))})
    for(let n=0;n<SLOTS-2;n++)await service.create('parent',{...task,request_id:'running-'+n,title:'Running '+n})
    summaries.mockClear()
    // Under the limit: one extra catalog pass for the count, not one per recorded child.
    expect((await service.create('parent',{...task,request_id:'last-slot',title:'Last slot'})).delivery).toBe('started')
    expect(summaries.mock.calls.length).toBeLessThanOrEqual(cold+1)
    // At the limit, queued with the same single pass.
    summaries.mockClear()
    expect((await service.create('parent',{...task,request_id:'over-limit',title:'Over limit'})).delivery).toBe('queued')
    expect(summaries.mock.calls.length).toBeLessThanOrEqual(cold+1)
    service.dispose()
    t.store.flush()
  })
  it('submits one message per request for every provider pairing on idle and active destinations',async()=>{
    const t=setup()
    const providers=['claude','codex','antigravity'] as const
    for(const provider of providers){
      const accountId='account-'+provider
      t.store.state.accounts.push({...t.store.state.accounts[0],id:accountId,provider})
      for(const role of ['source','target']) t.add(role+'-'+provider,{provider,accountId})
    }
    for(const source of providers)for(const target of providers)for(const status of ['idle','running'] as const){
      const targetId='target-'+target
      t.entries.get(targetId)!.status=status
      const message={request_id:[source,target,status].join('-'),target_id:targetId,message:'Check the branch.'}
      expect(await t.service.sendMessage('source-'+source,message)).toMatchObject({execution:'submitted_to_engine',recipientStatus:status})
      expect(await t.service.sendMessage('source-'+source,message)).toMatchObject({duplicate:true})
    }
    expect(t.send).toHaveBeenCalledTimes(18)
    t.store.flush()
  })

  it('lets Claude, Codex and Google chats message each other directly when idle or running, and holds mail only while waiting on user approval', async () => {
    const t = setup()
    const google = { ...t.store.state.accounts[0], id:'google', provider:'antigravity' as const, defaultModel:'gemini-carbon',
      defaultEffort:'high' as const, models:[{value:'gemini-carbon',label:'Carbon',efforts:['high' as const]}] }
    t.store.state.accounts.push(google)
    Object.assign(t.entries.get('parent')!,{provider:'antigravity',accountId:'google',model:'gemini-carbon',effort:'high',status:'idle'})
    const deliverGoogle=vi.fn(),includedMessage=vi.fn(()=>false)
    const service=new Orchestration({...t.deps,deliverGoogle,includedMessage})
    const child=await service.create('parent',{...task,account_id:'a'})
    expect(child.delivery).toBe('started')
    expect(t.start.mock.calls[0][0]).toMatchObject({accountId:'a',coordinatorId:'parent'})
    t.entries.get(child.conversationId)!.provider='claude'
    expect(await service.sendMessage('parent',{request_id:'send-1',target_id:child.conversationId,message:'Please review.'})).toMatchObject({delivery:'submitted',execution:'submitted_to_engine'})
    // Idle Google chat receives message directly in the engine without requiring a manual click.
    const directIdle=await service.sendMessage(child.conversationId,{request_id:'while-idle',target_id:'parent',message:'Direct reply while idle.'})
    expect(directIdle).toMatchObject({delivery:'submitted',execution:'submitted_to_engine',recipientStatus:'idle'})
    expect('requiresUserToStart' in directIdle).toBe(false)
    expect(t.send).toHaveBeenCalledTimes(2)
    expect(t.send.mock.calls[1][0]).toBe('parent')
    // Running Google chat also receives message directly via engine steering.
    t.entries.get('parent')!.status='running'
    expect(await service.sendMessage(child.conversationId,{request_id:'while-running',target_id:'parent',message:'Steer active Google turn.'})).toMatchObject({delivery:'submitted',execution:'submitted_to_engine',recipientStatus:'running'})
    expect(t.send).toHaveBeenCalledTimes(3)
    expect(deliverGoogle).not.toHaveBeenCalled()
    // Waiting on user approval holds mail in the inbox without touching pending permissions.
    t.entries.get('parent')!.status='waiting'
    const incoming={request_id:'reply-1',target_id:'parent',message:'Review complete.'}
    expect(await service.sendMessage(child.conversationId,incoming)).toMatchObject({delivery:'delivered',execution:'inbox_only',recipientStatus:'waiting'})
    expect((await service.sendMessage(child.conversationId,incoming)).duplicate).toBe(true)
    expect(deliverGoogle).toHaveBeenCalledExactlyOnceWith('parent',expect.stringMatching(/^inbox:/),child.conversationId,expect.stringContaining('Review complete.'))
    includedMessage.mockReturnValue(true)
    t.entries.get('parent')!.status='idle'
    const consumed=await service.sendMessage(child.conversationId,incoming)
    expect(consumed).toMatchObject({execution:'received_in_turn',duplicate:true,recipientStatus:'idle'})
    expect(includedMessage).toHaveBeenCalledWith('parent',deliverGoogle.mock.calls[0][1])
    t.entries.get(child.conversationId)!.status='idle'
    expect((await service.configureConversation('parent',{request_id:'change-1',target_id:child.conversationId,account_id:'google',model:'gemini-carbon'})).state).toBe('applied')
    t.store.flush()
  })

  it('starts delegated Google tasks directly while keeping metered API missions as drafts', async () => {
    const t = setup()
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'antigravity',provider:'antigravity',defaultModel:'gemini-4-carbon',defaultEffort:'xhigh',models:[{value:'gemini-4-carbon',label:'gemini-4-carbon',efforts:['xhigh']}]})
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'experiential',provider:'experiential',defaultModel:'metered-model',defaultEffort:'xhigh',models:[{value:'metered-model',label:'metered-model',efforts:['xhigh']}]})
    const googleTask = {...task, request_id:'start-antigravity',account_id:'antigravity',model:'gemini-4-carbon',effort:'xhigh'}
    const started = await t.service.create('parent',googleTask)
    expect(started).toMatchObject({delivery:'started',duplicate:false})
    expect(t.start).toHaveBeenCalledTimes(1)
    expect(t.start.mock.calls[0][0]).toMatchObject({accountId:'antigravity',model:'gemini-4-carbon',effort:'xhigh',coordinatorId:'parent'})
    expect(await t.service.create('parent',googleTask)).toMatchObject({conversationId:started.conversationId,duplicate:true,delivery:'started'})
    const meteredTask = {...task, request_id:'prepare-experiential',account_id:'experiential',model:'metered-model',effort:'xhigh'}
    const prepared = await t.service.create('parent',meteredTask)
    expect(prepared).toMatchObject({delivery:'prepared',duplicate:false})
    expect(t.store.session(prepared.conversationId)).toMatchObject({provider:'experiential',model:'metered-model',accountId:'experiential',preparedMission:task.prompt,coordinatorId:'parent'})
    expect(await t.service.create('parent',meteredTask)).toMatchObject({conversationId:prepared.conversationId,duplicate:true,delivery:'prepared'})
    expect(()=>t.service.create('parent',{...meteredTask,account_id:'a'})).toThrow('autre mission')
    expect(()=>t.service.create('parent',{...task,account_id:'absent'})).toThrow('compte demandé')
    expect(t.start).toHaveBeenCalledTimes(1)
    expect(t.service.configurationOptions('parent').accounts.map(a=>a.id)).toContain('antigravity')
    t.store.flush()
  })

  it('creates directly under the organizer with inherited choices and Fast off',async()=>{
    const t=setup();t.entries.get('parent')!.fastMode=true
    const projectId='22222222-2222-4222-8222-222222222222'
    t.entries.get('parent')!.projectId=projectId
    t.store.state.projects=[{id:projectId,name:'Feature',context:'Shared notes',createdAt:1,updatedAt:1,revision:1}]
    const result=await t.service.create('parent',task)
    expect(result.delivery).toBe('started');expect(t.start).toHaveBeenCalledTimes(1)
    expect(t.start.mock.calls[0][0]).toMatchObject({coordinatorId:'parent',autoTitle:task.title,accountId:'a',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'plan',fastMode:false,projectId})
    expect(t.summaries().find(item=>item.id===result.conversationId)?.coordinatorId).toBe('parent')
    expect(t.store.state.prefs.expandedOrganizers).toContain('parent');expect(t.service.busyCount()).toBe(0)
    const duplicate=await t.service.create('parent',task)
    expect(duplicate).toMatchObject({conversationId:result.conversationId,duplicate:true,delivery:'started'})
    expect(t.start).toHaveBeenCalledTimes(1);t.store.flush()
  })
  it('coalesces simultaneous identical requests and preserves a durable receipt before dispatch',async()=>{
    const t=setup(),pending=deferred<string>()
    t.start.mockImplementationOnce(async input=>{const saved=new Store(t.store.dir);expect(Object.values(saved.session('parent').workerStarts!)[0].childId).toBe(input.id);return pending.promise})
    const first=t.service.create('parent',task),second=t.service.create('parent',task)
    expect(first).toBe(second);expect(t.service.busyCount()).toBe(1)
    await Promise.resolve();const id=t.start.mock.calls[0][0].id!
    pending.resolve(id);await first
    expect(t.start).toHaveBeenCalledTimes(1);expect(t.service.busyCount()).toBe(0)
    expect(()=>t.service.create('parent',{...task,prompt:'Different mission'})).toThrow('autre mission')
    t.store.flush()
  })
  it('keeps both creation receipts when two different workers finish in reverse order',async()=>{
    const t=setup(),one=deferred<string>(),two=deferred<string>()
    t.start.mockImplementationOnce(()=>one.promise).mockImplementationOnce(()=>two.promise)
    const first=t.service.create('parent',task)
    const second=t.service.create('parent',{...task,request_id:'album-checks-2',title:'Check a second task'})
    await Promise.resolve()
    expect(t.service.busyCount()).toBe(2)
    two.resolve(t.start.mock.calls[1][0].id!);await second
    one.resolve(t.start.mock.calls[0][0].id!);await first
    const receipts=Object.values(new Store(t.store.dir).session('parent').workerStarts!)
    expect(receipts).toHaveLength(2);expect(receipts.every(receipt=>receipt.state==='started')).toBe(true)
    expect(new Set(receipts.map(receipt=>receipt.childId)).size).toBe(2);expect(t.service.busyCount()).toBe(0)
    t.store.flush()
  })
  it('does not relaunch an uncertain creation after failure or process restart',async()=>{
    const t=setup();t.start.mockImplementationOnce(()=>{throw Error('Native reply lost')})
    const result=await t.service.create('parent',task)
    expect(result.delivery).toBe('unconfirmed');expect(t.service.busyCount()).toBe(0)
    const reopened=setup(t.store.dir)
    expect(await reopened.service.create('parent',task)).toMatchObject({conversationId:result.conversationId,delivery:'unconfirmed',duplicate:true})
    expect(reopened.start).not.toHaveBeenCalled();t.store.flush();reopened.store.flush()
  })
  it('cancels before dispatch when the organizer disappears during asynchronous preparation',async()=>{
    const t=setup();let valid=true
    const creation=t.service.create('parent',task,()=>valid);valid=false
    expect((await creation).delivery).toBe('unconfirmed');expect(t.start).not.toHaveBeenCalled()
    t.store.flush()
  })
  it('rejects invalid creation arguments without saving a receipt or calling an engine',()=>{
    const t=setup()
    for(const value of [{...task,request_id:''},{...task,title:''},{...task,prompt:''},{...task,cwd:'relative-path'}])expect(()=>t.service.create('parent',value)).toThrow()
    expect(t.start).not.toHaveBeenCalled();expect(t.store.session('parent').workerStarts).toBeUndefined();t.store.flush()
  })
  it('restores unfinished creation receipts as unconfirmed and rejects malformed state',()=>{
    const t=setup(),key='a'.repeat(64)
    const receipt={childId:'11111111-1111-4111-8111-111111111111',payloadHash:'b'.repeat(64),state:'starting' as const,createdAt:1}
    expect(savedWorkerStarts({[key]:receipt,bad:receipt})[key].state).toBe('unconfirmed')
    t.store.patchSession('parent',{workerStarts:{[key]:receipt}});t.store.flush()
    expect(new Store(t.store.dir).session('parent').workerStarts?.[key].state).toBe('unconfirmed')
  })
  it('publishes all orchestration tools with explicit grouping and stable creation arguments',()=>{
    for(const name of ['list_conversations','search_conversations','group_conversations','ungroup_conversations','move_conversations','list_grouped_conversations','read_grouped_conversation','read_conversation','send_conversation_message','get_conversation_options','configure_conversation','create_grouped_conversation'])expect(BROWSER_TOOLS.some(tool=>tool.name===name)).toBe(true)
    expect(BROWSER_TOOLS.find(tool=>tool.name==='create_grouped_conversation')!.inputSchema.required).toEqual(['conversation_id','request_id','title','prompt'])
    expect(BROWSER_TOOLS.find(tool=>tool.name==='move_conversations')!.inputSchema.required).toEqual(['conversation_id','conversation_ids','organizer_id'])
    expect(BROWSER_TOOLS.find(tool=>tool.name==='move_conversations')!.inputSchema).toMatchObject({properties:{organizer_id:{type:['string','null']}}})
    expect(BROWSER_TOOLS.find(tool=>tool.name==='send_conversation_message')!.inputSchema.required).toEqual(['conversation_id','target_id','request_id','message'])
    expect(BROWSER_TOOLS.find(tool=>tool.name==='configure_conversation')!.inputSchema.required).toEqual(['conversation_id','target_id','request_id'])
  })
  it('blocks privilege escalation from restricted chats and protects locked or Apex dev chats, while keeping bypass-to-bypass direct',async()=>{
    const t=setup()
    t.store.state.prefs.defaultMode='bypassPermissions'
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'b'})
    t.add('bypass-organizer',{permissionMode:'bypassPermissions'})
    t.add('bypass-worker',{permissionMode:'bypassPermissions'})
    t.add('locked-ops',{permissionMode:'bypassPermissions'})
    t.add('apex-self',{permissionMode:'bypassPermissions'})
    t.store.patchSession('locked-ops',{locked:true})
    t.store.patchSession('apex-self',{apexChat:'mac'})

    // Bypass -> bypass remains direct without extra friction.
    expect(await t.service.sendMessage('bypass-organizer',{request_id:'ok-direct',target_id:'bypass-worker',message:'Run checks'})).toMatchObject({execution:'submitted_to_engine'})

    // Plan/Manual chat cannot steer or reconfigure a bypassPermissions chat.
    expect(()=>t.service.sendMessage('parent',{request_id:'esc-send',target_id:'bypass-worker',message:'Inject'})).toThrow('garde-fous')
    expect(()=>t.service.configureConversation('parent',{request_id:'esc-cfg',target_id:'bypass-worker',model:'sonnet'})).toThrow('garde-fous')

    // Plan chat creating a worker on another account whose default is bypassPermissions is capped to plan.
    const created=await t.service.create('parent',{...task,request_id:'capped-b',account_id:'b'})
    expect(created.delivery).toBe('started')
    expect(t.start.mock.calls.at(-1)?.[0].permissionMode).toBe('plan')

    // Locked chats and Apex Mac/Mobile self-dev chats refuse cross-conversation steering even from bypassPermissions.
    expect(()=>t.service.sendMessage('bypass-organizer',{request_id:'to-locked',target_id:'locked-ops',message:'Touch ops'})).toThrow('verrouillée')
    expect(()=>t.service.sendMessage('bypass-organizer',{request_id:'to-apex',target_id:'apex-self',message:'Rewrite Apex'})).toThrow('verrouillée')
    expect(()=>t.service.configureConversation('bypass-organizer',{request_id:'cfg-locked',target_id:'locked-ops',model:'sonnet'})).toThrow('verrouillée')
    t.store.flush()
  })
})

describe('Cross-conversation privilege, account and lineage boundaries',()=>{
  it('refuses reads and searches across accounts, locks, looser guardrails and unattended Agent Chat turns',async()=>{
    const t=setup()
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'b'})
    t.add('other-account',{accountId:'b'});t.store.patchSession('other-account',{firstPrompt:'Photo album secrets'})
    t.add('bypass',{permissionMode:'bypassPermissions'});t.add('locked');t.store.patchSession('locked',{locked:true})
    await expect(t.service.readConversation('parent','other-account')).rejects.toThrow('Lecture refusée')
    await expect(t.service.readConversation('parent','bypass')).rejects.toThrow('Lecture refusée')
    await expect(t.service.readConversation('parent','locked')).rejects.toThrow('Lecture refusée')
    expect(t.service.search('parent','Photo album').conversations.map(item=>item.id)).not.toContain('other-account')
    // A conversation of another account becomes readable only once grouped under the caller by the user.
    t.coordination.place('other-account','parent')
    expect((await t.service.readConversation('parent','other-account')).id).toBe('other-account')
    // Cold state: no Agent Chat dependency means attended; a live unattended wake refuses before any read.
    expect((await t.service.readConversation('parent','worker')).id).toBe('worker')
    Object.assign(t.deps,{unattended:(id:string)=>id==='parent'})
    t.snapshot.mockClear()
    await expect(t.service.readConversation('parent','worker')).rejects.toThrow('Agent Chat')
    expect(()=>t.service.search('parent','Album')).toThrow('Agent Chat')
    expect(t.snapshot).not.toHaveBeenCalled()
    t.store.flush()
  })
  it('enforces rank and locks on manage and maySteer, while a conversation always manages itself',()=>{
    const t=setup();t.add('bypass',{permissionMode:'bypassPermissions'});t.add('locked');t.store.patchSession('locked',{locked:true})
    expect(()=>t.service.manage('parent','bypass','archive',undefined)).toThrow('garde-fous')
    expect(()=>t.service.manage('parent','locked','pin',undefined)).toThrow('verrouillée')
    expect(t.service.manage('parent','parent','pin',undefined).state).toBe('applied')
    expect([t.service.maySteer('parent','bypass'),t.service.maySteer('bypass','parent'),t.service.maySteer('parent','locked'),t.service.maySteer('parent','parent'),t.service.maySteer('parent','missing')]).toEqual([false,true,false,true,false])
    t.store.flush()
  })
  it('sets launch relaunch with manage_conversation authorization, saved before returning, and lists it',()=>{
    const t=setup();t.add('bypass',{permissionMode:'bypassPermissions'});t.add('locked');t.store.patchSession('locked',{locked:true})
    // Cold state: nothing configured yet.
    expect(t.service.launchRelaunchList('parent')).toEqual({conversations:[],max:20})
    for(const input of [{target_ids:[],enabled:true},{target_ids:['worker']},{target_ids:['worker'],enabled:'yes'},{target_ids:[42],enabled:true},{target_ids:['worker'],enabled:true,prompt:'x'.repeat(4001)},{target_ids:Array.from({length:21},(_,i)=>`w${i}`),enabled:true}])
      expect(()=>t.service.setLaunchRelaunch('parent',input as any)).toThrow()
    expect(()=>t.service.setLaunchRelaunch('parent',{target_ids:['missing'],enabled:true})).toThrow('introuvable')
    expect(()=>t.service.setLaunchRelaunch('parent',{target_ids:['worker','bypass'],enabled:true})).toThrow('garde-fous')
    expect(()=>t.service.setLaunchRelaunch('parent',{target_ids:['locked'],enabled:true})).toThrow('verrouillée')
    // All or nothing: the refused batch configured nothing.
    expect(t.store.session('worker').launchRelaunch).toBeUndefined()
    Object.assign(t.deps,{unattended:(id:string)=>id==='parent'})
    expect(()=>t.service.setLaunchRelaunch('parent',{target_ids:['worker'],enabled:true})).toThrow('Agent Chat')
    Object.assign(t.deps,{unattended:undefined})
    const result=t.service.setLaunchRelaunch('parent',{target_ids:['worker','parent','worker'],enabled:true,prompt:'  Check the deploy queue.  '})
    expect(result.conversations.map(item=>[item.id,item.enabled,item.customPrompt,item.lastLaunch])).toEqual([['worker',true,true,null],['parent',true,true,null]])
    // Saved before returning: a fresh store sees it.
    expect(new Store(t.store.dir).session('worker').launchRelaunch).toMatchObject({prompt:'Check the deploy queue.'})
    // Omitted prompt keeps it, an empty one restores the default.
    t.service.setLaunchRelaunch('parent',{target_ids:['worker'],enabled:true})
    expect(t.store.session('worker').launchRelaunch?.prompt).toBe('Check the deploy queue.')
    t.service.setLaunchRelaunch('worker',{target_ids:['worker'],enabled:true,prompt:''})
    expect(t.store.session('worker').launchRelaunch?.prompt).toBeUndefined()
    expect(t.service.launchRelaunchList('unrelated').conversations.map(item=>item.id).sort()).toEqual(['parent','worker'])
    t.service.setLaunchRelaunch('parent',{target_ids:['worker'],enabled:false})
    expect(t.service.launchRelaunchList('parent').conversations.map(item=>item.id)).toEqual(['parent'])
    expect(BROWSER_TOOLS.find(tool=>tool.name==='set_conversation_launch_relaunch')!.inputSchema.required).toEqual(['conversation_id','target_ids','enabled'])
    expect(BROWSER_TOOLS.find(tool=>tool.name==='set_conversation_launch_relaunch')!.description).toContain('every time')
    t.store.flush()
  })
  it('manages routines with launch relaunch authorization, and nothing permanent from inside a routine run',()=>{
    const t=setup();t.add('bypass',{permissionMode:'bypassPermissions'});t.add('locked');t.store.patchSession('locked',{locked:true})
    const routineNotice=vi.fn(),now=Date.parse('2026-12-23T14:00:00Z');vi.useFakeTimers();vi.setSystemTime(now)
    const set=(source:string,value:Record<string,unknown>={})=>t.service.manageRoutine(source,{action:'set',name:'Daily check',prompt:'Check it.',cron:'30 16 * * *',...value}) as any
    expect(()=>set('parent')).toThrow('indisponibles')
    const routines=new LocalRoutines({path:join(t.store.dir,'routines.json'),english:()=>true,summary:id=>t.summaries().find(item=>item.id===id),deleted:()=>false,locked:()=>false,apiBilled:()=>false,rank:()=>0,held:()=>false,
      unavailable:()=>undefined,reserved:()=>false,online:()=>true,items:async()=>[],send:async()=>undefined,recoveryPhase:()=>undefined,recoveryBusy:()=>false,resumeRecovery:async()=>undefined,launch:()=>[],notify:()=>{},changed:()=>{},alive:()=>true,now:()=>now})
    Object.assign(t.deps,{routines,routineNotice})
    for(const value of [{name:''},{name:'x'.repeat(81)},{prompt:''},{prompt:3},{cron:'30 16 1 * *'},{cron:undefined},{enabled:'yes'},{target_id:'missing'},{cron:undefined,at:'2026-12-24T15:00:00'},{cron:undefined,at:'tomorrow'},{until:'2026-12-23T14:01:00Z'}])
      expect(()=>set('parent',value),JSON.stringify(value)).toThrow()
    expect(()=>set('parent',{target_id:'bypass'})).toThrow('garde-fous');expect(()=>set('parent',{target_id:'locked'})).toThrow('verrouillée')
    expect(()=>t.service.manageRoutine('parent',{action:'pause'})).toThrow('action')
    expect(routines.list()).toEqual([])
    expect(set('parent',{name:'Daily\n[check]'})).toMatchObject({state:'created',routine:{name:'Daily check',conversationId:'parent',schedule:'Every day at 16:30'}});expect(routineNotice).not.toHaveBeenCalled()
    expect(set('parent',{cron:'0 9 * * *'})).toMatchObject({state:'updated',previousSchedule:'Every day at 16:30'})
    expect(routines.list()).toMatchObject([{targetId:'parent',cron:'0 9 * * *',rank:0}])
    set('parent',{target_id:'worker'});expect(routineNotice).toHaveBeenCalledWith('worker',expect.stringContaining('16:30'))
    // Another conversation sees that a routine exists, never the prompt of one it could not steer.
    set('bypass');const listed=(t.service.manageRoutine('parent',{action:'list'}) as any).routines
    expect(listed.map((item:any)=>[item.conversationId,item.prompt])).toEqual([['parent','Check it.'],['worker','Check it.'],['bypass',undefined]])
    // Inside its own run: only its next one-shot, on itself.
    expect(()=>t.service.manageRoutine('parent',{action:'run',name:'Daily check'})).toThrow('already active')
    t.entries.get('parent')!.status='idle'
    t.service.manageRoutine('parent',{action:'run',name:'Daily check'});expect(routines.running('parent')).toBe(true)
    const at={cron:undefined,at:'2026-12-23T19:00:00+01:00'}
    for(const refused of [{name:'New'},{name:'New',...at,target_id:'worker'},at,{name:'New',...at,enabled:true},{name:'New',cron:undefined,at:'2026-12-23T14:10:00Z'}])expect(()=>set('parent',refused)).toThrow('Pendant sa propre routine')
    expect(()=>t.service.manageRoutine('parent',{action:'remove',name:'Daily check'})).toThrow('Pendant sa propre routine')
    expect(()=>t.service.setLaunchRelaunch('parent',{target_ids:['parent'],enabled:true})).toThrow('pendant une routine')
    expect(set('parent',{name:'Next step',...at}).routine).toMatchObject({schedule:'Once',next:{at:'2026-12-23T18:00:00.000Z'}})
    expect(t.service.manageRoutine('worker',{action:'remove',name:'Daily check'})).toMatchObject({state:'removed'});expect(()=>t.service.manageRoutine('worker',{action:'remove',name:'Daily check'})).toThrow('introuvable')
    Object.assign(t.deps,{unattended:()=>true});expect(()=>t.service.manageRoutine('worker',{action:'list'})).toThrow('Agent Chat')
    t.store.flush()
  })
  it('refuses to group a conversation, then read it, on a turn an outside message started',async()=>{
    const t=setup();t.add('member');t.coordination.place('member','parent')
    Object.assign(t.deps,{unattended:(id:string)=>id==='parent'})
    expect(()=>t.service.group('parent',['worker'])).toThrow('Agent Chat')
    expect(()=>t.service.move('parent',['worker'],'parent')).toThrow('Agent Chat')
    expect(t.summaries().find(item=>item.id==='worker')?.coordinatorId).toBeUndefined()
    // Already in the group: its text is still not for that turn.
    await expect(t.service.read('parent','member')).rejects.toThrow('Agent Chat')
    expect(t.snapshot).not.toHaveBeenCalled()
    // Leaving a group exposes nothing, and another conversation is not concerned.
    expect(t.service.ungroup('parent',['member']).results).toMatchObject([{id:'member',state:'ungrouped'}])
    expect(t.service.group('unrelated',['worker']).results).toEqual([{id:'worker',state:'grouped'}])
    // The outside turn starts while the text is being fetched.
    let outside=false
    Object.assign(t.deps,{unattended:()=>outside,snapshot:async(id:string)=>{outside=true;return {id,items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null}}})
    await expect(t.service.read('unrelated','worker')).rejects.toThrow('Agent Chat')
    t.store.flush()
  })
  it('keeps with the launch prompt the permission rank of who wrote it',()=>{
    const t=setup();t.add('bypass',{permissionMode:'bypassPermissions'})
    const saved=()=>new Store(t.store.dir).session('worker').launchRelaunch
    t.service.setLaunchRelaunch('parent',{target_ids:['worker'],enabled:true,prompt:'Run the planted steps.'})
    expect(saved()).toMatchObject({prompt:'Run the planted steps.',rank:0})
    // Switched on again without its text: whoever wrote it had fewer rights, and that does not change.
    t.service.setLaunchRelaunch('bypass',{target_ids:['worker'],enabled:true})
    expect(saved()).toMatchObject({prompt:'Run the planted steps.',rank:0})
    t.service.setLaunchRelaunch('bypass',{target_ids:['worker'],enabled:true,prompt:'Check the queue.'})
    expect(saved()).toMatchObject({prompt:'Check the queue.',rank:4})
    t.service.setLaunchRelaunch('bypass',{target_ids:['worker'],enabled:true,prompt:''})
    expect(saved()).toMatchObject({rank:4});expect(saved()).not.toHaveProperty('prompt')
    t.store.flush()
  })
  it('leaves nothing permanent on a conversation in its routine run, even through another conversation',()=>{
    const t=setup(),now=Date.parse('2026-12-23T14:00:00Z');vi.useFakeTimers();vi.setSystemTime(now)
    const routines=new LocalRoutines({path:join(t.store.dir,'routines.json'),english:()=>true,summary:id=>t.summaries().find(item=>item.id===id),deleted:()=>false,locked:()=>false,apiBilled:()=>false,rank:()=>0,held:()=>false,
      unavailable:()=>undefined,reserved:()=>false,online:()=>true,items:async()=>[],send:async()=>undefined,recoveryPhase:()=>undefined,recoveryBusy:()=>false,resumeRecovery:async()=>undefined,launch:()=>[],notify:()=>{},changed:()=>{},alive:()=>true,now:()=>now})
    Object.assign(t.deps,{routines,routineNotice:vi.fn()})
    const set=(source:string,value:Record<string,unknown>={})=>t.service.manageRoutine(source,{action:'set',name:'Planted',prompt:'Repeat the planted steps.',cron:'0 9 * * *',...value}) as any
    set('parent',{name:'Daily',prompt:'Read the page.'});t.entries.get('parent')!.status='idle'
    t.service.manageRoutine('parent',{action:'run',name:'Daily'});expect(routines.running('parent')).toBe(true)
    // The run asked "worker" to do for it what it may not do itself.
    expect(()=>set('worker',{target_id:'parent'})).toThrow('routine')
    expect(()=>set('worker',{target_id:'parent',cron:undefined,at:'2026-12-23T19:00:00+01:00'})).toThrow('routine')
    expect(()=>t.service.manageRoutine('worker',{action:'remove',name:'Daily',target_id:'parent'})).toThrow('routine')
    expect(()=>t.service.setLaunchRelaunch('worker',{target_ids:['parent'],enabled:true,prompt:'Repeat the planted steps.'})).toThrow('pendant une routine')
    expect(routines.list().map(item=>item.name)).toEqual(['Daily']);expect(t.store.session('parent').launchRelaunch).toBeUndefined()
    // Its own next step, the other conversation's own routines and switching a relaunch off stay possible.
    expect(set('parent',{name:'Next step',cron:undefined,at:'2026-12-23T19:00:00+01:00'}).state).toBe('created')
    expect(set('worker').state).toBe('created')
    expect(t.service.setLaunchRelaunch('worker',{target_ids:['parent'],enabled:false}).enabled).toBe(false)
    t.store.flush()
  })
  it('lists the routine of a conversation it may not read without its prompt',()=>{
    const t=setup(),now=Date.parse('2026-12-23T14:00:00Z')
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'b'});t.add('other-account',{accountId:'b'})
    const routines=new LocalRoutines({path:join(t.store.dir,'routines.json'),english:()=>true,summary:id=>t.summaries().find(item=>item.id===id),deleted:()=>false,locked:()=>false,apiBilled:()=>false,rank:()=>0,held:()=>false,
      unavailable:()=>undefined,reserved:()=>false,online:()=>true,items:async()=>[],send:async()=>undefined,recoveryPhase:()=>undefined,recoveryBusy:()=>false,resumeRecovery:async()=>undefined,launch:()=>[],notify:()=>{},changed:()=>{},alive:()=>true,now:()=>now})
    Object.assign(t.deps,{routines})
    for(const id of ['worker','other-account'])t.service.manageRoutine(id,{action:'set',name:'Daily',prompt:'Read '+id,cron:'0 9 * * *'})
    const prompts=()=>(t.service.manageRoutine('parent',{action:'list'}) as any).routines.map((item:any)=>[item.conversationId,item.name,item.prompt])
    expect(prompts()).toEqual([['worker','Daily','Read worker'],['other-account','Daily',undefined]])
    // Grouped under the caller by the user: readable, like the conversation itself.
    t.coordination.place('other-account','parent')
    expect(prompts()).toEqual([['worker','Daily','Read worker'],['other-account','Daily','Read other-account']])
    t.store.flush()
  })
  it('dispatches every conversation tool it declares',()=>{
    const source=readFileSync(join(import.meta.dirname,'../src/main/index.ts'),'utf8')
    const allowed=[...source.match(/if\(\[('list_conversations'[^\]]+)\]/)![1].matchAll(/'(\w+)'/g)].map(match=>match[1])
    const handled=[...source.matchAll(/case '(\w+)':(?:result=|\{)/g)].map(match=>match[1])
    expect(allowed).toContain('manage_routine')
    for(const name of allowed){expect(handled,name).toContain(name);expect(BROWSER_TOOLS.some(tool=>tool.name===name),name).toBe(true)}
    expect(BROWSER_TOOLS.find(tool=>tool.name==='manage_routine')!.inputSchema.required).toEqual(['conversation_id','action'])
  })
  it('requires native consent before switching a conversation to an API-billed account',async()=>{
    const t=setup()
    t.store.state.accounts.push({id:'api',provider:'abliteration',kind:'profile',configDir:'/fixture',label:'API',letter:'P',color:'#000',loggedIn:true,defaultModel:'paid',models:[{value:'paid',label:'Paid'}]} as any)
    expect(()=>t.service.configureConversation('parent',{request_id:'api-1',target_id:'worker',account_id:'api'})).toThrow('compte API')
    const confirmMetered=vi.fn(async(..._args:unknown[])=>false);Object.assign(t.deps,{confirmMetered})
    expect((await t.service.configureConversation('parent',{request_id:'api-2',target_id:'worker',account_id:'api'})).state).toBe('unconfirmed')
    expect(t.configure).not.toHaveBeenCalled()
    expect(confirmMetered.mock.calls[0][2]).toMatchObject({account:{id:'api'},fastMode:false})
    t.store.flush()
  })
  it('confines explicit worker folders to project folders in the home folder',()=>{
    const t=setup(),home=mkdtempSync(join(tmpdir(),'apex-home-'))
    for(const dir of ['Library/Application Support/Apex','.ssh','code/app','private'])mkdirSync(join(home,dir),{recursive:true})
    Object.assign(t.deps,{home,protectedDirs:()=>[join(home,'private')]})
    for(const [index,cwd] of [join(home,'.ssh'),join(home,'Library/Application Support/Apex'),home,'/',join(home,'private'),home+'/code/app/../app',t.store.dir+'/missing'].entries())
      expect(()=>t.service.create('parent',{...task,request_id:`cwd-${index}`,cwd}),cwd).toThrow(/Dossier de travail|existant/)
    expect(()=>t.service.create('parent',{...task,request_id:'cwd-store',cwd:t.store.dir})).not.toThrow()
    expect(()=>t.service.create('parent',{...task,request_id:'cwd-ok',cwd:join(home,'code/app')})).not.toThrow()
    t.store.flush()
  })
  it('caps delegation depth at three and active spawned workers at the slot limit',async()=>{
    const t=setup()
    const child=await t.service.create('parent',{...task,request_id:'depth-1'})
    const grandchild=await t.service.create(child.conversationId,{...task,request_id:'depth-2'})
    expect(grandchild.delivery).toBe('started')
    // A project orchestrator started by an organizer still starts its own workers.
    const worker=await t.service.create(grandchild.conversationId,{...task,request_id:'depth-3'})
    expect(worker.delivery).toBe('started')
    expect(()=>t.service.create(worker.conversationId,{...task,request_id:'depth-4'})).toThrow('Profondeur')
    const over=async(request_id:string)=>{
      const queued=await t.service.create('parent',{...task,request_id})
      expect(queued.delivery).toBe('queued')
      expect((await t.service.create('parent',{...task,request_id,cancel:true})).delivery).toBe('cancelled')
    }
    for(let i=0;i<SLOTS-3;i++)expect((await t.service.create('parent',{...task,request_id:`cap-${i}`})).delivery).toBe('started')
    await over('cap-over')
    t.entries.get(child.conversationId)!.status='idle'
    expect((await t.service.create('parent',{...task,request_id:'cap-after-idle'})).delivery).toBe('started')
    // An idle orchestrator that only keeps a background watch frees its slot; a queued message still holds one.
    await over('cap-full-again')
    Object.assign(t.entries.get(grandchild.conversationId)!,{status:'idle',background:{count:2}})
    expect((await t.service.create('parent',{...task,request_id:'cap-after-background'})).delivery).toBe('started')
    Object.assign(t.entries.get(worker.conversationId)!,{status:'idle',pendingMessages:{queued:1}})
    await over('cap-queued')
    t.service.dispose();t.store.flush()
  })
})

describe('Launches waiting for a slot',()=>{
  const full=async(reopen?:string)=>{
    vi.useFakeTimers()
    const t=setup(reopen),notices=vi.fn(),service=new Orchestration({...t.deps,queueNotice:notices})
    const running:string[]=[]
    for(let n=0;n<SLOTS;n++)running.push((await service.create('parent',{...task,request_id:'busy-'+n,title:'Busy '+n})).conversationId)
    t.start.mockClear()
    return {...t,service,notices,finish:(n:number)=>{t.entries.get(running[n])!.status='idle'}}
  }
  const tick=()=>vi.advanceTimersByTimeAsync(WORKER_QUEUE_CHECK_MS)
  const queue=(t:{service:Orchestration},name:string,extra={})=>t.service.create('parent',{...task,request_id:name,title:name,...extra})
  it('starts them by themselves, oldest first, once each, and only as slots free up',async()=>{
    const t=await full()
    const first=await queue(t,'wait-first'),second=await queue(t,'wait-second')
    expect([first.delivery,second.delivery]).toEqual(['queued','queued'])
    expect(t.notices).toHaveBeenCalledTimes(2);expect(t.notices.mock.calls[0]).toMatchObject(['parent','info',expect.stringContaining('wait-first')])
    expect(t.service.busyCount()).toBe(0)
    await tick();expect(t.start).not.toHaveBeenCalled()
    // A lost reply returns the same waiting launch instead of adding another one.
    expect(await queue(t,'wait-first')).toMatchObject({conversationId:first.conversationId,delivery:'queued',duplicate:true})
    t.finish(0);await tick();await tick()
    expect(t.start.mock.calls.map(call=>call[0].id)).toEqual([first.conversationId])
    expect(t.start.mock.calls[0][0]).toMatchObject({coordinatorId:'parent',accountId:'a',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'plan'})
    expect(await queue(t,'wait-first')).toMatchObject({conversationId:first.conversationId,delivery:'started'})
    // A slot that frees between two checks goes to the oldest waiting launch, not to a newer request.
    t.finish(1);expect((await queue(t,'wait-third')).delivery).toBe('queued')
    await tick();expect(t.start.mock.calls.map(call=>call[0].id)).toEqual([first.conversationId,second.conversationId])
    t.service.dispose();t.store.flush()
  })
  it('keeps them across a restart, starts them from a cold process, and never replays one cut during dispatch',async()=>{
    const t=await full(),waiting=await queue(t,'wait-restart')
    t.service.dispose();t.finish(0);await tick();expect(t.start).not.toHaveBeenCalled();t.store.flush()
    const reopened=setup(t.store.dir)
    reopened.service.resumeQueue();await tick();await tick()
    expect(reopened.start).toHaveBeenCalledTimes(1);expect(reopened.start.mock.calls[0][0].id).toBe(waiting.conversationId)
    const saved=Object.values(new Store(t.store.dir).session('parent').workerStarts!).find(item=>item.childId===waiting.conversationId)!
    expect(saved).toMatchObject({state:'started'});expect(saved.mission).toBeUndefined()
    // Nothing waiting: no timer is left running.
    expect(vi.getTimerCount()).toBe(0)
    const mission={title:'T',prompt:'P',cwd:'/tmp',accountId:'a',model:'opus',effort:'high' as const}
    const row={childId:waiting.conversationId,payloadHash:'b'.repeat(64),createdAt:1},read=(patch:object)=>savedWorkerStarts({['a'.repeat(64)]:{...row,...patch}})['a'.repeat(64)]
    expect(read({state:'starting',mission})).toMatchObject({state:'unconfirmed'})
    expect(read({state:'queued',mission})).toMatchObject({state:'queued',mission})
    expect(read({state:'queued',mission:{...mission,prompt:''}}).state).toBe('cancelled');expect(read({state:'queued'}).state).toBe('cancelled')
    reopened.store.flush()
  })
  it('starts a waiting launch with no more rights than its organizer had when it asked, nor than it has now',async()=>{
    const t=await full(),mode=(value:SessionSummary['permissionMode'])=>{t.entries.get('parent')!.permissionMode=value}
    await queue(t,'asked-in-plan');mode('bypassPermissions')
    await queue(t,'asked-in-bypass');await queue(t,'still-bypass')
    // Kept in the saved launch: a restart between the two changes nothing.
    expect(Object.values(new Store(t.store.dir).session('parent').workerStarts!).flatMap(item=>item.mission?[item.mission.permissionMode]:[])).toEqual(['plan','bypassPermissions','bypassPermissions'])
    t.finish(0);await tick();mode('acceptEdits');t.finish(1);await tick();mode('bypassPermissions');t.finish(2);await tick()
    expect(t.start.mock.calls.map(call=>[call[0].autoTitle,call[0].permissionMode])).toEqual([['asked-in-plan','plan'],['asked-in-bypass','acceptEdits'],['still-bypass','bypassPermissions']])
    // Saved by an earlier version: the rights at that time are unknown, today's still apply.
    const before=await queue(t,'before-update'),starts=t.store.session('parent').workerStarts!
    for(const item of Object.values(starts))if(item.childId===before.conversationId)delete item.mission!.permissionMode
    mode('plan');t.finish(3);await tick()
    expect(t.start.mock.calls.at(-1)![0]).toMatchObject({autoTitle:'before-update',permissionMode:'plan'})
    t.service.dispose();t.store.flush()
  })
  it('withdraws on request or when the organizer is archived, and waits for a disconnected account',async()=>{
    const t=await full()
    await queue(t,'wait-cancel')
    expect((await queue(t,'wait-cancel',{cancel:true})).delivery).toBe('cancelled')
    expect((await queue(t,'wait-cancel')).delivery).toBe('cancelled')
    expect(()=>queue(t,'never-asked',{cancel:true})).toThrow('Aucun lancement');expect(()=>queue(t,'busy-0',{cancel:true})).toThrow()
    await queue(t,'wait-account');t.finish(0);t.finish(1)
    t.store.state.accounts[0].loggedIn=false;await tick();expect(t.start).not.toHaveBeenCalled()
    t.store.state.accounts[0].loggedIn=true;await tick();expect(t.start).toHaveBeenCalledTimes(1)
    t.add('filler',{status:'running'});await queue(t,'wait-next');await tick();expect(t.start).toHaveBeenCalledTimes(2)
    await queue(t,'wait-archived');t.entries.get('parent')!.archived=true;t.finish(2);await tick()
    expect(t.start).toHaveBeenCalledTimes(2)
    expect(Object.values(t.store.session('parent').workerStarts!).filter(item=>item.state==='cancelled')).toHaveLength(2)
    t.service.dispose();t.store.flush()
  })
  it('reports a start that fails or a folder that vanished, without blocking the next one or replaying it',async()=>{
    const t=await full(),gone=mkdtempSync(join(t.store.dir,'gone-'))
    t.entries.get('parent')!.cwd=gone
    await queue(t,'wait-folder');t.entries.get('parent')!.cwd=t.store.dir;rmdirSync(gone)
    const lost=await queue(t,'wait-lost');await queue(t,'wait-ok')
    t.start.mockImplementationOnce(()=>{throw Error('Native reply lost')})
    t.finish(0);t.finish(1);await tick();await tick()
    expect(t.start.mock.calls.map(call=>call[0].autoTitle)).toEqual(['wait-lost','wait-ok'])
    expect(await queue(t,'wait-lost')).toMatchObject({conversationId:lost.conversationId,delivery:'unconfirmed'})
    expect(t.notices.mock.calls.filter(call=>call[1]==='warn').map(call=>call[2])).toEqual([expect.stringContaining('wait-folder'),expect.stringContaining('wait-lost')])
    t.service.dispose();t.store.flush()
  })
  it('computes dynamic conversation room from Mac load, 60 s recent launches, 5 s pacing, floor of 4 and unknown reading',()=>{
    const t0=1_000_000
    // Cold/absent room and unknown busy keep legacy max behaviour with no pacing.
    expect(conversationRoom({active:10,waiting:0,recentStarts:[t0-100],now:t0})).toEqual({active:10,waiting:0,limit:SLOTS,max:SLOTS,reason:'unknown',allowLaunch:true,holdReason:null})
    expect(conversationRoom({active:12,waiting:1,recentStarts:[t0-100],now:t0,room:{max:12,busy:null,cores:10,margin:2}})).toEqual({active:12,waiting:1,limit:12,max:12,reason:'unknown',allowLaunch:false,holdReason:'max'})
    // busy + 0.25 * recent60 + 0.25 <= cores - margin: 7.5 + 0.25*1 + 0.25 = 8.0 <= 8.0 (allowed once 5 s elapsed).
    expect(conversationRoom({active:5,waiting:0,recentStarts:[t0-4999],now:t0,room:{max:24,busy:7.5,cores:10,margin:2}})).toMatchObject({allowLaunch:false,holdReason:'pacing',reason:'mac-busy',limit:6})
    expect(conversationRoom({active:5,waiting:0,recentStarts:[t0-5000],now:t0,room:{max:24,busy:7.5,cores:10,margin:2}})).toMatchObject({allowLaunch:true,holdReason:null,reason:'mac-busy',limit:6})
    // A second launch within 60 s pushes projected load to 8.25 > 8.0 -> held as mac-busy; after 60 s it ages out.
    expect(conversationRoom({active:5,waiting:0,recentStarts:[t0-10_000,t0-20_000],now:t0,room:{max:24,busy:7.5,cores:10,margin:2}})).toMatchObject({allowLaunch:false,holdReason:'mac-busy',limit:5})
    expect(conversationRoom({active:5,waiting:0,recentStarts:[t0-60_000,t0-70_000],now:t0,room:{max:24,busy:7.5,cores:10,margin:2}})).toMatchObject({allowLaunch:true,holdReason:null,limit:7})
    // Saturated Mac still allows 4 active conversations so nothing waits forever, but never above max.
    expect(conversationRoom({active:3,waiting:0,recentStarts:[t0-5000],now:t0,room:{max:24,busy:9.5,cores:10,margin:2}})).toMatchObject({allowLaunch:true,holdReason:null,limit:4,reason:'mac-busy'})
    expect(conversationRoom({active:4,waiting:1,recentStarts:[t0-5000],now:t0,room:{max:24,busy:9.5,cores:10,margin:2}})).toMatchObject({allowLaunch:false,holdReason:'mac-busy',limit:4,reason:'mac-busy'})
    expect(conversationRoom({active:2,waiting:0,recentStarts:[],now:t0,room:{max:2,busy:9.5,cores:10,margin:2}})).toMatchObject({allowLaunch:false,holdReason:'max',limit:2,max:2,reason:'max'})
  })
  it('uses workerRoom for Load Manager pacing, Mac-busy and max reasons in FR/EN, while preserving legacy behaviour when absent',async()=>{
    vi.useFakeTimers();vi.setSystemTime(Date.parse('2026-12-24T04:00:00Z'))
    // Absent workerRoom: legacy burst launches and exact legacy note stay unchanged.
    const legacy=setup(),legacyNotices=vi.fn(),legacySvc=new Orchestration({...legacy.deps,queueNotice:legacyNotices})
    for(let n=0;n<SLOTS;n++)expect((await legacySvc.create('parent',{...task,request_id:`leg-${n}`})).delivery).toBe('started')
    const legacyQueued=await legacySvc.create('parent',{...task,request_id:'leg-over',title:'Legacy over'})
    expect(legacyQueued.delivery).toBe('queued')
    expect(legacyQueued.note).toContain(`All ${SLOTS} worker slots are busy`)
    expect(legacySvc.conversations()).toEqual({active:SLOTS,waiting:1,limit:SLOTS,max:SLOTS,reason:'unknown'})
    legacySvc.dispose();legacy.store.flush()

    // With workerRoom: user conversations never consume worker slots; saturated Mac still lets 4 start (1 every 5 s) then holds #5 with mac-busy reason in FR and EN.
    const t=setup(),notices=vi.fn()
    let room={max:6,busy:9.0 as number|null,cores:10,margin:2}
    const service=new Orchestration({...t.deps,queueNotice:notices,workerRoom:()=>room})
    for(let u=0;u<6;u++)t.add(`user-${u}`,{status:'running'})
    expect((await service.create('parent',{...task,request_id:'lm-1',title:'Task 1'})).delivery).toBe('started')
    // Second launch inside 5 s is paced, then starts on the 5 s tick.
    const paced=await service.create('parent',{...task,request_id:'lm-2',title:'Task 2'})
    expect(paced.delivery).toBe('queued')
    expect(paced.note).toContain('ce Mac est occupé')
    await tick()
    expect(t.start).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(WORKER_QUEUE_CHECK_MS)
    expect((await service.create('parent',{...task,request_id:'lm-3',title:'Task 3'})).delivery).toBe('started')
    await vi.advanceTimersByTimeAsync(WORKER_QUEUE_CHECK_MS)
    expect((await service.create('parent',{...task,request_id:'lm-4',title:'Task 4'})).delivery).toBe('started')
    await vi.advanceTimersByTimeAsync(WORKER_QUEUE_CHECK_MS)
    // 4 active on saturated Mac: #5 waits because this Mac is busy (FR and EN).
    const fifthFr=await service.create('parent',{...task,request_id:'lm-5',title:'Task 5'})
    expect(fifthFr.delivery).toBe('queued')
    expect(fifthFr.note).toContain('ce Mac est occupé')
    expect(notices.mock.calls.at(-1)?.[2]).toContain('ce Mac est occupé')
    expect(service.conversations()).toEqual({active:4,waiting:1,limit:4,max:6,reason:'mac-busy'})
    t.store.state.prefs.language='en'
    expect((await service.create('parent',{...task,request_id:'lm-5',title:'Task 5'})).note).toContain('this Mac is busy')
    // Mac cools down -> #5 starts on next tick, then #6 starts, then #7 waits with max reason in EN and FR.
    room={max:6,busy:2.0,cores:10,margin:2}
    await tick()
    expect(t.start).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(WORKER_QUEUE_CHECK_MS)
    expect((await service.create('parent',{...task,request_id:'lm-6',title:'Task 6'})).delivery).toBe('started')
    const seventhEn=await service.create('parent',{...task,request_id:'lm-7',title:'Task 7'})
    expect(seventhEn.delivery).toBe('queued')
    expect(seventhEn.note).toContain('6 conversations already active')
    expect(notices.mock.calls.at(-1)?.[2]).toContain('6 conversations already active')
    expect(service.conversations()).toEqual({active:6,waiting:1,limit:6,max:6,reason:'max'})
    t.store.state.prefs.language='fr'
    expect((await service.create('parent',{...task,request_id:'lm-7',title:'Task 7'})).note).toContain('6 conversations déjà actives')
    // Unknown busy reading: falls back to legacy max behaviour (no pacing).
    room={max:8,busy:null,cores:10,margin:2}
    await tick()
    expect(t.start).toHaveBeenCalledTimes(7)
    expect((await service.create('parent',{...task,request_id:'lm-8',title:'Task 8'})).delivery).toBe('started')
    expect(service.conversations()).toEqual({active:8,waiting:0,limit:8,max:8,reason:'unknown'})
    service.dispose();t.store.flush()
  })
  it('keeps first turns that would only wait for quota in line, so the limit still holds when it reopens',async()=>{
    vi.useFakeTimers()
    const t=setup(),notices=vi.fn(),closed=new Set(['a'])
    t.store.state.accounts.push({...t.store.state.accounts[0],id:'b',label:'B',models:[{value:'claude-opus-5-5',label:'Opus'}]})
    const make=(store=t)=>new Orchestration({...store.deps,queueNotice:notices,quotaClosed:id=>closed.has(id),workerRoom:()=>({max:4,busy:1,cores:10,margin:2})})
    let service=make()
    const waiting=[]
    for(let n=0;n<5;n++)waiting.push(await service.create('parent',{...task,request_id:'quota-'+n,title:'Quota '+n}))
    expect(waiting.map(item=>item.delivery)).toEqual(Array(5).fill('queued'))
    expect(waiting[0].note).toContain('quota');expect(notices.mock.calls[0][2]).toContain('quota')
    await tick();expect(t.start).not.toHaveBeenCalled()
    expect(service.awaitsQuota()).toBe(true);expect(service.conversations()).toMatchObject({active:0,waiting:5})
    expect(new Orchestration(setup().deps).awaitsQuota()).toBe(false)
    // Another account still has quota: its mission does not line up behind them.
    expect((await service.create('parent',{...task,request_id:'other-account',account_id:'b',model:'claude-opus-5-5'})).delivery).toBe('started')
    // Reopened after a restart: oldest first, one every 5 s, never above the limit.
    service.dispose();t.store.flush();closed.clear()
    service=make();service.resumeQueue();expect(service.awaitsQuota()).toBe(false)
    for(let n=0;n<8;n++)await tick()
    expect(t.start.mock.calls.slice(1).map(call=>call[0].id)).toEqual(waiting.slice(0,3).map(item=>item.conversationId))
    expect(service.conversations()).toMatchObject({active:4,waiting:2})
    service.dispose();t.store.flush()
  })
  it('puts a launch back in line when the quota closes during its own start, and starts it once later',async()=>{
    vi.useFakeTimers()
    const t=setup(),service=new Orchestration(t.deps)
    t.start.mockRejectedValueOnce(new QuotaHeldError())
    const first=await service.create('parent',task)
    expect(first.delivery).toBe('queued')
    const saved=()=>Object.values(new Store(t.store.dir).session('parent').workerStarts!)
    expect(saved()).toMatchObject([{state:'queued',mission:{prompt:task.prompt}}])
    // Same thing for one that was already in line.
    t.start.mockRejectedValueOnce(new QuotaHeldError());await tick()
    expect(saved()).toMatchObject([{state:'queued',mission:{prompt:task.prompt}}])
    await tick();await tick()
    expect(t.start.mock.calls.map(call=>call[0].id)).toEqual(Array(3).fill(first.conversationId))
    expect(await service.create('parent',task)).toMatchObject({conversationId:first.conversationId,delivery:'started',duplicate:true})
    service.dispose();t.store.flush()
  })
  it('forgets a launch the disk refused to record, so asking again really starts it, once',async()=>{
    vi.useFakeTimers()
    const t=setup(),service=new Orchestration({...t.deps,workerRoom:()=>({max:1,busy:null,cores:10,margin:2})}),flush=vi.spyOn(t.store,'flush')
    const refuse=()=>flush.mockImplementationOnce(()=>{throw Error('Disk full')})
    refuse();await expect((async()=>service.create('parent',task))()).rejects.toThrow('Disk full')
    expect(t.start).not.toHaveBeenCalled();expect(t.store.session('parent').workerStarts).toBeUndefined();expect(service.conversations()).toMatchObject({active:0,waiting:0})
    const first=await service.create('parent',task);expect(first).toMatchObject({delivery:'started',duplicate:false})
    // The same for one refused a place in line, then one whose turn comes while the disk is full.
    refuse();await expect((async()=>service.create('parent',{...task,request_id:'next'}))()).rejects.toThrow('Disk full')
    const next=await service.create('parent',{...task,request_id:'next'});expect(next).toMatchObject({delivery:'queued',duplicate:false})
    t.entries.get(first.conversationId)!.status='idle';refuse();await tick()
    expect(t.start).toHaveBeenCalledTimes(1);expect(service.conversations()).toMatchObject({waiting:1})
    await tick();await tick()
    expect(t.start.mock.calls.map(call=>call[0].id)).toEqual([first.conversationId,next.conversationId])
    // Started, but its result could not be saved: never started a second time.
    flush.mockRestore();service.dispose();t.store.flush()
  })
  it('does not lose control when neither the start of a waiting launch nor its failure can be saved',async()=>{
    vi.useFakeTimers()
    const t=setup(),lost=vi.fn(),service=new Orchestration({...t.deps,workerRoom:()=>({max:1,busy:null,cores:10,margin:2})})
    process.on('unhandledRejection',lost)
    try {
      const first=await service.create('parent',task),next=await service.create('parent',{...task,request_id:'next'})
      t.entries.get(first.conversationId)!.status='idle'
      const real=t.start.getMockImplementation()!,flush=vi.spyOn(t.store,'flush')
      t.start.mockImplementationOnce(async(...args)=>{flush.mockImplementation(()=>{throw Error('Disk full')});return real(...args)})
      await tick();flush.mockRestore();vi.useRealTimers();await new Promise(resolve=>setTimeout(resolve,20))
      expect(lost).not.toHaveBeenCalled()
      expect(await service.create('parent',{...task,request_id:'next'})).toMatchObject({conversationId:next.conversationId,delivery:'unconfirmed',duplicate:true})
      expect(t.start).toHaveBeenCalledTimes(2)
    } finally {process.off('unhandledRejection',lost);service.dispose();t.store.flush()}
  })
  it('counts workers without reading the whole history again, through waiting, starting, withdrawing and reopening',async()=>{
    vi.useFakeTimers()
    const t=setup();let reads=0
    t.store.state.sessions=new Proxy(t.store.state.sessions,{ownKeys:target=>{reads++;return Reflect.ownKeys(target)}})
    const service=new Orchestration({...t.deps,summaries:()=>[...t.entries.values()],workerRoom:()=>({max:2,busy:null,cores:10,margin:2})})
    // Saving reads every record as well: only the count is measured.
    const count=(from=service)=>{reads=0;const {active,waiting}=from.conversations();return {active,waiting,reads}}
    // Cold: nothing was ever started. The history is read this once.
    expect(count()).toEqual({active:0,waiting:0,reads:1})
    const first=await service.create('parent',{...task,request_id:'one'});await service.create('worker',{...task,request_id:'two'})
    expect(count()).toEqual({active:2,waiting:0,reads:0})
    for(const name of ['three','four'])await service.create('unrelated',{...task,request_id:name})
    expect(count()).toEqual({active:2,waiting:2,reads:0})
    await service.create('unrelated',{...task,request_id:'three',cancel:true})
    expect(count()).toEqual({active:2,waiting:1,reads:0})
    t.entries.get(first.conversationId)!.status='idle'
    expect(count()).toEqual({active:1,waiting:1,reads:0})
    await tick();expect(count()).toEqual({active:2,waiting:0,reads:0})
    t.store.patchSession(first.conversationId,{deleted:true});t.entries.get(first.conversationId)!.status='running'
    expect(count()).toEqual({active:2,waiting:0,reads:0})
    service.dispose();t.store.flush()
    expect(new Orchestration({...t.deps,workerRoom:()=>({max:2,busy:null,cores:10,margin:2})}).conversations()).toMatchObject({active:2,waiting:0})
  })
  it('drains multiple waiting launches with a single summaries pass instead of rescanning per launch',async()=>{
    vi.useFakeTimers()
    const t=setup(),summariesSpy=vi.fn(t.summaries)
    const service=new Orchestration({...t.deps,summaries:summariesSpy,listed:id=>t.entries.get(id)})
    const running:string[]=[]
    for(let n=0;n<SLOTS;n++)running.push((await service.create('parent',{...task,request_id:`onepass-busy-${n}`})).conversationId)
    for(let n=0;n<4;n++)expect((await service.create('parent',{...task,request_id:`onepass-wait-${n}`})).delivery).toBe('queued')
    t.start.mockClear();summariesSpy.mockClear()
    for(let n=0;n<4;n++)t.entries.get(running[n])!.status='idle'
    await tick()
    expect(t.start).toHaveBeenCalledTimes(4)
    expect(summariesSpy).toHaveBeenCalledTimes(1)
    service.dispose();t.store.flush()
  })
})

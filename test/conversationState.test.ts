import {describe,expect,it,vi} from 'vitest'
import {ConversationLoads,applyConversationEvent,emptyConversation,mergeConversationSnapshot} from '../src/renderer/src/conversationState'
import type {ConversationSnapshot,Item,SessionEvent} from '../src/shared/types'

const snapshot=(patch:Partial<ConversationSnapshot>={}):ConversationSnapshot=>({id:'thread',items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null,...patch})
function deferred<T>() {let resolve!:(value:T)=>void;let reject!:(error:Error)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject}}

describe('Conversation snapshot reconciliation',()=>{
  it('restores a suggested reply on opening, unless it stopped applying meanwhile',()=>{
    expect(mergeConversationSnapshot(snapshot(),undefined,[]).view.suggestion).toBeUndefined()
    const open=(events:Parameters<typeof mergeConversationSnapshot>[2])=>mergeConversationSnapshot(snapshot({eventSequence:3,suggestion:'run the tests'}),undefined,events).view.suggestion
    expect(open([{sequence:2,event:{type:'suggestion',text:null}}])).toBe('run the tests')
    expect(open([{sequence:4,event:{type:'suggestion',text:null}}])).toBeUndefined()
  })
  it('keeps later status, draft, permissions and background while ignoring covered events',()=>{
    const request={requestId:'approval',toolName:'Bash',input:{command:'test'}}
    const result=mergeConversationSnapshot(snapshot({eventSequence:10,draft:'Native draft',status:'running'}),undefined,[
      {sequence:8,event:{type:'draft',text:'Older draft',thinking:true}},
      {sequence:9,event:{type:'status',status:'starting'}},
      {sequence:11,event:{type:'permission',request}},
      {sequence:12,event:{type:'status',status:'waiting'}},
      {sequence:13,event:{type:'draft',text:'New streamed draft',thinking:true}},
      {sequence:14,event:{type:'background',state:{count:2,tasks:[],lastSignalAt:123}}}
    ])
    expect(result).toMatchObject({status:'waiting',background:{count:2},view:{draft:'New streamed draft',thinking:true,pending:[request],loaded:true,loading:false}})
  })
  it('does not resurrect a cleared permission or a draft after turn completion',()=>{
    const request={requestId:'approval',toolName:'Bash',input:{}}
    const result=mergeConversationSnapshot(snapshot({eventSequence:3,pending:[request],draft:'Before completion',thinking:true}),undefined,[
      {sequence:4,event:{type:'permission-cleared',requestId:'approval'}},
      {sequence:5,event:{type:'turn-done',isError:false}},
      {sequence:6,event:{type:'status',status:'idle'}}
    ])
    expect(result.view).toMatchObject({pending:[],draft:null,thinking:false})
    expect(result.status).toBe('idle')
  })
  it('preserves final text and completed tools against older partial patches without kind',()=>{
    const items:Item[]=[{id:'answer',kind:'text',text:'Complete answer',phase:'final'},{id:'tool',kind:'tool',name:'Read',input:{},done:true,result:'Done'}]
    const result=mergeConversationSnapshot(snapshot({items,eventSequence:10}),undefined,[
      {sequence:8,event:{type:'items',patches:[{id:'answer',text:'Complete',phase:'progress'},{id:'tool',done:false}]}},
      {sequence:11,event:{type:'items',patches:[{id:'new',kind:'text',text:'New answer'}]}}
    ])
    expect(result.view.items).toEqual([...items,{id:'new',kind:'text',text:'New answer'}])
  })
  it('replaces the streamed draft and commits its assistant item in one state transition',()=>{
    const previous={...emptyConversation(true),draft:'Streaming response',thinking:true}
    const next=applyConversationEvent(previous,{type:'items',clearDraft:true,patches:[{id:'answer',kind:'text',text:'Complete response',phase:'final'}]})
    expect(next.draft).toBeNull();expect(next.thinking).toBe(false);expect(next.items).toMatchObject([{id:'answer',text:'Complete response'}])
    const merged=mergeConversationSnapshot(snapshot({draft:'Newer draft',eventSequence:10}),previous,[{sequence:8,event:{type:'items',clearDraft:true,patches:[{id:'older',kind:'text',text:'Earlier reply',phase:'final'}]}}])
    expect(merged.view.draft).toBe('Newer draft')
  })
  it('preserves the active tail received just before a read without restoring older paged-out turns',()=>{
    let previous=emptyConversation(true)
    previous=applyConversationEvent(previous,{type:'items',patches:[{id:'older',kind:'text',text:'Older page'},{id:'prompt',kind:'user',text:'Question'},{id:'live',kind:'text',text:'Just streamed'}]})
    const result=mergeConversationSnapshot(snapshot({status:'running',items:[{id:'prompt',kind:'user',text:'Question'}]}),previous,[])
    expect(result.view.items.map(item=>item.id)).toEqual(['prompt','live'])
    const settled=mergeConversationSnapshot(snapshot({items:[{id:'prompt',kind:'user',text:'Question'},{id:'live',kind:'text',text:'Just streamed',phase:'final'}]}),result.view,[])
    expect(settled.view.items.map(item=>item.id)).toEqual(['prompt','live'])
  })
  it('keeps pending attachments but does not revive accepted messages outside the native viewport',()=>{
    let previous=emptyConversation(true)
    previous=applyConversationEvent(previous,{type:'items',patches:[
      {id:'accepted',kind:'user',text:'Accepted photo',delivery:'queued',images:1},
      {id:'pending',kind:'user',text:'Document',delivery:'unconfirmed',files:[{id:'file',name:'Report.pdf',size:1,mediaType:'application/pdf'}]}
    ]})
    const result=mergeConversationSnapshot(snapshot({committedUserIds:['accepted']}),previous,[
      {sequence:1,event:{type:'items',patches:[{id:'accepted',kind:'user',delivery:'sent',text:'Accepted photo'}]}}
    ])
    expect(result.view.items).toMatchObject([{id:'pending',delivery:'unconfirmed',files:[{name:'Report.pdf'}]}])
  })
  it('does not mutate the previous index and retains queued messages outside a trimmed live tail',()=>{
    let view=emptyConversation(true)
    view=applyConversationEvent(view,{type:'items',patches:[{id:'queued',kind:'user',text:'Photo',delivery:'queued'}]})
    const previousIndex=view.index
    const next=applyConversationEvent(view,{type:'items',patches:Array.from({length:801},(_,i)=>({id:`item-${i}`,kind:'text',text:'Progress'}))})
    expect(previousIndex.size).toBe(1)
    expect(next.items.some(item=>item.id==='queued')).toBe(true)
    expect(next.hiddenBefore).toBeGreaterThan(0)
    expect(next.history.hasMore).toBe(true)
  })
})

describe('Coalesced conversation reads',()=>{
  it('shares one read and buffers streamed changes for concurrent opens',async()=>{
    const read=deferred<ConversationSnapshot>(),commit=vi.fn(),fail=vi.fn()
    const request=vi.fn(()=>read.promise),loads=new ConversationLoads(request,commit,fail)
    const first=loads.load('thread'),second=loads.load('thread')
    expect(second).toBe(first);expect(request).toHaveBeenCalledTimes(1)
    loads.record('thread',{type:'draft',text:'Live',thinking:false},2)
    read.resolve(snapshot({eventSequence:1}));await first
    expect(commit.mock.calls[0][2]).toEqual([{sequence:2,event:{type:'draft',text:'Live',thinking:false}}])
    expect(loads.has('thread')).toBe(false);expect(fail).not.toHaveBeenCalled()
  })
  it('keeps stream events through a forced second read and uses the largest requested page',async()=>{
    const first=deferred<ConversationSnapshot>(),second=deferred<ConversationSnapshot>(),commit=vi.fn()
    const request=vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const loads=new ConversationLoads(request,commit,vi.fn()),loading=loads.load('thread')
    loads.record('thread',{type:'items',patches:[{id:'answer',kind:'text',text:'Final output',phase:'final'}]},2)
    loads.load('thread',{limit:1200},true)
    first.resolve(snapshot());await Promise.resolve();await Promise.resolve()
    expect(request).toHaveBeenLastCalledWith('thread',{limit:1200})
    expect(commit.mock.calls[0][3]).toBe(true)
    second.resolve(snapshot());await loading
    expect(commit.mock.calls[1][2]).toHaveLength(1)
    expect(commit.mock.calls[1][3]).toBe(false)
  })
  it('ignores a deleted load without interfering with a replacement for the same id',async()=>{
    const old=deferred<ConversationSnapshot>(),replacement=deferred<ConversationSnapshot>(),commit=vi.fn()
    const request=vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(replacement.promise)
    const loads=new ConversationLoads(request,commit,vi.fn()),first=loads.load('thread')
    loads.forget('thread');const second=loads.load('thread')
    old.resolve(snapshot());await first
    expect(commit).not.toHaveBeenCalled();expect(loads.has('thread')).toBe(true)
    replacement.resolve(snapshot());await second;expect(commit).toHaveBeenCalledTimes(1)
  })
  it('reports a read error and permits a retry',async()=>{
    const fail=vi.fn(),commit=vi.fn(),request=vi.fn().mockRejectedValueOnce(Error('Unavailable')).mockResolvedValueOnce(snapshot())
    const loads=new ConversationLoads(request,commit,fail)
    await loads.load('thread');expect(fail).toHaveBeenCalledWith('thread',expect.any(Error));expect(loads.has('thread')).toBe(false)
    await loads.load('thread');expect(commit).toHaveBeenCalledTimes(1)
  })
  it('bounds an overflowing event buffer and performs a recovery read',async()=>{
    const read=deferred<ConversationSnapshot>(),commit=vi.fn(),request=vi.fn().mockReturnValueOnce(read.promise).mockResolvedValueOnce(snapshot())
    const loads=new ConversationLoads(request,commit,vi.fn()),loading=loads.load('thread')
    for(let i=0;i<520;i++)loads.record('thread',{type:'draft',text:String(i),thinking:false} as SessionEvent,i)
    read.resolve(snapshot());await loading
    expect(request).toHaveBeenCalledTimes(2);expect(commit.mock.calls[1][2]).toHaveLength(512)
    expect(commit.mock.calls[1][2].at(-1).event.text).toBe('519')
  })
})

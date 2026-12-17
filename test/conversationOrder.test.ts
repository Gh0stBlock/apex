import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {conversationDropPlacement,folderPinnedFirst,moveConversationOrder,orderedConversations,sameConversationFolder,sanitizeConversationOrders,type ConversationOrders} from '../src/shared/conversationOrder'
import type {SessionSummary} from '../src/shared/types'

const session=(id:string,lastActivityAt:number,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:'a',pinned:false,archived:false,lastActivityAt,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'operation',...patch})
const ids=(sessions:SessionSummary[])=>sessions.map(session=>session.id)
const fixtures=[session('one',3),session('two',2),session('three',1)]
const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0)){store.flush();rmSync(store.dir,{recursive:true,force:true})}})
const create=()=>{const store=new Store(mkdtempSync(join(tmpdir(),'apex-order-')));stores.push(store);return store}

describe('Durable folder conversation order',()=>{
  it('defaults to recent activity, but manual order resists new replies and puts genuinely new conversations first',()=>{
    expect(ids(orderedConversations(fixtures,undefined))).toEqual(['one','two','three'])
    const updated=fixtures.map(session=>session.id==='three'?{...session,lastActivityAt:99}:session)
    expect(ids(orderedConversations(updated,['two','one','three']))).toEqual(['two','one','three'])
    expect(ids(orderedConversations([...updated,session('new',100)],['two','one','three']))).toEqual(['new','two','one','three'])
  })
  it('moves above/below an anchor against the full folder, retaining hidden/search-filtered rows',()=>{
    let orders=moveConversationOrder(fixtures,{},'three','one','before')
    expect(orders['active:operation']).toEqual(['three','one','two'])
    orders=moveConversationOrder(fixtures,orders,'three','two','after')
    expect(orders['active:operation']).toEqual(['one','two','three'])
    expect(moveConversationOrder(fixtures,orders,'one','one','before')).toBe(orders)
    const stale:ConversationOrders={'active:operation':['gone','two','one']}
    expect(moveConversationOrder(fixtures,stale,'three','one','after')['active:operation']).toEqual(['two','one','three'])
  })
  it('keeps active/archive/category orders independent, and supports Claude/Codex rows in the same folder',()=>{
    const archive=[session('archived-a',2,{archived:true}),session('archived-b',1,{archived:true,provider:'codex'})]
    const original:ConversationOrders={'active:operation':['two','one','three'],'active:productivite':['personal']}
    const orders=moveConversationOrder([...fixtures,...archive],original,'archived-b','archived-a','before')
    expect(orders['archived:operation']).toEqual(['archived-b','archived-a'])
    expect(orders['active:operation']).toEqual(original['active:operation'])
    expect(orders['active:productivite']).toEqual(['personal'])
    expect(sameConversationFolder(fixtures[0],{...fixtures[1],provider:'codex'})).toBe(true)
  })
  it('persists a sibling order and a separate pinned order across restart',()=>{
    const store=create()
    const rows=[session('a',1,{pinned:true}),session('b',2,{pinned:true}),session('child-a',1,{coordinatorId:'organizer'}),session('child-b',2,{coordinatorId:'organizer'})]
    store.moveConversation('a','b','before',rows)
    store.moveConversation('child-a','child-b','before',rows)
    expect(()=>store.moveConversation('child-a','a','after',rows)).toThrow()
    store.flush()
    expect(new Store(store.dir).state.prefs.conversationOrders).toEqual({'active:pinned':['a','b'],'active:group:organizer':['child-a','child-b']})
  })
  it('rejects cross-folder, pin, archive, stale-id and malformed-placement moves',()=>{
    const target=fixtures[0]
    for(const source of [session('other',1,{categoryOverride:'productivite'}),session('pin',1,{pinned:true}),session('archive',1,{archived:true})]) {
      expect(sameConversationFolder(source,target)).toBe(false)
      expect(()=>moveConversationOrder([target,source],{},source.id,target.id,'before')).toThrow('même dossier')
    }
    expect(()=>moveConversationOrder(fixtures,{},'missing','one','before')).toThrow('introuvable')
    expect(()=>moveConversationOrder(fixtures,{},'one','two','over' as any)).toThrow('invalide')
  })
  it('sanitizes only recognized folders and bounded distinct stable ids',()=>{
    expect(sanitizeConversationOrders({'active:operation':['one','one',null,'','two'],'archived:operation':['archive'],'active:unknown':['bad'],'active:autre':'bad'})).toEqual({'active:operation':['one','two'],'archived:operation':['archive']})
    expect(sanitizeConversationOrders(null)).toEqual({})
    expect(sanitizeConversationOrders([])).toEqual({})
  })
  it('persists order across restart without changing account/model/native conversation metadata',()=>{
    const store=create()
    for(const item of fixtures) store.patchSession(item.id,{title:item.title,cwd:item.cwd,accountId:'a',provider:'claude',claudeSessionId:`native-${item.id}`,categoryOverride:'operation'})
    store.moveConversation('three','one','before',fixtures)
    store.flush()
    const reloaded=new Store(store.dir)
    expect(reloaded.state.prefs.conversationOrders?.['active:operation']).toEqual(['three','one','two'])
    expect(reloaded.session('three')).toMatchObject({accountId:'a',provider:'claude',claudeSessionId:'native-three'})
    reloaded.patchSession('three',{provider:'codex',accountId:'other',pinned:false,archived:false})
    expect(reloaded.state.prefs.conversationOrders?.['active:operation']).toEqual(['three','one','two'])
    reloaded.flush()
  })
  it('removes moved/pinned/archived/deleted ids without disturbing remaining manual positions',()=>{
    const store=create()
    for(const item of fixtures) store.patchSession(item.id,{categoryOverride:'operation'})
    store.moveConversation('three','one','before',fixtures)
    store.patchSession('three',{categoryOverride:'productivite'})
    expect(store.state.prefs.conversationOrders?.['active:operation']).toEqual(['one','two'])
    store.patchSession('one',{pinned:true})
    expect(store.state.prefs.conversationOrders?.['active:operation']).toEqual(['two'])
    store.patchSession('two',{archived:true})
    expect(store.state.prefs.conversationOrders?.['active:operation']).toBeUndefined()
    store.patchPrefs({conversationOrders:{'active:operation':['one','two']}})
    store.patchSession('two',{deleted:true})
    expect(store.state.prefs.conversationOrders?.['active:operation']).toEqual(['one'])
  })
  it('resets only the selected category/state and preserves sorting when unrelated preferences change',()=>{
    const store=create()
    store.patchPrefs({conversationOrders:{'active:operation':['three','one','two'],'archived:operation':['archived'],'active:productivite':['personal']}})
    store.patchPrefs({language:'en',collapsedCategories:{operation:true}})
    expect(store.state.prefs.conversationOrders?.['active:operation']).toHaveLength(3)
    store.resetConversationOrder('operation',false)
    expect(store.state.prefs.conversationOrders).toEqual({'archived:operation':['archived'],'active:productivite':['personal']})
    expect(()=>store.resetConversationOrder('invalid' as any,false)).toThrow('invalide')
    expect(ids(orderedConversations(fixtures,store.state.prefs.conversationOrders?.['active:operation']))).toEqual(['one','two','three'])
    store.flush()
    writeFileSync(store.file,JSON.stringify({...store.state,prefs:{...store.state.prefs,conversationOrders:{'active:operation':['one','one'],'wrong':['x']}}}))
    const loaded=new Store(store.dir)
    expect(loaded.state.prefs.conversationOrders).toEqual({'active:operation':['one']})
    loaded.flush()
  })
  it('uses the row center for grouping and its edges for before/after insertion',()=>{
    expect(conversationDropPlacement(101,100,30)).toBe('before')
    expect(conversationDropPlacement(108,100,30)).toBe('inside')
    expect(conversationDropPlacement(115,100,30)).toBe('inside')
    expect(conversationDropPlacement(122,100,30)).toBe('inside')
    expect(conversationDropPlacement(129,100,30)).toBe('after')
  })
  it('lets pins, grouped children and other folders group without enabling invalid reorder moves',()=>{
    const groupOnly={group:true,reorder:false}
    expect(conversationDropPlacement(115,100,30,groupOnly)).toBe('inside')
    expect(conversationDropPlacement(101,100,30,groupOnly)).toBeNull()
    expect(conversationDropPlacement(129,100,30,groupOnly)).toBeNull()
    expect(conversationDropPlacement(115,100,30,{group:false,reorder:true})).toBeNull()
    expect(conversationDropPlacement(129,100,30,{group:false,reorder:true})).toBe('after')
    expect(conversationDropPlacement(115,100,30,{group:false,reorder:false})).toBeNull()
  })
  it('does not turn invalid/outside pointer geometry into an accidental insertion',()=>{
    for(const geometry of [[NaN,100,30],[100,100,0],[100,100,-30],[99,100,30],[131,100,30],[100,Infinity,30]]) {
      expect(conversationDropPlacement(...geometry as [number,number,number])).toBeNull()
    }
  })
  it('puts folder pins first without reordering either bucket, and copies an unpinned list',()=>{
    const rows=[{id:'a'},{id:'b',pinnedInFolder:true},{id:'c'},{id:'d',pinnedInFolder:true}]
    expect(folderPinnedFirst(rows).map(row=>row.id)).toEqual(['b','d','a','c'])
    const plain:{id:string;pinnedInFolder?:boolean}[]=[{id:'a'},{id:'b'}],copy=folderPinnedFirst(plain)
    expect(copy).toEqual(plain);expect(copy).not.toBe(plain)
    expect(folderPinnedFirst([])).toEqual([])
  })
  it('removes a manually grouped conversation from root ordering without changing other positions',()=>{
    const store=create()
    store.patchPrefs({conversationOrders:{'active:operation':['one','two','three']}})
    store.setCoordinator('two','organizer')
    expect(store.state.prefs.conversationOrders?.['active:operation']).toEqual(['one','three'])
    expect(store.session('two').coordinatorId).toBe('organizer')
  })
})

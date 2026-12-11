// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import type {LocalServerSnapshot} from '../../src/shared/localServers'
const listening=():LocalServerSnapshot=>({checkedAt:1,unavailable:false,truncated:false,servers:[{port:3000,pid:101,command:'node',state:'listening',lastSeenAt:1,conversations:[{id:'one',title:'Preview',association:'process'}]}]})
async function fixture() {
  vi.resetModules()
  const api={setActive:vi.fn(async()=>{}),open:vi.fn(async(id:string)=>({id,items:[],hiddenBefore:0,status:'idle',draft:null,pending:[],limit:null,history:{limit:600,hasMore:false}})),localServers:vi.fn(async()=>listening()),browserState:vi.fn(async()=>({tabs:[] as any[],activeTabId:null as string|null})),browserCommand:vi.fn(async()=>({tabs:[] as any[],activeTabId:null as string|null}))}
  Object.defineProperty(window,'relais',{configurable:true,value:api})
  const store=await import('../../src/renderer/src/store')
  store.getState().sessions=['one','other'].map(id=>({id,title:id,cwd:'/fixture',accountId:null,archived:false,pinned:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false}))
  return {api,store}
}
afterEach(()=>{Reflect.deleteProperty(window,'relais');vi.resetModules()})
it('selects the clicked conversation, opens its right pane and coalesces a repeated click',async()=>{
  const {api,store}=await fixture()
  const first=store.openLocalServer('one',3000),second=store.openLocalServer('one',3000)
  expect(first).toBe(second);await first
  expect(store.getState()).toMatchObject({activeId:'one',browserOpen:true})
  expect(api.localServers).toHaveBeenCalledExactlyOnceWith('one')
  expect(api.browserCommand).toHaveBeenCalledExactlyOnceWith('one',{kind:'new',url:'http://localhost:3000/'})
})
it('activates the existing local server tab without reloading its current route',async()=>{
  const {api,store}=await fixture()
  api.browserState.mockResolvedValue({activeTabId:'existing',tabs:[{id:'existing',url:'http://127.0.0.1:3000/markets?preview=1'}]})
  await store.openLocalServer('one',3000)
  expect(api.browserCommand).toHaveBeenCalledExactlyOnceWith('one',{kind:'activate',tabId:'existing'})
})
it('does not navigate when the server is stopped or an observation is unavailable',async()=>{
  for(const unavailable of [false,true]) {
    const {api,store}=await fixture(),snapshot=listening();snapshot.unavailable=unavailable;snapshot.servers[0].state=unavailable?'unknown':'stopped'
    api.localServers.mockResolvedValue(snapshot)
    await store.openLocalServer('one',3000)
    expect(api.browserCommand).not.toHaveBeenCalled();expect(store.getState().toast?.text).toContain('plus confirmé')
  }
})
it('does not redirect a later conversation selection when a server check returns late',async()=>{
  const {api,store}=await fixture();let finish!:(snapshot:LocalServerSnapshot)=>void
  api.localServers.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const opening=store.openLocalServer('one',3000)
  await vi.waitFor(()=>expect(api.localServers).toHaveBeenCalledTimes(1))
  await store.select('other');finish(listening());await opening
  expect(store.getState().activeId).toBe('other');expect(api.browserCommand).not.toHaveBeenCalled()
})
it('does not revive the old preview request after leaving and returning to the same conversation',async()=>{
  const {api,store}=await fixture();let finish!:(snapshot:LocalServerSnapshot)=>void
  api.localServers.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const opening=store.openLocalServer('one',3000)
  await vi.waitFor(()=>expect(api.localServers).toHaveBeenCalledTimes(1))
  await store.select('other');await store.select('one');finish(listening());await opening
  expect(store.getState()).toMatchObject({activeId:'one',browserOpen:true})
  expect(api.browserCommand).not.toHaveBeenCalled()
  await store.openLocalServer('one',3000)
  expect(api.browserCommand).toHaveBeenCalledExactlyOnceWith('one',{kind:'new',url:'http://localhost:3000/'})
})

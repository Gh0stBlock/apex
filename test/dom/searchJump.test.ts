// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import type {ConversationSnapshot} from '../../src/shared/types'
const snapshot=(id:string,items:ConversationSnapshot['items'],limit=600,hiddenBefore=0):ConversationSnapshot=>({id,items,hiddenBefore,status:'idle',draft:null,pending:[],limit:null,history:{limit,hasMore:hiddenBefore>0}})
async function fixture(open:any) {
  vi.resetModules()
  Object.defineProperty(window,'relais',{configurable:true,value:{open,setActive:vi.fn(async()=>{})}})
  const store=await import('../../src/renderer/src/store')
  store.getState().sessions=['one','other'].map(id=>({id,title:id,cwd:'/fixture',accountId:null,archived:false,pinned:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false}))
  return store
}
afterEach(()=>{Reflect.deleteProperty(window,'relais');vi.resetModules()})
it('loads older history until the matching message is available without sending a prompt',async()=>{
  const open=vi.fn(async(id:string,options:any)=>options.limit>600?snapshot(id,[{kind:'text',id:'answer',text:'A prior decision'},{kind:'text',id:'recent',text:'Latest reply'}],1200):snapshot(id,[{kind:'text',id:'recent',text:'Latest reply'}],600,200))
  const store=await fixture(open)
  await store.openSearchResult({sessionId:'one',kind:'text',itemId:'answer',anchor:'A prior decision',snippet:'A prior decision'})
  expect(open).toHaveBeenCalledTimes(2);expect(store.getState().searchJump).toMatchObject({pending:false,resolvedId:'answer'})
})
it('does not navigate back to an old search when the user changes conversations while loading',async()=>{
  let finish!:(snapshot:ConversationSnapshot)=>void
  const open=vi.fn((id:string)=>id==='one'?new Promise<ConversationSnapshot>(resolve=>{finish=resolve}):Promise.resolve(snapshot(id,[])))
  const store=await fixture(open),pending=store.openSearchResult({sessionId:'one',kind:'text',itemId:'answer',anchor:'A prior decision',snippet:'A prior decision'})
  await store.select('other');finish(snapshot('one',[{kind:'text',id:'answer',text:'A prior decision'}]));await pending
  expect(store.getState().activeId).toBe('other');expect(store.getState().searchJump).toBeUndefined()
})

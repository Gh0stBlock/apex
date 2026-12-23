/// <reference types="node" />
// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {navigationFixture} from '../navigationFixture'
import type {RelaisEvent} from '../../src/shared/types'

let root:Root|undefined,host:HTMLDivElement,fixture:ReturnType<typeof navigationFixture>|undefined
beforeEach(()=>{
  vi.resetModules();vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true)
  vi.stubGlobal('IntersectionObserver',class {observe(){} disconnect(){}})
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}})
  host=document.createElement('div');document.body.append(host)
})
afterEach(async()=>{if(root)await act(async()=>root!.unmount());root=undefined;host.remove();fixture?.dispose();fixture=undefined;delete (window as any).relais;vi.unstubAllGlobals()})

it.each(['manual','origin'] as const)('keeps a selected %s-grouped row in place before and after delayed history reads',async placement=>{
  const t=fixture=navigationFixture('claude',placement)
  let event!:(value:RelaisEvent)=>void
  const api=new Proxy({
    onEvent:(listener:typeof event)=>{event=listener;return()=>{}},
    boot:async()=>({prefs:t.store.state.prefs,accounts:t.store.state.accounts,sessions:t.engines.summaries(),projects:[],dataDir:'/fixture'}),
    setActive:async()=>{},open:(id:string)=>t.read(id),
    copyConversationLink:vi.fn(async()=>{}),
    pullRequests:async()=>({pullRequests:[],unavailable:0}),localServers:async()=>({servers:[],checkedAt:1})
  },{get:(target,key)=>key in target?target[key as keyof typeof target]:async()=>undefined})
  Object.defineProperty(window,'relais',{value:api,configurable:true})
  const store=await import('../../src/renderer/src/store'),{Sidebar}=await import('../../src/renderer/src/components/Sidebar')
  await store.boot();root=createRoot(host)
  expect(store.getState().bootError).toBeNull()
  expect(store.getState().sessions).toHaveLength(3)
  expect(store.getState().prefs.expandedOrganizers).toContain('organizer')
  await act(async()=>root!.render(<Sidebar onRecurrences={()=>{}}/>))
  const row=()=>host.querySelector('[data-session-id="first"]'),parent=()=>row()?.closest('.organizer-children')?.id
  const original=row()
  expect(parent()).toBe('organizer-group-organizer')
  let finish!:()=>void;t.waits.set('first',new Promise(resolve=>{finish=resolve}))
  let opening!:Promise<void>
  await act(async()=>{opening=store.select('first')})
  expect(parent()).toBe('organizer-group-organizer');expect(store.getState().activeId).toBe('first')
  await act(async()=>{finish();await opening})
  expect(parent()).toBe('organizer-group-organizer');expect(row()).toBe(original)
  for(const id of ['second','first','second','first'])await act(async()=>store.select(id))
  await act(async()=>store.refreshConversation('first'))
  expect(parent()).toBe('organizer-group-organizer');expect(row()).toBe(original)
  await act(async()=>event({type:'catalog',sessions:t.engines.summaries()}))
  expect(parent()).toBe('organizer-group-organizer');expect(row()).toBe(original)
  expect(store.getState().activeId).toBe('first')
  await act(async()=>host.querySelector<HTMLButtonElement>('[data-session-id="first"] .row-more')!.click())
  const copy=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button=>button.textContent?.includes('Copy conversation link'))
  expect(copy).toBeDefined();await act(async()=>copy!.click())
  expect(api.copyConversationLink).toHaveBeenCalledExactlyOnceWith('first')
})

it('keeps sidebar focus across conversation changes so repeated arrow keys work',async()=>{
  const t=fixture=navigationFixture()
  const api=new Proxy({
    onEvent:()=>()=>{},boot:async()=>({prefs:t.store.state.prefs,accounts:t.store.state.accounts,sessions:t.engines.summaries(),projects:[],dataDir:'/fixture'}),
    setActive:async()=>{},open:(id:string)=>t.read(id),pullRequests:async()=>({pullRequests:[],unavailable:0}),localServers:async()=>({servers:[],checkedAt:1})
  },{get:(target,key)=>key in target?target[key as keyof typeof target]:async()=>undefined})
  Object.defineProperty(window,'relais',{value:api,configurable:true})
  const store=await import('../../src/renderer/src/store')
  const {Sidebar}=await import('../../src/renderer/src/components/Sidebar')
  const {Composer}=await import('../../src/renderer/src/components/Composer')
  await store.boot();root=createRoot(host)
  function AppFixture(){const active=store.useApp(state=>state.activeId);return <><Sidebar onRecurrences={()=>{}}/><Composer key={active} sessionId={active}/></>}
  await act(async()=>root!.render(<AppFixture/>))
  const first=host.querySelector<HTMLButtonElement>('[data-session-id="first"] .row-select')!
  await act(async()=>{first.focus();first.click()})
  expect(store.getState().activeId).toBe('first')
  expect(document.activeElement?.tagName).toBe('TEXTAREA')
  await act(async()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(store.getState().activeId).toBe('second')
  await act(async()=>document.activeElement!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true})))
  expect(store.getState().activeId).toBe('first')
  const composer=document.activeElement as HTMLTextAreaElement
  composer.value='A draft with multiple lines'
  await act(async()=>composer.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(store.getState().activeId).toBe('first')
  await act(async()=>composer.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',metaKey:true,bubbles:true})))
  expect(store.getState().activeId).toBe('second')
})

it('opens a conversation at its latest message when a queued message was accepted while it was out of view, even if the read is slow or fails',async()=>{
  const t=fixture=navigationFixture()
  const listeners:((value:RelaisEvent)=>void)[]=[],event=(value:RelaisEvent)=>listeners.forEach(listener=>listener(value))
  let failing=false
  const height=vi.spyOn(Element.prototype,'scrollHeight','get').mockImplementation(function(this:Element){return this.classList.contains('messages')?this.querySelectorAll('[data-message-id]').length*500:0})
  const api=new Proxy({
    onEvent:(listener:typeof event)=>{listeners.push(listener);return()=>{}},boot:async()=>({prefs:t.store.state.prefs,accounts:t.store.state.accounts,sessions:t.engines.summaries(),projects:[],dataDir:'/fixture'}),
    setActive:async()=>{},open:async(id:string)=>{const view=await t.read(id);if(failing)throw Error('Read timed out');return view},cloudTasks:async()=>({tasks:[]}),
    pullRequests:async()=>({pullRequests:[],unavailable:0}),localServers:async()=>({servers:[],checkedAt:1})
  },{get:(target,key)=>key in target?target[key as keyof typeof target]:async()=>undefined})
  Object.defineProperty(window,'relais',{value:api,configurable:true})
  try {
    const store=await import('../../src/renderer/src/store'),{Conversation}=await import('../../src/renderer/src/components/Conversation')
    await store.boot();root=createRoot(host)
    function AppFixture(){const active=store.useApp(state=>state.activeId);return active?<Conversation key={active} sessionId={active}/>:null}
    await act(async()=>root!.render(<AppFixture/>))
    const messages=()=>host.querySelector<HTMLElement>('.messages')!
    const patch=(value:{id:string;delivery:string}&Record<string,unknown>)=>act(async()=>event({type:'session',sessionId:'first',event:{type:'items',patches:[value]}} as RelaisEvent))
    await act(async()=>store.select('first'))
    expect(messages().scrollTop).toBe(1000)
    await patch({id:'queued',kind:'user',text:'Sent during the turn',delivery:'queued'})
    await act(async()=>store.select('second'))
    await patch({id:'queued',delivery:'sent'})
    await vi.waitFor(()=>expect(store.getState().convs.first.loaded).toBe(false))
    let finish!:()=>void;t.waits.set('first',new Promise(resolve=>{finish=resolve}));failing=true
    let opening!:Promise<void>
    await act(async()=>{opening=store.select('first')})
    expect(store.getState().convs.first).toMatchObject({loaded:false,loading:true})
    expect(messages().scrollTop).toBe(1500)
    await act(async()=>{finish();await opening})
    expect(store.getState().convs.first.loadError).toContain('Read timed out')
    expect(messages().scrollTop).toBe(1500)
  } finally {height.mockRestore()}
})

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

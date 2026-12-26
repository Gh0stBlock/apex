// @vitest-environment jsdom
import {act} from 'react'
import {beforeEach,expect,it,vi} from 'vitest'
import type {RelaisEvent,SessionSummary} from '../../src/shared/types'
import {DEFAULT_PREFS} from '../../src/main/store'
import {useDomHost} from './helpers'

const dom=useDomHost(),rows=[0,1,2].map(n=>({id:'c'+n,title:'Conversation '+n,cwd:'/work',status:'idle',lastActivityAt:9-n,revision:1}) as SessionSummary)
let store:typeof import('../../src/renderer/src/store'),emit:(event:RelaisEvent)=>void,hidden=false,draws=0
const visibility=(value:boolean)=>act(async()=>{hidden=value;document.dispatchEvent(new Event('visibilitychange'))})
const rename=(title:string,revision:number)=>act(async()=>emit({type:'catalog-changes',upsert:[{at:0,summary:{...rows[0],title,revision}}],remove:[],total:3}))

beforeEach(async()=>{
  hidden=false;draws=0
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden})
  Object.assign(window,{relais:{onEvent:(callback:typeof emit)=>{emit=callback},setActive:async()=>undefined,boot:async()=>({prefs:DEFAULT_PREFS,projects:[],sessions:rows,accounts:[],dataDir:'/fixture'})}})
  vi.resetModules()
  store=await import('../../src/renderer/src/store')
  await store.boot()
  const List=()=>{draws++;return <p>{store.useApp(state=>state.sessions)[0].title}</p>}
  await dom.render(<List/>)
  draws=0
})

it('draws nothing while nobody can see the window, and is current as soon as it shows',async()=>{
  await visibility(true)
  for(let n=2;n<=50;n++)await rename('Title '+n,n)
  expect(draws).toBe(0)
  // The state itself never waits: badges, voice and commands read it.
  expect(store.getState().sessions[0].title).toBe('Title 50')
  // Drawn in the same task as the visibility change, so before the browser paints a frame.
  hidden=false
  act(()=>{document.dispatchEvent(new Event('visibilitychange'))})
  expect(dom.host.textContent).toBe('Title 50')
  expect(draws).toBe(1)
})

it('draws as usual when visible, and for voice control when hidden',async()=>{
  await rename('Seen',2)
  expect(dom.host.textContent).toBe('Seen')
  await visibility(true);await rename('Hidden',3)
  expect(dom.host.textContent).toBe('Seen')
  await act(async()=>store.renderWhileHidden(true))
  expect(dom.host.textContent).toBe('Hidden')
  await rename('Heard',4)
  expect(dom.host.textContent).toBe('Heard')
  store.renderWhileHidden(false)
})

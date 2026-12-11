// @vitest-environment jsdom
import {useRef} from 'react'
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {useBrowserViewport} from '../../src/renderer/src/components/useBrowserViewport'
import {BrowserPane} from '../../src/renderer/src/components/BrowserPane'

const mocks=vi.hoisted(()=>({viewport:vi.fn(async(_id:string,_bounds:unknown,_lease?:{revision:number;release?:boolean})=>{}),external:vi.fn(async()=>{}),controls:vi.fn(async()=>{}),listener:undefined as any,state:{browsers:{}} as any}))
vi.mock('../../src/renderer/src/store',()=>({api:{browserViewport:mocks.viewport,browserState:async()=>({tabs:[],activeTabId:null}),openExternal:mocks.external,browserControlsFocused:mocks.controls,onEvent:(callback:any)=>{mocks.listener=callback;return()=>{mocks.listener=undefined}}},useApp:(select:any)=>select(mocks.state),toast:vi.fn(),toggleBrowser:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({t:(fr:string,en?:string)=>en ?? fr})}))
let host:HTMLDivElement,root:Root,bounds:{x:number;y:number;width:number;height:number},sequence:number,frames:Map<number,FrameRequestCallback>
const rect=(value:typeof bounds)=>({...value,left:value.x,top:value.y,right:value.x+value.width,bottom:value.y+value.height,toJSON:()=>({})})
const lease=expect.objectContaining({revision:expect.any(Number)})
function Harness(){const ref=useRef<HTMLDivElement>(null);useBrowserViewport(ref,'conversation','tab',false);return <div className="viewport-parent"><div className="browser-viewport" ref={ref}/></div>}
const flush=()=>act(async()=>{for(let i=0;i<3;i++){await Promise.resolve();const queued=[...frames.values()];frames.clear();for(const callback of queued)callback(0)}})
const render=()=>act(async()=>root.render(<Harness/>))
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class {observe(){}disconnect(){}})
  vi.stubGlobal('visualViewport',document.createElement('div'))
  bounds={x:100,y:120,width:500,height:400};sequence=0;frames=new Map()
  vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frames.set(++sequence,callback);return sequence})
  vi.stubGlobal('cancelAnimationFrame',(id:number)=>{frames.delete(id)})
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){return this.matches('.popover,dialog')?rect({x:150,y:150,width:200,height:100}):rect(bounds)})
  mocks.viewport.mockClear();mocks.external.mockClear();mocks.controls.mockClear();mocks.listener=undefined;mocks.state={browsers:{}}
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();for(const node of document.querySelectorAll('.popover,dialog'))node.remove();document.documentElement.classList.remove('resizing-sidebar');document.documentElement.style.removeProperty('--sidebar-width');vi.restoreAllMocks();vi.unstubAllGlobals()})

it('remeasures position-only ancestor layout changes even when the viewport size stays the same',async()=>{
  await render();expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',bounds,lease)
  bounds={...bounds,x:320,y:180}
  await act(async()=>{document.documentElement.style.setProperty('--sidebar-width','320px')});await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',bounds,lease)
})
it('follows ancestor scrolling and resends an unchanged CSS rectangle after a display/zoom signal',async()=>{
  await render();const before=mocks.viewport.mock.calls.length
  vi.stubGlobal('devicePixelRatio',2)
  window.visualViewport!.dispatchEvent(new Event('resize'));await flush()
  expect(mocks.viewport.mock.calls.length).toBe(before+1)
  bounds={...bounds,y:90};host.querySelector('.viewport-parent')!.dispatchEvent(new Event('scroll'));await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',bounds,lease)
  // Scrolling inside unrelated panes (messages, sidebar) must never schedule viewport recalculation.
  const unrelated=document.createElement('div');unrelated.className='messages';document.body.append(unrelated)
  const framesBefore=frames.size
  unrelated.dispatchEvent(new Event('scroll'))
  expect(frames.size).toBe(framesBefore)
  unrelated.remove()
})
it('hides for overlapping UI or sidebar dragging, then restores the measured position',async()=>{
  await render()
  const overlay=document.createElement('div');overlay.className='popover'
  await act(async()=>document.body.append(overlay));await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',null,lease)
  await act(async()=>overlay.remove());await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',bounds,lease)
  await act(async()=>document.documentElement.classList.add('resizing-sidebar'));await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',null,lease)
  bounds={...bounds,x:400}
  await act(async()=>document.documentElement.classList.remove('resizing-sidebar'));await flush()
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',bounds,lease)
})
it('cancels pending measurements on unmount instead of restoring a stale native surface',async()=>{
  await render();window.dispatchEvent(new Event('scroll'))
  expect(frames.size).toBeGreaterThan(0)
  await act(async()=>root.render(null));const count=mocks.viewport.mock.calls.length
  await flush();expect(frames.size).toBe(0);expect(mocks.viewport.mock.calls).toHaveLength(count)
  expect(mocks.viewport).toHaveBeenLastCalledWith('conversation',null,expect.objectContaining({revision:expect.any(Number),release:true}))
})
it('offers an explicit handoff to the default browser without claiming to transfer its login session',async()=>{
  mocks.state.browsers.conversation={activeTabId:'tab',tabs:[{id:'tab',title:'X',url:'https://x.com/i/flow/login',loading:false,canGoBack:false,canGoForward:false}]}
  await act(async()=>root.render(<BrowserPane sessionId="conversation"/>))
  const button=host.querySelector<HTMLButtonElement>('.browser-external')!
  expect(button.textContent).toContain('Default browser');expect(button.title).toContain('session stays separate')
  await act(async()=>button.click())
  expect(mocks.external).toHaveBeenCalledExactlyOnceWith('https://x.com/i/flow/login')
})
it('scopes native focus messages and releases browser shortcut ownership when focus leaves the toolbar',async()=>{
  await act(async()=>root.render(<><BrowserPane sessionId="conversation"/><input aria-label="Outside browser"/></>))
  const outside=host.querySelector<HTMLInputElement>('[aria-label="Outside browser"]')!,address=host.querySelector<HTMLInputElement>('.browser-address input')!
  outside.focus();mocks.listener({type:'browser-focus',sessionId:'other',target:'address'});expect(document.activeElement).toBe(outside)
  await act(async()=>mocks.listener({type:'browser-focus',sessionId:'conversation',target:'address'}))
  expect(document.activeElement).toBe(address);expect(mocks.controls).toHaveBeenLastCalledWith('conversation',true)
  await act(async()=>outside.focus());expect(mocks.controls).toHaveBeenLastCalledWith('conversation',false)
})
it('retires the old mount when switching conversations and gives the new surface a later lease',async()=>{
  function Context({id}:{id:string}){const ref=useRef<HTMLDivElement>(null);useBrowserViewport(ref,id,'tab',false);return <div ref={ref}/>}
  await act(async()=>root.render(<Context id="old"/>))
  const revision=mocks.viewport.mock.calls.at(-1)![2]!.revision
  await act(async()=>root.render(<Context id="new"/>))
  expect(mocks.viewport).toHaveBeenCalledWith('old',null,{revision,release:true})
  const next=mocks.viewport.mock.calls.at(-1)!
  expect(next[0]).toBe('new');expect(next[2]!.revision).toBeGreaterThan(revision)
})

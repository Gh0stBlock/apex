// @vitest-environment jsdom
import {act,useRef} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {LocalServerBadge,LocalServerLinks,useLocalServers} from '../../src/renderer/src/components/LocalServerBadge'
import type {LocalServerSnapshot} from '../../src/shared/localServers'

const mocks=vi.hoisted(()=>({read:vi.fn(),open:vi.fn(async()=>{})}))
vi.mock('../../src/renderer/src/store',()=>({api:{localServersBatch:(ids:string[])=>Promise.all(ids.map(async id=>[id,await mocks.read(id)]))},openLocalServer:mocks.open}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
let root:Root,host:HTMLDivElement,visible:(entries:{isIntersecting:boolean}[])=>void
const snapshot=(state:'listening'|'stopped'|'unknown'):LocalServerSnapshot=>({checkedAt:Date.now(),unavailable:state==='unknown',truncated:false,servers:[{port:3000,pid:101,command:'node',state,lastSeenAt:1,conversations:[{id:'thread',title:'Feature work',association:'process'}]}]})
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.useFakeTimers();mocks.read.mockReset();mocks.open.mockClear()
  vi.spyOn(document,'hidden','get').mockReturnValue(false)
  vi.stubGlobal('IntersectionObserver',class {constructor(callback:typeof visible){visible=callback}observe(){}disconnect(){}})
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers()})
it('shows a keyboard-accessible local marker with address/process and distinct listening/stopped/unknown states',async()=>{
  for(const state of ['listening','stopped','unknown'] as const) {
    await act(async()=>root.render(<LocalServerBadge snapshot={snapshot(state)}/>))
    const marker=host.querySelector<HTMLElement>('[role="img"]')!
    expect(marker.dataset.serverState).toBe(state);expect(marker.tabIndex).toBe(0)
    expect(marker.title).toContain('localhost:3000');expect(marker.title).toContain('PID 101')
    expect(marker.title).toContain(state==='listening'?'Port listening':state==='stopped'?'Stopped':'Status unverified')
    expect(marker.getAttribute('aria-label')).toBe(marker.title)
  }
  await act(async()=>root.render(<LocalServerBadge snapshot={{...snapshot('stopped'),servers:[]}}/>))
  expect(host.textContent).toBe('')
})
it('only polls visible rows, coalesces in-flight checks and never calls an observation failure stopped',async()=>{
  function Harness(){const row=useRef<HTMLDivElement>(null),value=useLocalServers(row,'thread',1);return <div ref={row}><LocalServerBadge snapshot={value}/></div>}
  let finish!:(value:LocalServerSnapshot)=>void
  mocks.read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  await act(async()=>root.render(<Harness/>));expect(mocks.read).not.toHaveBeenCalled()
  await act(async()=>vi.advanceTimersByTimeAsync(30000));expect(mocks.read).not.toHaveBeenCalled()
  await act(async()=>visible([{isIntersecting:true}]))
  await act(async()=>{window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(0)});expect(mocks.read).toHaveBeenCalledTimes(1)
  await act(async()=>{window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(0)});expect(mocks.read).toHaveBeenCalledTimes(1)
  await act(async()=>{finish(snapshot('listening'));await vi.advanceTimersByTimeAsync(0)})
  expect(mocks.read).toHaveBeenCalledTimes(1)
  expect(host.querySelector('[data-server-state="listening"]')).not.toBeNull()
  mocks.read.mockResolvedValueOnce(snapshot('stopped'))
  await act(async()=>vi.advanceTimersByTimeAsync(60_000))
  expect(host.querySelector('[data-server-state="stopped"]')).not.toBeNull()
  mocks.read.mockRejectedValueOnce(Error('Unavailable'))
  await act(async()=>vi.advanceTimersByTimeAsync(60_000))
  expect(host.querySelector('[data-server-state="unknown"]')).not.toBeNull()
  const calls=mocks.read.mock.calls.length
  await act(async()=>visible([{isIntersecting:false}]))
  await act(async()=>vi.advanceTimersByTimeAsync(60_000));expect(mocks.read).toHaveBeenCalledTimes(calls)
})
it('makes the small live indicator clickable without selecting or detaching its parent row',async()=>{
  const open=vi.fn(),parent=vi.fn()
  await act(async()=>root.render(<div onClick={parent} onDoubleClick={parent}><LocalServerBadge snapshot={snapshot('listening')} onOpen={open}/></div>))
  const button=host.querySelector<HTMLButtonElement>('button.row-server')!
  expect(button.getAttribute('aria-label')).toContain('Open localhost:3000 in the right browser');expect(button.tabIndex).toBe(0)
  await act(async()=>{button.click();button.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))})
  expect(open).toHaveBeenCalledExactlyOnceWith(3000);expect(parent).not.toHaveBeenCalled()
  await act(async()=>root.render(<LocalServerBadge snapshot={snapshot('stopped')} onOpen={open}/>))
  expect(host.querySelector('button')).toBeNull()
})
it('lists each live port once in the header and opens the clicked conversation/port',async()=>{
  const live=snapshot('listening'),first=live.servers[0]
  live.servers.push({...first,port:5173},{...first},{...first,port:8080,state:'stopped'})
  await act(async()=>root.render(<LocalServerLinks snapshot={live} conversationId="thread"/>))
  expect([...host.querySelectorAll('button')].map(button=>button.textContent)).toEqual(['localhost:3000↗','localhost:5173↗'])
  await act(async()=>host.querySelectorAll<HTMLButtonElement>('button')[1].click())
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith('thread',5173)
  await act(async()=>root.render(<LocalServerLinks snapshot={{...live,unavailable:true}} conversationId="thread"/>))
  expect(host.querySelector('button')).toBeNull()
})

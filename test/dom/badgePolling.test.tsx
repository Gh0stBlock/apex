// @vitest-environment jsdom
import {act,useEffect,useRef} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {ACTIVITY_REFRESH_MS,FOCUS_COOLDOWN_MS,SCROLL_SETTLE_MS,badgePoller,useActivityRefresh} from '../../src/renderer/src/components/badgePolling'
import type {PullRequestSnapshot} from '../../src/shared/pullRequests'

const mocks=vi.hoisted(()=>({batch:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({api:{pullRequestsBatch:mocks.batch}}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))

type Observed={callback:(entries:{isIntersecting:boolean}[])=>void;targets:Element[];disconnected:boolean}
let observers:Observed[]=[],root:Root,host:HTMLDivElement,hidden=false
const show=(element:Element,isIntersecting=true)=>{for(const observer of observers)if(!observer.disconnected && observer.targets.includes(element))observer.callback([{isIntersecting}])}
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.useFakeTimers();mocks.batch.mockReset();observers=[];hidden=false
  vi.spyOn(document,'hidden','get').mockImplementation(()=>hidden)
  vi.stubGlobal('IntersectionObserver',class {
    entry:Observed
    constructor(callback:Observed['callback']){this.entry={callback,targets:[],disconnected:false};observers.push(this.entry)}
    observe(element:Element){this.entry.targets.push(element)}
    disconnect(){this.entry.disconnected=true}
  })
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers()})
const rows=(count:number)=>Array.from({length:count},(_,index)=>{const element=document.createElement('div');element.id=`row-${index}`;host.append(element);return element})

it('never reads while no row is visible, then asks for every visible row in one call',async()=>{
  const read=vi.fn(async(ids:string[])=>ids.map(id=>[id,`value:${id}`] as [string,string])),poller=badgePoller<string>(15_000,read)
  const seen:Record<string,unknown>={},[a,b,c]=rows(3)
  const stops=[poller.watch(a,'a',result=>seen.a=result),poller.watch(b,'b',result=>seen.b=result),poller.watch(c,'c',result=>seen.c=result)]
  await vi.advanceTimersByTimeAsync(60_000);expect(read).not.toHaveBeenCalled()
  show(a);show(b);show(c,false)
  await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledExactlyOnceWith(['a','b'])
  expect(seen).toEqual({a:{ok:true,value:'value:a'},b:{ok:true,value:'value:b'}})
  await vi.advanceTimersByTimeAsync(15_000);expect(read).toHaveBeenCalledTimes(2);expect(read).toHaveBeenLastCalledWith(['a','b'])
  for(const stop of stops)stop()
  expect(observers.every(observer=>observer.disconnected)).toBe(true)
  await vi.advanceTimersByTimeAsync(60_000);window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(2)
})

it('skips a hidden window, refreshes on its return and reports a failed batch as a failure for each row',async()=>{
  const read=vi.fn(async(ids:string[])=>ids.map(id=>[id,id==='b'?null:'ok'] as [string,string|null])),poller=badgePoller<string>(60_000,read)
  const seen:Record<string,unknown>={},[a,b]=rows(2)
  poller.watch(a,'a',result=>seen.a=result);poller.watch(b,'b',result=>seen.b=result)
  hidden=true;show(a);show(b)
  await vi.advanceTimersByTimeAsync(60_000);expect(read).not.toHaveBeenCalled()
  hidden=false;document.dispatchEvent(new Event('visibilitychange'));await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledExactlyOnceWith(['a','b']);expect(seen).toEqual({a:{ok:true,value:'ok'},b:{ok:false}})
  // Immediate focus within cooldown is ignored to avoid alt-tab thundering herds.
  window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(FOCUS_COOLDOWN_MS)
  read.mockRejectedValueOnce(Error('IPC unavailable'))
  window.dispatchEvent(new Event('focus'));await vi.advanceTimersByTimeAsync(0)
  expect(seen).toEqual({a:{ok:false},b:{ok:false}})
})

it('keeps one observer per row across activity changes and refreshes the row once after new activity',async()=>{
  const read=vi.fn(async(ids:string[])=>ids.map(id=>[id,'ok'] as [string,string])),poller=badgePoller<string>(60_000,read)
  function Row({id,activity}:{id:string;activity:number}) {
    const row=useRef<HTMLDivElement>(null)
    useEffect(()=>row.current?poller.watch(row.current,id,()=>undefined):undefined,[id])
    useActivityRefresh(poller,id,activity)
    return <div ref={row} className="row"/>
  }
  await act(async()=>root.render(<Row id="a" activity={1}/>))
  const element=host.querySelector('.row')!;show(element);await act(async()=>vi.advanceTimersByTimeAsync(0))
  expect(read).toHaveBeenCalledOnce()
  for(const activity of [2,3,4])await act(async()=>root.render(<Row id="a" activity={activity}/>))
  expect(observers).toHaveLength(1)
  await act(async()=>vi.advanceTimersByTimeAsync(ACTIVITY_REFRESH_MS-1));expect(read).toHaveBeenCalledOnce()
  await act(async()=>vi.advanceTimersByTimeAsync(1));expect(read).toHaveBeenCalledTimes(2);expect(read).toHaveBeenLastCalledWith(['a'])
})

it('marks the last known pull requests stale when a refresh fails, and shows nothing before any answer',async()=>{
  const {usePullRequests,PullRequestBadge}=await import('../../src/renderer/src/components/PullRequestBadge')
  function Harness({activity}:{activity:number}){const row=useRef<HTMLDivElement>(null),value=usePullRequests(row,'thread',activity);return <div ref={row}><PullRequestBadge snapshot={value}/></div>}
  const open:PullRequestSnapshot={unavailable:0,pullRequests:[{url:'https://github.com/acme/app/pull/7',repository:'acme/app',number:7,state:'open',base:'dev',head:'feature',checkedAt:new Date(2026,11,1,15,5).getTime()}]}
  mocks.batch.mockRejectedValueOnce(Error('IPC unavailable'))
  await act(async()=>root.render(<Harness activity={1}/>))
  show(host.firstElementChild!);await act(async()=>vi.advanceTimersByTimeAsync(0))
  expect(host.querySelector('.row-pr')).toBeNull()
  mocks.batch.mockResolvedValueOnce([['thread',open]])
  await act(async()=>root.render(<Harness activity={2}/>));await act(async()=>vi.advanceTimersByTimeAsync(ACTIVITY_REFRESH_MS))
  expect(host.querySelector('.row-pr')?.getAttribute('data-pr-state')).toBe('open');expect(host.querySelector('.row-pr')?.getAttribute('title')).not.toContain('last known state')
  expect(host.querySelector('.row-pr')?.getAttribute('title')).toContain('checked at 15:05\n')
  mocks.batch.mockResolvedValueOnce([['thread',null]])
  await act(async()=>vi.advanceTimersByTimeAsync(60_000))
  expect(host.querySelector('.row-pr')?.getAttribute('title')).toContain('last known state')
  expect(mocks.batch).toHaveBeenCalledTimes(3);expect(observers).toHaveLength(1)
})

it('skips redundant re-fetches when scrolling back over recently read rows and waits briefly while scrolling',async()=>{
  const list=document.createElement('nav');list.className='session-list';host.append(list)
  const a=document.createElement('div'),b=document.createElement('div');list.append(a,b)
  const read=vi.fn(async(ids:string[])=>ids.map(id=>[id,`v:${id}`] as [string,string]))
  const poller=badgePoller<string>(60_000,read)
  const stopA=poller.watch(a,'a',()=>undefined),stopB=poller.watch(b,'b',()=>undefined)
  show(a,true);await vi.advanceTimersByTimeAsync(0)
  expect(read).toHaveBeenCalledExactlyOnceWith(['a'])
  // Scrolling away and back within the refresh TTL must not trigger another IPC call.
  show(a,false);show(a,true);await vi.advanceTimersByTimeAsync(500)
  expect(read).toHaveBeenCalledTimes(1)
  // Newly exposed rows during active scrolling wait for SCROLL_SETTLE_MS instead of firing mid-scroll.
  list.dispatchEvent(new Event('scroll'))
  show(b,true)
  await vi.advanceTimersByTimeAsync(SCROLL_SETTLE_MS-10)
  expect(read).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(10)
  expect(read).toHaveBeenCalledTimes(2);expect(read).toHaveBeenLastCalledWith(['b'])
  stopA();stopB()
})

it('does not redraw a row without pull requests at each poll, and drops the badge when the last one goes',async()=>{
  const {usePullRequests,PullRequestBadge}=await import('../../src/renderer/src/components/PullRequestBadge')
  let renders=0
  function Harness(){renders++;const row=useRef<HTMLDivElement>(null),value=usePullRequests(row,'bare',1);return <div ref={row}><PullRequestBadge snapshot={value}/></div>}
  const none:PullRequestSnapshot={unavailable:0,pullRequests:[]}
  mocks.batch.mockImplementation(async()=>[['bare',{...none}]])
  await act(async()=>root.render(<Harness/>));const first=renders
  show(host.firstElementChild!);await act(async()=>vi.advanceTimersByTimeAsync(0))
  await act(async()=>vi.advanceTimersByTimeAsync(180_000))
  expect(mocks.batch).toHaveBeenCalledTimes(4);expect(renders).toBe(first)
  // One that cannot be read still counts as something to show.
  mocks.batch.mockImplementation(async()=>[['bare',{...none,unavailable:1}]]);await act(async()=>vi.advanceTimersByTimeAsync(60_000))
  expect(host.querySelector('.row-pr')?.getAttribute('title')).toContain('1 PR unavailable on GitHub')
  mocks.batch.mockImplementation(async()=>[['bare',{...none}]]);await act(async()=>vi.advanceTimersByTimeAsync(60_000))
  expect(host.querySelector('.row-pr')).toBeNull()
})

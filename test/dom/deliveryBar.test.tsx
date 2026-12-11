// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {DeliveryBar} from '../../src/renderer/src/components/DeliveryBar'
import type {DeliveryItem,DeliverySnapshot,DeliveryStage} from '../../src/shared/delivery'

const mocks=vi.hoisted(()=>({read:vi.fn(),repos:vi.fn(),open:vi.fn(),select:vi.fn(),state:{activeId:null,sessions:[]} as any}))
vi.mock('../../src/renderer/src/store',()=>({api:{deliverySnapshot:mocks.read,deliveryRepositories:mocks.repos,openExternal:mocks.open,reveal:vi.fn(async()=>{})},select:mocks.select,toast:vi.fn(),useApp:(select:any)=>select(mocks.state)}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
const a='a'.repeat(40),repository={id:'team/app',name:'app',roots:['/work/app']},other={id:'team/other',name:'other',roots:['/work/other']}
const item=(id:string,stage:DeliveryStage,mine:boolean,title:string):DeliveryItem=>({id,title,branch:`feature/${id}`,stage,proofs:{local:'na',pr:'confirmed',validated:'pending',dev:stage==='dev'?'confirmed':'pending',staging:'pending',production:'pending'},mine,mineReasons:mine?['author']:[],author:mine?'alex':'teammate',assignees:[],updatedAt:1,number:id==='mine'?1:2,url:`https://github.com/team/app/pull/${id==='mine'?1:2}`})
const fixture=():DeliverySnapshot=>({repository,viewer:'alex',checkedAt:Date.now(),remoteCheckedAt:Date.now(),stale:false,partial:false,warnings:[],remoteUnavailable:false,environments:{staging:{branch:'staging',latest:{sha:a,state:'success',at:1000,environment:'staging'},active:{sha:a,state:'success',at:1000,environment:'staging',url:'https://staging.example.com'}},production:{}},items:[item('team','dev',false,'Team feature'),{...item('mine','pr',true,'My feature'),autofix:{grade:'B',binding:'unverified',source:'body'},checks:'SUCCESS'}, {...item('local','local',true,'Local edits'),number:undefined,url:undefined,mineReasons:['local'],local:{path:'/work/app',head:a,branch:'feature/local',changed:2,untracked:0,ahead:1,at:1}}]})
const dom = useDomHost({ fakeTimers: true })
const render=()=>act(async()=>dom.root.render(<DeliveryBar/>))
const toggle=()=>dom.host.querySelector<HTMLButtonElement>('.delivery-toggle')!
beforeEach(()=>{vi.clearAllMocks();mocks.read.mockReset();mocks.repos.mockReset();localStorage.clear()
  mocks.repos.mockResolvedValue({repos:[repository,other],partial:false});mocks.read.mockResolvedValue(fixture())
  mocks.state={activeId:null,sessions:[],prefs:{modules:{delivery:true},setupCompleted:true}}})
it('allows an explicit opt-in without making completion of guided setup a dependency',async()=>{
  mocks.state.prefs.setupCompleted=false;await render()
  expect(toggle()).toBeDefined();expect(mocks.repos).not.toHaveBeenCalled()
})
it('stays absent and stops new reads when disabled, including during an in-flight snapshot',async()=>{
  mocks.state.prefs.modules.delivery=false;await render()
  expect(dom.host.querySelector('.delivery-bar')).toBeNull();expect(mocks.repos).not.toHaveBeenCalled();expect(mocks.read).not.toHaveBeenCalled()
  mocks.state.prefs.modules.delivery=true
  let finish!:(value:DeliverySnapshot)=>void;mocks.read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  await render();await act(async()=>toggle().click())
  mocks.state.prefs.modules.delivery=false;await render()
  await act(async()=>finish(fixture()));expect(dom.host.querySelector('.delivery-bar')).toBeNull()
  const calls=mocks.read.mock.calls.length
  await act(async()=>window.dispatchEvent(new Event('focus')));expect(mocks.read).toHaveBeenCalledTimes(calls)
})
it('stays collapsed without network work, then shows the team pipeline with real checkbox and stage filtering',async()=>{
  await render();expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(mocks.read).not.toHaveBeenCalled();expect(mocks.repos).not.toHaveBeenCalled()
  await act(async()=>toggle().click())
  expect(toggle().getAttribute('aria-expanded')).toBe('true');expect(mocks.read).toHaveBeenCalledTimes(1)
  expect(dom.host.querySelectorAll('.delivery-stages button')).toHaveLength(6)
  expect(dom.host.textContent).toContain('Team feature');expect(dom.host.textContent).toContain('My feature')
  await act(async()=>dom.host.querySelector<HTMLInputElement>('.delivery-mine input')!.click())
  expect(dom.host.textContent).not.toContain('Team feature');expect(dom.host.textContent).toContain('My feature')
  expect(localStorage.getItem('apex.delivery.mine')).toBe('1');expect(mocks.read).toHaveBeenCalledTimes(1)
  const pr=dom.host.querySelector<HTMLButtonElement>('.delivery-stages [data-stage="pr"]')!
  await act(async()=>pr.click());expect(pr.getAttribute('aria-pressed')).toBe('true')
  expect(dom.host.querySelectorAll('.delivery-work')).toHaveLength(1);expect(dom.host.textContent).not.toContain('Local edits')
  await act(async()=>pr.click());expect(dom.host.querySelectorAll('.delivery-work')).toHaveLength(2)
})
it('hides Autofix badges by default for generic repos and labels them when explicitly opted in',async()=>{
  await render();await act(async()=>toggle().click())
  expect(dom.host.querySelector('.delivery-autofix')).toBeNull()
  expect(dom.host.querySelector<HTMLInputElement>('.delivery-mine input')?.getAttribute('role')).toBe('switch')

  await act(async()=>dom.root.render(<DeliveryBar showAutofix/>))
  const grade=dom.host.querySelector<HTMLElement>('.delivery-autofix')!
  expect(grade.textContent).toContain('Autofix risk B');expect(grade.title).toContain('risk level, not a quality score')
  expect(grade.title).toContain('current commit is unconfirmed')
  expect(dom.host.querySelector('.delivery-stages [data-stage="validated"] strong')?.textContent).toBe('0')
  expect(dom.host.textContent).toContain('Checks passed, review unconfirmed')
})
it('keeps the last state explicitly stale after a refresh error and collapses with Escape/focus restoration',async()=>{
  await render();await act(async()=>toggle().click())
  mocks.read.mockRejectedValueOnce(Error('Read unavailable'))
  const refresh=[...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent==='Refresh')!
  await act(async()=>refresh.click())
  expect(dom.host.querySelector('[role="alert"]')?.textContent).toContain('Read unavailable')
  expect(dom.host.querySelector('.delivery-work-list')?.getAttribute('data-stale')).toBe('true')
  await act(async()=>dom.host.querySelector('.delivery-panel')!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
  expect(dom.host.querySelector('.delivery-panel')).toBeNull();expect(document.activeElement).toBe(toggle())
})
it('ignores a late repository response after switching to another repository',async()=>{
  let finish!:(value:DeliverySnapshot)=>void
  mocks.read.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve})).mockResolvedValueOnce({...fixture(),repository:other,items:[item('other','pr',false,'Other repository work')]})
  await render();await act(async()=>toggle().click())
  const select=dom.host.querySelector<HTMLSelectElement>('select')!
  await act(async()=>{select.value=other.id;select.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(dom.host.textContent).toContain('Other repository work')
  await act(async()=>finish(fixture()))
  expect(dom.host.textContent).toContain('Other repository work');expect(dom.host.textContent).not.toContain('My feature')
})
it('stops polling/focus refresh while collapsed',async()=>{try {
    await render();await act(async()=>toggle().click())
    const calls=mocks.read.mock.calls.length
    await act(async()=>toggle().click())
    await act(async()=>vi.advanceTimersByTimeAsync(120000))
    await act(async()=>window.dispatchEvent(new Event('focus')))
    expect(mocks.read).toHaveBeenCalledTimes(calls)
  }finally{vi.useRealTimers()}
})
it('does not turn unavailable GitHub data into zero production work in the glance summary',async()=>{
  const value=fixture();value.remoteUnavailable=true;value.viewer=undefined;value.environments={staging:{},production:{}};value.items=value.items.filter(item=>item.local)
  mocks.read.mockResolvedValue(value)
  await render();await act(async()=>toggle().click())
  const production=dom.host.querySelector<HTMLButtonElement>('.delivery-stages [data-stage="production"]')!
  expect(production.disabled).toBe(true);expect(production.querySelector('strong')?.textContent).toBe('?')
  await act(async()=>toggle().click())
  expect(dom.host.querySelector('.delivery-collapsed-summary')?.textContent).toContain('GitHub unverified')
  expect(dom.host.querySelector('.delivery-collapsed-summary')?.textContent).not.toContain('0 in production')
})

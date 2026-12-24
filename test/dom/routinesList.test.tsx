// @vitest-environment jsdom
import {act} from 'react'
import {beforeEach,expect,it,vi} from 'vitest'
import {useDomHost} from './helpers'
import {RecurrencesPanel} from '../../src/renderer/src/components/RecurrencesPanel'
import {SidebarTools} from '../../src/renderer/src/components/SidebarTools'
import type {RoutinesView,RoutineView} from '../../src/shared/localRoutines'

const mocks=vi.hoisted(()=>({state:{} as any,select:vi.fn(),toast:vi.fn(),api:{localRecurrences:vi.fn(async()=>[]),cloudRecurrences:vi.fn(async()=>({tasks:[],checkedAt:1})),
  launchdJobs:vi.fn(async()=>[{label:'com.example.check',when:'Every 2 h',health:'bad',note:'Last exit code 1'}]),routineAction:vi.fn(async()=>undefined)}}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(select:any)=>select(mocks.state),api:mocks.api,select:mocks.select,toast:mocks.toast}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
vi.mock('../../src/renderer/src/components/TestWallet',()=>({TestWallet:()=>null}))
const dom=useDomHost()
const routine=(id:string,patch:Partial<RoutineView>={}):RoutineView=>({id,name:id,targetId:`${id}-conversation`,cron:'10 */4 * * *',enabled:true,health:'ok',next:Date.now()+3_600_000,runs:[{slot:1,state:'ok',at:1,endedAt:2}],...patch})
const show=async(routines:RoutinesView,close=vi.fn())=>{mocks.state={accounts:[],prefs:{},sessions:[{id:'Health-conversation',title:'Ops desk'}],routines};await act(async()=>dom.root.render(<RecurrencesPanel close={close}/>));return close}
beforeEach(()=>{HTMLDialogElement.prototype.showModal=vi.fn();for(const mock of [mocks.select,mocks.toast,mocks.api.routineAction,mocks.api.cloudRecurrences])mock.mockClear()})

it('opens on this Mac and says at a glance that all is well',async()=>{
  await show({routines:[routine('Health')],launch:[{id:'watch',title:'Inbox watch',at:1,health:'ok'}]})
  const text=dom.host.textContent!
  expect(text).toContain('All good');expect(text).toContain('Ops desk · Every 4 h at :10');expect(text).toContain('Every time Apex opens');expect(text).toContain('Inbox watch')
  expect(text).toContain('com.example.check');expect(text).toContain('Last exit code 1');expect(mocks.api.cloudRecurrences).not.toHaveBeenCalled()
})
it('names what starts outside Apex in the user’s words, and lists what runs elsewhere',async()=>{
  await show({routines:[routine('Health')],launch:[],names:[{label:'com.example.check',name:'Backup check',when:'Ignored, macOS knows'},{label:'server:watch',name:'Server watch',when:'Server, every 5 min'},{label:'com.example.gone',name:'Retired job'}]})
  const rows=[...dom.host.querySelectorAll('details[open] li')].map(row=>row.textContent)
  expect(rows).toEqual(['Backup checkEvery 2 h · Last exit code 1','Server watchServer, every 5 min']);expect(dom.host.textContent).toContain('Outside Apex (2)')
})
it('puts what failed first with its reason, and opens, switches off or runs a routine',async()=>{
  const close=await show({routines:[routine('Health'),routine('Radar',{health:'bad',note:'No network.'})],launch:[{id:'watch',title:'Inbox watch',health:'bad',note:'Signed out.'}]})
  expect(dom.host.querySelector('.routines-summary')!.textContent).toContain('2 need you')
  const [first,second]=dom.host.querySelectorAll('.routines-rows li')
  expect(first.textContent).toContain('Radar');expect(first.textContent).toContain('No network.')
  await act(async()=>[...first.querySelectorAll('button')].find(button=>button.textContent==='Run now')!.click())
  await act(async()=>second.querySelector<HTMLInputElement>('[role="switch"]')!.click())
  expect(mocks.api.routineAction.mock.calls).toEqual([['Radar','run'],['Health','off']])
  mocks.api.routineAction.mockRejectedValueOnce(Error('Busy.'))
  await act(async()=>[...first.querySelectorAll('button')].find(button=>button.textContent==='Run now')!.click());expect(mocks.toast).toHaveBeenCalledWith('Busy.')
  await act(async()=>second.querySelector<HTMLButtonElement>('.activity-conversation')!.click())
  expect(close).toHaveBeenCalled();expect(mocks.select).toHaveBeenCalledWith('Health-conversation')
})
it('says the state of each routine in words, and folds away the ones that are finished or off',async()=>{
  const run={slot:1,state:'ok' as const,at:1,endedAt:2}
  await show({routines:[routine('Health',{runs:[{...run,resumed:true}]}),routine('Radar',{health:'running',runs:[{slot:1,state:'running',at:1}]}),routine('Fresh',{health:'new',runs:[]}),
    routine('Once',{cron:undefined,at:1,health:'off',next:undefined}),routine('Paused',{enabled:false,health:'off',next:undefined})],launch:[]})
  const states=(selector:string)=>[...dom.host.querySelectorAll(selector)].map(node=>node.textContent)
  expect(states('.routines > ul .routines-name')).toEqual(['RadarRunning','HealthOK','FreshNot run yet'])
  const folded=[...dom.host.querySelectorAll('details')].find(node=>node.textContent!.includes('Finished or off (2)'))!
  expect(folded.open).toBe(false);expect([...folded.querySelectorAll('.routines-name')].map(node=>node.textContent)).toEqual(['OnceFinished','PausedOff'])
  expect(dom.host.querySelector('.routines-summary')!.textContent).toContain('3 active routines · 1 running')
  expect(dom.host.textContent).toContain('relaunched after an interruption')
})
it('keeps Routines in view with their state as soon as Apex runs one, without pinning it',async()=>{
  const open=vi.fn(),shown=async(routines?:RoutinesView)=>{mocks.state={prefs:{},routines};await act(async()=>dom.root.render(<SidebarTools onSchedule={open}>{()=>null}</SidebarTools>));return [...dom.host.querySelectorAll<HTMLButtonElement>('.sidebar-shortcuts button')]}
  expect(await shown()).toEqual([]);expect(await shown({routines:[],launch:[]})).toEqual([])
  expect((await shown({routines:[routine('Health')],launch:[]})).map(button=>button.getAttribute('aria-label'))).toEqual(['Routines · all good'])
  expect((await shown({routines:[routine('Health',{health:'unsure'})],launch:[]}))[0].getAttribute('aria-label')).toBe('Routines · 1 without a verdict')
  const [button]=await shown({routines:[routine('Health',{health:'bad'}),routine('Radar',{health:'running'})],launch:[]})
  expect(button.getAttribute('aria-label')).toBe('Routines · 1 to check · 1 running');expect(dom.host.querySelector('[aria-label="Pin Routines"]')).toBeNull()
  await act(async()=>button.click());expect(open).toHaveBeenCalledOnce()
})
it('counts problems on the Routines button, and shows nothing when all is well or before the first load',async()=>{
  const badge=async(routines?:RoutinesView)=>{mocks.state={prefs:{},routines};await act(async()=>dom.root.render(<SidebarTools onSchedule={()=>{}}>{()=>null}</SidebarTools>));return dom.host.querySelector('.sidebar-shortcuts .routines-badge')?.textContent}
  expect(await badge()).toBeUndefined();expect(await badge({routines:[routine('Health')],launch:[]})).toBeUndefined()
  expect(await badge({routines:[routine('Health',{health:'bad'}),routine('Quiet',{health:'unsure'})],launch:[],problem:'Unreadable.'})).toBe('2')
})

// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'

const mocks=vi.hoisted(()=>({state:{} as any,cloudOverview:vi.fn().mockResolvedValue([]),resume:vi.fn().mockResolvedValue({started:1,failed:0,uncertain:0}),forget:vi.fn().mockResolvedValue(undefined),dismiss:vi.fn().mockResolvedValue(undefined),cancel:vi.fn().mockResolvedValue(undefined)}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(selector:any)=>selector(mocks.state),api:{cloudOverview:mocks.cloudOverview,cloudTasks:vi.fn(),resumeInterrupted:mocks.resume,forgetInterrupted:mocks.forget,dismissInterrupted:mocks.dismiss,cancelInterrupted:mocks.cancel},interrupt:vi.fn(),openActivity:vi.fn(),select:vi.fn(),toast:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr})}))
vi.mock('../../src/renderer/src/components/Badge',()=>({Badge:()=>null}))
vi.mock('../../src/renderer/src/components/AgentActivity',()=>({AgentActivity:()=>null}))
vi.mock('../../src/renderer/src/components/LocalStopButton',()=>({LocalStopButton:()=>null}))

const NOW=Date.UTC(2026,11,4,20,0)
const session=(id:string,patch:Record<string,unknown>)=>({id,title:id,accountId:'cli',cwd:'/work',pinned:false,archived:false,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,lastActivityAt:NOW,...patch})
const dom = useDomHost({ afterUnmount: () => vi.useRealTimers() })
beforeEach(()=>{vi.useFakeTimers({now:NOW,toFake:['Date']})
  HTMLDialogElement.prototype.showModal ??= function(this:HTMLDialogElement){this.open=true}
  mocks.state={statuses:{},backgrounds:{},attentionErrors:{},accounts:[],sessions:[
    session('running',{status:'running'}),
    session('just done',{lastActivityAt:NOW-12*60_000}),
    session('archived done',{archived:true,lastActivityAt:NOW-30*60_000}),
    session('yesterday',{lastActivityAt:NOW-2*60*60_000})]}})

it('lists conversations that finished in the last hour under the running ones, newest first',async()=>{
  const {ActivityPanel}=await import('../../src/renderer/src/components/ActivityPanel')
  await act(async()=>dom.root.render(<ActivityPanel/>))
  const finished=[...dom.host.querySelectorAll('[data-activity="finished"] li')].map(li=>li.textContent)
  expect(finished).toEqual(['just doneFinished · 12 min ago','archived doneFinished · 30 min ago'])
  expect(dom.host.textContent).toContain('running')
  expect(dom.host.textContent).not.toContain('yesterday')
  // Empty Cloud section is hidden by default (and no 45s auto-poll).
  expect(dom.host.textContent).not.toContain('Tracked cloud sessions')
  expect(mocks.cloudOverview).toHaveBeenCalledTimes(1)
})

it('embeds RecoveryList, supports filter chips, and caps Finished rows to 5 with Show all toggle',async()=>{
  mocks.cloudOverview.mockClear()
  mocks.state.recovery={
    resuming:false,
    conversations:[{id:'int-1',title:'Interrupted build',provider:'claude',accountId:null,at:NOW-5*60_000,status:'pending',stale:false,uncertain:false}]
  }
  mocks.state.sessions=[
    session('running',{status:'running'}),
    ...Array.from({length:7},(_,i)=>session(`done-${i}`,{lastActivityAt:NOW-(i+1)*60_000}))
  ]
  const {ActivityPanel}=await import('../../src/renderer/src/components/ActivityPanel')
  await act(async()=>dom.root.render(<ActivityPanel/>))
  expect(dom.host.querySelector('[data-activity="interrupted"]')?.textContent).toContain('Interrupted build')
  expect(dom.host.querySelectorAll('[data-activity="finished"] li')).toHaveLength(5)
  const showAll=dom.host.querySelector<HTMLButtonElement>('.activity-show-all')!
  expect(showAll.textContent).toBe('Show all (7)')
  await act(async()=>showAll.click())
  expect(dom.host.querySelectorAll('[data-activity="finished"] li')).toHaveLength(7)
  // Filter to Interrupted hides local finished list and keeps interrupted work visible.
  const interruptedChip=[...dom.host.querySelectorAll<HTMLButtonElement>('.activity-filter-chip')].find(b=>b.textContent?.includes('Interrupted'))!
  await act(async()=>interruptedChip.click())
  expect(dom.host.querySelector('[data-activity="interrupted"]')).not.toBeNull()
  expect(dom.host.querySelector('[data-activity="finished"]')).toBeNull()
})

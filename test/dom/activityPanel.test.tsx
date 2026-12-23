// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'

const mocks=vi.hoisted(()=>({state:{} as any,pending:vi.fn().mockResolvedValue([]),respond:vi.fn(),listeners:new Set<(event:any)=>void>(),cloudOverview:vi.fn().mockResolvedValue([]),resume:vi.fn().mockResolvedValue({started:1,failed:0,uncertain:0}),forget:vi.fn().mockResolvedValue(undefined),dismiss:vi.fn().mockResolvedValue(undefined),cancel:vi.fn().mockResolvedValue(undefined)}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(selector:any)=>selector(mocks.state),respond:mocks.respond,api:{pendingRequests:mocks.pending,onEvent:(listener:(event:any)=>void)=>{mocks.listeners.add(listener);return ()=>mocks.listeners.delete(listener)},cloudOverview:mocks.cloudOverview,cloudTasks:vi.fn(),resumeInterrupted:mocks.resume,forgetInterrupted:mocks.forget,dismissInterrupted:mocks.dismiss,cancelInterrupted:mocks.cancel},interrupt:vi.fn(),openActivity:vi.fn(),select:vi.fn(),toast:vi.fn()}))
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

it('answers a waiting conversation in place, even one never opened, and drops the card once answered',async()=>{
  const question={requestId:'q1',toolName:'AskUserQuestion',input:{questions:[{question:'Which branch?',header:'Branch',options:[{label:'main'},{label:'dev'}]}]}}
  mocks.pending.mockReset().mockResolvedValue([question])
  mocks.state.sessions=[session('asks',{status:'waiting'}),session('works',{status:'running'})]
  const {ActivityPanel}=await import('../../src/renderer/src/components/ActivityPanel')
  await act(async()=>dom.root.render(<ActivityPanel/>))
  expect(mocks.pending.mock.calls).toEqual([['asks']])
  const card=()=>dom.host.querySelector('.activity-requests')
  expect(card()?.textContent).toContain('Which branch?')
  const button=(label:string)=>[...card()!.querySelectorAll<HTMLButtonElement>('button')].find(item=>item.textContent===label)!
  expect(button('Répondre').disabled).toBe(true)
  await act(async()=>button('dev').click())
  // Another request arriving keeps the choice made so far; one for another conversation is not read here.
  const second={requestId:'q2',toolName:'Bash',input:{command:'git push'}},event=(sessionId:string,type:string)=>act(async()=>{for(const listener of [...mocks.listeners])listener({type:'session',sessionId,event:{type}})})
  mocks.pending.mockResolvedValue([question,second])
  await event('asks','permission');await event('works','permission');await event('asks','status')
  expect(mocks.pending).toHaveBeenCalledTimes(2)
  expect(card()?.querySelectorAll('.card')).toHaveLength(2)
  await act(async()=>button('Répondre').click())
  expect(mocks.respond).toHaveBeenCalledWith('asks','q1',{behavior:'allow',updatedInput:expect.objectContaining({answers:{'Which branch?':'dev'}})})
  // Settled: its card leaves at once while the other request still waits.
  mocks.pending.mockResolvedValue([second])
  await event('asks','permission-cleared')
  expect(card()?.textContent).not.toContain('Which branch?')
  mocks.pending.mockResolvedValue([])
  await event('asks','permission-cleared')
  expect(card()).toBeNull()
})

it('keeps the row usable when the request cannot be read, and stops reading once closed',async()=>{
  mocks.pending.mockReset().mockRejectedValue(new Error('gone'))
  mocks.state.sessions=[session('asks',{status:'waiting'})]
  const {ActivityPanel}=await import('../../src/renderer/src/components/ActivityPanel')
  await act(async()=>dom.root.render(<ActivityPanel/>))
  expect(dom.host.querySelector('.activity-requests')).toBeNull()
  expect(dom.host.textContent).toContain('Open thread')
  await act(async()=>dom.root.render(null))
  expect(mocks.listeners.size).toBe(0)
})

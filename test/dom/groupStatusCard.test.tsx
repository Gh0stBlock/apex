// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import type {SessionSummary} from '../../src/shared/types'
import type {GroupStatusSnapshot} from '../../src/shared/groupStatus'
import {ConversationRow} from '../../src/renderer/src/components/ConversationRow'
import {OrganizerMergeProgress,resetGroupStatusCache} from '../../src/renderer/src/components/GroupMergeProgress'

const mocks=vi.hoisted(()=>({status:vi.fn(),select:vi.fn(),open:vi.fn(async()=>{}),state:{statuses:{},backgrounds:{},unread:{},attentionErrors:{},prefs:{language:'en'}} as any}))
vi.mock('../../src/renderer/src/store',()=>({
  api:{groupStatus:mocks.status,openExternal:mocks.open,pullRequests:async()=>({pullRequests:[],unavailable:0}),localServers:async()=>({servers:[],checkedAt:1,unavailable:false,truncated:false}),detach:vi.fn()},
  select:mocks.select,toast:vi.fn(),useApp:(select:any)=>select(mocks.state),getState:()=>mocks.state
}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(text:string)=>text}))

const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})
const organizer=summary('organizer',{title:'Feature organizer'})
const members=[summary('merged',{title:'Merged worker',lastActivityAt:5}),summary('ready',{title:'Ready worker',lastActivityAt:3}),summary('blocked',{title:'Blocked worker',lastActivityAt:1})]
const snapshot:GroupStatusSnapshot={organizerId:'organizer',checkedAt:Date.now(),truncated:false,warnings:[],members:[
  {id:'merged',branch:'feature/merged',pr:{number:3,url:'https://github.com/team/app/pull/3',state:'merged',base:'dev',checks:'SUCCESS',review:'',mergeState:'UNKNOWN',localDiffers:false}},
  {id:'ready',branch:'feature/ready',ship:{round:2,running:false,interrupted:false,legacy:false,blocking:false,verdict:'vide',grade:'B',final:true,stopped:false,commitsAfter:false,captures:{count:3,at:Date.now(),stale:false}}},
  {id:'blocked',branch:'feature/blocked'}]}
let root:Root,host:HTMLDivElement,onClose:ReturnType<typeof vi.fn<()=>void>>
const render=(pinned=false)=>act(async()=>root.render(<ConversationRow s={organizer} account={undefined} active={false} status="idle" unread={false} renaming={false} onRenamed={()=>{}} onMenu={()=>{}} onDragging={()=>{}}
  group={{count:3,expanded:false,working:false,attention:true,unread:false,onToggle:()=>{},members,statusPinned:pinned,onStatusClose:onClose}}/>))
const row=()=>host.querySelector<HTMLElement>('[data-session-id="organizer"]')!
const groupPill=()=>host.querySelector<HTMLElement>('.row-group')!
const card=()=>document.querySelector<HTMLElement>('.group-status-card')
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.useFakeTimers();resetGroupStatusCache();mocks.status.mockReset().mockResolvedValue(snapshot);mocks.select.mockReset();mocks.open.mockClear();onClose=vi.fn<()=>void>()
  mocks.state.statuses={blocked:'waiting'}
  vi.stubGlobal('IntersectionObserver',class {observe(){} disconnect(){}})
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.useRealTimers();vi.unstubAllGlobals();vi.restoreAllMocks()})

it('opens on hover intent over the group count pill (not the whole row) and presents milestones in a table',async()=>{
  await render()
  expect(row().title).toContain('Feature organizer')
  // Hovering the row body does not open the floating table or call groupStatus.
  await act(async()=>row().dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:document.body})))
  await act(async()=>vi.advanceTimersByTimeAsync(400))
  expect(card()).toBeNull();expect(mocks.status).not.toHaveBeenCalled()
  // Hovering the .row-group count pill opens the card after the intent delay.
  await act(async()=>groupPill().dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:document.body})))
  expect(card()).toBeNull()
  await act(async()=>vi.advanceTimersByTimeAsync(360))
  expect(card()).not.toBeNull();expect(mocks.status).toHaveBeenCalledWith('organizer')
  const titles=[...card()!.querySelectorAll('.group-status-title')].map(node=>node.textContent)
  expect(titles).toEqual(['Blocked worker','Ready worker','Merged worker'])
  expect(card()!.textContent).toContain('Waiting for your answer');expect(card()!.textContent).toContain('Ready for your review');expect(card()!.textContent).toContain('Merged into dev')
  expect(card()!.querySelector('.group-status-summary')?.textContent).toBe('1 need your attention · 1 to review')
  expect([...card()!.querySelectorAll('thead th')].map(node=>node.textContent)).toEqual(['Conversation','Progress','PR'])
  expect(card()!.querySelector('progress')?.getAttribute('aria-label')).toBe('1 / 1 PRs merged')
  expect(card()!.textContent).not.toContain('Unverified')
  const ready=card()!.querySelectorAll('.group-status-member')[1]
  expect(ready.querySelector('th')?.getAttribute('scope')).toBe('row')
  expect(ready.textContent).toContain('Review · round 2 · B')
  expect(host.querySelector('.row-group')?.getAttribute('aria-describedby')).toBe(card()!.querySelector('.group-status-summary')?.id)
})
it('stays open while the pointer moves into the card and closes after leaving both',async()=>{
  await render()
  await act(async()=>groupPill().dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:document.body})))
  await act(async()=>vi.advanceTimersByTimeAsync(360))
  await act(async()=>groupPill().dispatchEvent(new MouseEvent('mouseout',{bubbles:true,relatedTarget:card()})))
  await act(async()=>card()!.dispatchEvent(new MouseEvent('mouseover',{bubbles:true,relatedTarget:groupPill()})))
  await act(async()=>vi.advanceTimersByTimeAsync(400))
  expect(card()).not.toBeNull()
  await act(async()=>card()!.dispatchEvent(new MouseEvent('mouseout',{bubbles:true,relatedTarget:document.body})))
  await act(async()=>vi.advanceTimersByTimeAsync(250))
  expect(card()).toBeNull()
})
it('opens pinned from the context action with focus, opens a member without selecting the organizer, and closes on Escape',async()=>{
  await render(true)
  expect(card()).not.toBeNull();expect(document.activeElement).toBe(card())
  await act(async()=>card()!.querySelector<HTMLButtonElement>('.group-status-title')!.click())
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('blocked');expect(onClose).toHaveBeenCalled()
  // The sidebar clears its pinned request on close; choosing the action again pins a new card.
  await render(false);await render(true)
  expect(card()).not.toBeNull()
  await act(async()=>card()!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
  expect(card()).toBeNull()
})
it('keeps live activity visible and labels Git/PR/SHIP as unverified when evidence cannot be read',async()=>{
  mocks.status.mockRejectedValue(Error('unavailable'))
  await render(true)
  expect(card()!.textContent).toContain('Waiting for your answer')
  expect(card()!.textContent).toContain('Group data unavailable')
  expect(card()!.querySelector('.group-status-list')!.textContent).not.toContain('Merged into dev')
})
it('labels a cached group state as last known when a refresh fails',async()=>{
  await render(true)
  expect(card()!.querySelector('.group-status-list')!.textContent).toContain('Merged into dev')
  await act(async()=>root.unmount());root=createRoot(host)
  await vi.advanceTimersByTimeAsync(61_000)
  mocks.status.mockRejectedValue(Error('unavailable'))
  await render(true)
  expect(card()!.querySelector('.group-status-list')!.textContent).toContain('Merged into dev');expect(card()!.textContent).toContain('Last known state')
})
it('shows a native plan and counts the same PR only once across conversations',async()=>{
  const pr=snapshot.members[0].pr!
  mocks.status.mockResolvedValue({...snapshot,pullRequests:[pr,{...pr,number:4,url:'https://github.com/team/app/pull/4',state:'closed'}],members:snapshot.members.map(member=>member.id==='ready'?{...member,pullRequests:[pr],plan:[{label:'Verify receipts',status:'in_progress'}]}:member)})
  await render(true)
  expect(card()!.textContent).toContain('Verify receipts')
  expect(card()!.textContent).toContain('0/1 plan steps')
  expect(card()!.querySelector('progress')?.getAttribute('aria-label')).toBe('1 / 2 PRs merged')
})
it('shows the actual merge target and retains activity when no PR is assigned',async()=>{
  mocks.status.mockResolvedValue({...snapshot,members:snapshot.members.map(member=>member.pr?{...member,pr:{...member.pr,base:'main'}}:member)})
  await render(true)
  expect(card()!.querySelector('.group-status-pr')?.textContent).toContain('Merged · main')
  expect(card()!.textContent).toContain('Waiting for your answer')
  expect(card()!.textContent).not.toContain('Unverified')
})
it('opens the linked PR without selecting the organizer and closes with the table button',async()=>{
  await render(true)
  await act(async()=>card()!.querySelector<HTMLButtonElement>('.group-status-pr')!.click())
  expect(mocks.open).toHaveBeenCalledExactlyOnceWith('https://github.com/team/app/pull/3')
  expect(mocks.select).not.toHaveBeenCalled();expect(card()).not.toBeNull()
  await act(async()=>card()!.querySelector<HTMLButtonElement>('.group-status-close')!.click())
  expect(card()).toBeNull();expect(onClose).toHaveBeenCalled()
})
it('fits the wider table inside the viewport when there is not enough room beside the sidebar',async()=>{
  vi.stubGlobal('innerWidth',1024);vi.stubGlobal('innerHeight',768)
  vi.spyOn(HTMLElement.prototype,'offsetWidth','get').mockReturnValue(960)
  vi.spyOn(HTMLElement.prototype,'offsetHeight','get').mockReturnValue(600)
  vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockReturnValue({left:16,right:270,top:600,bottom:630,width:254,height:30,x:16,y:600,toJSON:()=>({})})
  await render(true)
  expect(card()!.style.left).toBe('52px');expect(card()!.style.top).toBe('156px')
  expect(card()!.querySelector('.group-status-table-scroll')?.getAttribute('tabindex')).toBe('0')
})
it('renders nothing from OrganizerMergeProgress when snapshot has 0 PRs and no error',async()=>{
  mocks.status.mockResolvedValueOnce({organizerId:'empty',checkedAt:Date.now(),truncated:false,warnings:[],members:[{id:'m1'}]})
  await act(async()=>root.render(<OrganizerMergeProgress id="empty" signature="m1"/>))
  expect(host.querySelector('.organizer-progress')).toBeNull()
})

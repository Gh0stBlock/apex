// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import type {SessionSummary} from '../../src/shared/types'
import {Sidebar} from '../../src/renderer/src/components/Sidebar'
import * as activityRules from '../../src/shared/activity'
import * as categoryRules from '../../src/shared/categories'
import * as orderRules from '../../src/shared/conversationOrder'
import * as groupRules from '../../src/shared/coordination'
import {spendingWeek} from '../../src/shared/apiSpending'

const mocks=vi.hoisted(()=>({state:{} as any,move:vi.fn(),select:vi.fn(),setUnread:vi.fn(),setPrefs:vi.fn(),resume:vi.fn(),update:vi.fn(),expand:vi.fn(),toast:vi.fn(),rendered:[] as string[]}))
vi.mock('../../src/renderer/src/store',()=>({
  useApp:(select:any)=>select(mocks.state),getState:()=>mocks.state,select:mocks.select,
  api:{resumeInterrupted:mocks.resume,setPrefs:mocks.setPrefs,moveConversation:mocks.move,setUnread:mocks.setUnread,pullRequests:async()=>({pullRequests:[],unavailable:0})},
  forkSession:vi.fn(),newSession:vi.fn(),newProjectConversation:vi.fn(),openConversations:vi.fn(),openProjects:vi.fn(),openAccounts:vi.fn(),openActivity:vi.fn(),placeConversation:vi.fn(),
  setCategoryCollapsed:(id:string,value:boolean)=>{const prefs=mocks.state.prefs;prefs.collapsedCategories={...prefs.collapsedCategories,[id]:value}},
  setOrganizerExpanded:mocks.expand,setPinnedCollapsed:(value:boolean)=>{mocks.state.prefs={...mocks.state.prefs,pinnedCollapsed:value}},setSearch:vi.fn(),toast:mocks.toast,toggleArchived:vi.fn(),updateSession:mocks.update
}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(text:string)=>text}))
vi.mock('../../src/renderer/src/components/TestWallet',()=>({TestWallet:()=>null}))
vi.mock('../../src/renderer/src/components/UpdateControl',()=>({UpdateControl:()=>null}))
vi.mock('../../src/renderer/src/components/SidebarResizer',()=>({SidebarResizer:()=>null}))
// Every row render reads its pull requests once: this counts row renders by conversation id.
vi.mock('../../src/renderer/src/components/PullRequestBadge',async original=>{
  const real=await original<typeof import('../../src/renderer/src/components/PullRequestBadge')>()
  return {...real,usePullRequests:(...args:Parameters<typeof real.usePullRequests>)=>{mocks.rendered.push(args[1]);return real.usePullRequests(...args)}}
})

const dom = useDomHost({ observers: true })
const now=Date.now(),day=86400000
const session=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:now,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'dev',...patch})
const render=()=>act(async()=>dom.root.render(<Sidebar onRecurrences={()=>{}}/>))
const rows=(selector='[data-category="dev"]')=>[...dom.host.querySelector(selector)!.querySelectorAll<HTMLElement>('[data-session-id]')].map(row=>row.dataset.sessionId)
beforeEach(()=>{mocks.move.mockReset();mocks.select.mockReset();mocks.setUnread.mockReset();mocks.setUnread.mockResolvedValue(undefined);localStorage.clear()
  mocks.state={sessions:[],accounts:[],statuses:{},unread:{},attentionErrors:{},backgrounds:{},activeId:null,search:'',showArchived:false,projects:[],workspace:'conversations',activeProjectId:null,prefs:{language:'en'}}})

it('promotes live status above a saved manual order, lowers completed work and moves existing row nodes',async()=>{
  mocks.state.sessions=[session('done'),session('resumed',{lastActivityAt:now-20*day}),session('other-work',{status:'running',lastActivityAt:now-21*day})]
  const order=['done','resumed','other-work']
  mocks.state.prefs.conversationOrders={'active:dev':order}
  await render();expect(rows()).toEqual(['other-work','done','resumed'])
  const node=dom.host.querySelector('[data-session-id="resumed"]')
  mocks.state.statuses={resumed:'running'}
  await render();expect(rows()).toEqual(['resumed','other-work','done'])
  expect(dom.host.querySelector('[data-session-id="resumed"]')).toBe(node)
  mocks.state.sessions=mocks.state.sessions.map((item:SessionSummary)=>({...item,lastSignalAt:Date.now()+1000}))
  await render();expect(rows()).toEqual(['resumed','other-work','done'])
  mocks.state.statuses={resumed:'idle'}
  await render();expect(rows()).toEqual(['other-work','done','resumed'])
  expect(dom.host.querySelector('[data-session-id="resumed"]')).toBe(node)
  expect(mocks.state.prefs.conversationOrders['active:dev']).toBe(order)
  expect(mocks.move).not.toHaveBeenCalled()
})
it('promotes an older active conversation before the 15-row cutoff and does not let date headings bury it',async()=>{
  mocks.state.sessions=[...Array.from({length:16},(_,index)=>session(`finished-${index}`,{lastActivityAt:now-index})),session('old-active',{status:'running',lastActivityAt:now-30*day})]
  await render()
  expect(rows()).toHaveLength(15);expect(rows()[0]).toBe('old-active')
  expect(dom.host.querySelector('[data-category="dev"] h4')?.textContent).toBe('In progress')
  const more=dom.host.querySelector<HTMLButtonElement>('[aria-label="Show more in Dev"]')!
  await act(async()=>more.click())
  expect(rows()).toHaveLength(17);expect(rows()[0]).toBe('old-active')
})
it.each([false,true])('reopens only the folded folder at its first page (archived: %s)',async archived=>{
  const folder='folder:11111111-1111-4111-8111-111111111111'
  const selector=`[data-category="${folder}"]`
  mocks.state.prefs.customFolders=[{id:folder,name:'Research'}]
  mocks.state.showArchived=archived
  mocks.state.sessions=Array.from({length:30},(_,i)=>[
    session(`research-${i}`,{categoryOverride:folder,archived,lastActivityAt:now-i}),
    session(`dev-${i}`,{archived,lastActivityAt:now-i})
  ]).flat()
  await render()
  const firstPage=rows(selector)
  expect(firstPage).toHaveLength(15)
  const click=async(target:string)=>{
    await act(async()=>dom.host.querySelector<HTMLButtonElement>(target)!.click())
    await render()
  }
  await click('[data-category="dev"] .show-more')
  await click(`${selector} .show-more`)
  expect(rows(selector)).toHaveLength(30)
  await click(`${selector} .category-toggle`)
  expect(dom.host.querySelector(selector)?.getAttribute('data-expanded')).toBe('false')
  await click(`${selector} .category-toggle`)
  expect(dom.host.querySelector(selector)?.getAttribute('data-expanded')).toBe('true')
  expect(rows(selector)).toEqual(firstPage)
  expect(rows()).toHaveLength(30)
  await click(`${selector} .show-more`)
  expect(rows(selector)).toHaveLength(30)
})
it('promotes a folded organizer for active descendants while preserving explicit folding and child creation order',async()=>{
  mocks.state.sessions=[session('done'),session('organizer',{lastActivityAt:now-10*day}),session('first-child',{coordinatorId:'organizer',createdAt:1,lastActivityAt:now-11*day}),session('active-child',{coordinatorId:'organizer',createdAt:2,status:'running',lastActivityAt:now-12*day,categoryOverride:'productivite'})]
  mocks.state.activeId='active-child'
  mocks.state.prefs={language:'en',conversationOrders:{'active:dev':['done','organizer']},collapsedOrganizers:['organizer']}
  await render();expect(rows()).toEqual(['organizer','done'])
  expect(dom.host.querySelector('[data-session-id="organizer"] .row-group')?.getAttribute('aria-expanded')).toBe('false')
  mocks.state.prefs={...mocks.state.prefs,collapsedOrganizers:[],expandedOrganizers:['organizer']}
  await render();expect(rows()).toEqual(['organizer','first-child','active-child','done'])
  mocks.state.statuses={'active-child':'idle'}
  await render();expect(rows()).toEqual(['done','organizer','first-child','active-child'])
})
it('keeps conversations pinned in a folder or group at its top, above live work and a manual order',async()=>{
  mocks.state.sessions=[session('recent'),session('work',{status:'running'}),session('fav-old',{pinnedInFolder:true,lastActivityAt:now-30*day}),session('global',{pinned:true}),
    session('organizer',{lastActivityAt:now-40*day}),session('child-a',{coordinatorId:'organizer',createdAt:1}),session('child-fav',{coordinatorId:'organizer',createdAt:2,pinnedInFolder:true})]
  mocks.state.prefs={language:'en',conversationOrders:{'active:dev':['recent','organizer','work','fav-old']},expandedOrganizers:['organizer']}
  await render()
  expect(rows()).toEqual(['fav-old','work','recent','organizer','child-fav','child-a'])
  expect(rows('.pinned-group')).toEqual(['global'])
  expect(dom.host.querySelector('[data-category="dev"] .category-time-heading')?.textContent).toContain('Pinned')
  expect(dom.host.querySelector('[data-session-id="fav-old"] .pin')).not.toBeNull()
  mocks.update.mockReset()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-session-id="recent"] .row-more')!.click())
  const item=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b=>b.textContent?.trim()===label)
  await act(async()=>item('Pin to top of folder')!.click())
  expect(mocks.update).toHaveBeenCalledWith('recent',{pinnedInFolder:true})
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-session-id="fav-old"] .row-more')!.click())
  expect(item('Unpin from folder')).toBeTruthy()
  await act(async()=>item('Épingler')!.click()) // the global pin (French source label under this mock)
  expect(mocks.update).toHaveBeenLastCalledWith('fav-old',{pinned:true,pinnedInFolder:false})
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-session-id="child-a"] .row-more')!.click())
  expect(item('Pin to top of group')).toBeTruthy()
})
it('uses confirmed background/switching activity without promoting waiting-only or disconnected work as running',async()=>{
  mocks.state.sessions=[session('done'),session('waiting',{status:'waiting',lastActivityAt:now-1}),session('disconnected',{lastActivityAt:now-2,background:{count:2,tasks:[],unconfirmed:true}}),session('background',{status:'error',lastActivityAt:now-10}),session('switching',{transition:'switching',lastActivityAt:now-9})]
  mocks.state.backgrounds={background:{count:1,tasks:[]}}
  await render();expect(rows()).toEqual(['switching','background','done','waiting','disconnected'])
})
it('keeps pins separate while promoting their active conversations',async()=>{
  mocks.state.sessions=[session('pin-done',{pinned:true}),session('pin-work',{pinned:true,status:'starting',lastActivityAt:now-10*day}),session('folder-work',{status:'running'})]
  await render()
  expect(rows('.pinned-group')).toEqual(['pin-work','pin-done'])
  expect(rows()).toEqual(['folder-work'])
})
it('applies the same work-first priority before project paging, including a grouped worker in another project',async()=>{
  mocks.state.workspace='projects';mocks.state.activeProjectId='feature';mocks.state.projects=[{id:'feature',name:'Feature'}]
  mocks.state.sessions=[...Array.from({length:16},(_,index)=>session(`done-${index}`,{projectId:'feature',lastActivityAt:now-index})),session('organizer',{projectId:'feature',lastActivityAt:now-10*day}),session('worker',{projectId:'other',coordinatorId:'organizer',status:'running',lastActivityAt:now-11*day})]
  mocks.state.prefs.collapsedOrganizers=['organizer']
  await render()
  expect(rows('.project-nav-conversations')).toHaveLength(15)
  expect(rows('.project-nav-conversations')[0]).toBe('organizer')
  expect(rows('.project-nav-conversations')).not.toContain('worker')
})
it('uses the visible sidebar order for arrow navigation and leaves editors alone',async()=>{
  mocks.state.sessions=[session('old',{lastActivityAt:now-100}),session('new',{lastActivityAt:now}),session('pinned',{pinned:true})]
  mocks.state.activeId='pinned'
  await render()
  await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(mocks.select).toHaveBeenLastCalledWith('new')
  mocks.state.activeId='new';await render()
  await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(mocks.select).toHaveBeenLastCalledWith('old')
  mocks.select.mockClear()
  const input=document.createElement('textarea');document.body.append(input)
  await act(async()=>input.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(mocks.select).not.toHaveBeenCalled();input.remove()
})
it('skips rows in folded folders when navigating with the arrow keys',async()=>{
  mocks.state.sessions=[session('first',{pinned:true}),session('hidden'),session('next',{categoryOverride:'operation'})]
  mocks.state.activeId='first';mocks.state.prefs.collapsedCategories={'dev':true}
  await render()
  await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true})))
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('next')
})
it('marks all conversations as seen without changing their waiting status, and reveals new activity',async()=>{
  mocks.state.sessions=[session('waiting',{status:'waiting'}),session('unread'),session('archived',{archived:true})]
  mocks.state.unread={unread:true,archived:true};mocks.state.prefs.collapsedCategories={'dev':true}
  await render()
  expect(dom.host.querySelector('[data-category="dev"] .category-attention')).toBeTruthy()
  const button=[...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(item=>item.textContent==='Mark all as seen')!
  await act(async()=>button.click())
  expect(mocks.setUnread).toHaveBeenCalledTimes(2)
  expect(mocks.setUnread).toHaveBeenCalledWith('unread',false);expect(mocks.setUnread).toHaveBeenCalledWith('archived',false)
  expect(dom.host.querySelector('[data-category="dev"] .category-attention')).toBeNull()
  expect(mocks.state.sessions[0].status).toBe('waiting')
  mocks.state.unread={};await dom.remount();await render()
  expect(dom.host.querySelector('[data-category="dev"] .category-attention')).toBeNull()
  mocks.state.sessions=mocks.state.sessions.map((item:SessionSummary)=>item.id==='waiting'?{...item,lastSignalAt:now+1}:item)
  await render();expect(dom.host.querySelector('[data-category="dev"] .category-attention')).toBeTruthy()
})
it('pins Tools shortcuts in selection order and moves them with Option and an arrow',async()=>{
  mocks.setPrefs.mockImplementation(async patch=>Object.assign(mocks.state.prefs,patch))
  await render()
  expect(dom.host.querySelector('.sidebar-shortcuts')).toBeNull()
  const pins=()=>[...dom.host.querySelectorAll('.sidebar-shortcuts button')].map(button=>button.getAttribute('aria-label'))
  const click=async(label:string)=>{
    await act(async()=>dom.host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());await render()
  }
  await click('Pin Artifacts');await click('Pin Routines')
  expect(pins()).toEqual(['Artifacts','Routines'])
  await act(async()=>dom.host.querySelector('.sidebar-shortcuts button')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',altKey:true,bubbles:true})))
  await render();expect(pins()).toEqual(['Routines','Artifacts'])
  await click('Unpin Routines');await click('Unpin Artifacts')
  expect(dom.host.querySelector('.sidebar-shortcuts')).toBeNull()
})

const item=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button=>button.textContent?.trim()===label)
const quick=()=>[...dom.host.querySelectorAll('.sidebar-shortcuts button')].map(button=>button.getAttribute('aria-label'))
it('keeps chosen conversations in quick access with their live state, up to a few, and lets go of removed ones',async()=>{
  mocks.setPrefs.mockImplementation(async patch=>Object.assign(mocks.state.prefs,patch));mocks.toast.mockReset()
  mocks.state.sessions=[session('manager'),...['a','b','c','d'].map(id=>session(id))]
  mocks.state.prefs.sidebarShortcuts=['conversation:gone','artifacts']
  await render();expect(quick()).toEqual(['Artifacts'])
  const choose=async(id:string,label:string)=>{
    await act(async()=>dom.host.querySelector<HTMLButtonElement>(`[data-session-id="${id}"] .row-more`)!.click())
    await act(async()=>item(label)!.click());await render()
  }
  await choose('manager','Add to quick access')
  expect(mocks.state.prefs.sidebarShortcuts).toEqual(['conversation:manager','artifacts']);expect(quick()).toEqual(['manager','Artifacts'])
  mocks.state.statuses={manager:'waiting'};await render();expect(quick()[0]).toBe('manager · Action needed')
  mocks.state.statuses={manager:'running'};await render();expect(quick()[0]).toBe('manager · Responding')
  mocks.state.statuses={};mocks.state.unread={manager:true};await render();expect(quick()[0]).toBe('manager · New reply')
  const button=dom.host.querySelector<HTMLButtonElement>('.shortcut-conversation')!
  await act(async()=>button.click());expect(mocks.select).toHaveBeenCalledWith('manager')
  for(const id of ['a','b','c'])await choose(id,'Add to quick access')
  await choose('d','Add to quick access')
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('Quick access holds 4 conversations at most. Remove one first.')
  expect(quick()).toEqual(['manager · New reply','a','b','c','Artifacts'])
  await act(async()=>dom.host.querySelector('.shortcut-conversation')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true})))
  await act(async()=>item('Remove from quick access')!.click());await render()
  expect(quick()).toEqual(['a','b','c','Artifacts'])
})
it('folds the pinned section to one line that still says what needs the user',async()=>{
  mocks.state.sessions=[session('pin-a',{pinned:true}),session('pin-b',{pinned:true}),session('child',{coordinatorId:'pin-b'}),session('other')]
  await render();expect(rows('.pinned-group')).toEqual(['pin-a','pin-b'])
  const toggle=()=>dom.host.querySelector<HTMLButtonElement>('.pinned-toggle')!
  expect(toggle().textContent).toBe('Pinned conversations2');expect(toggle().getAttribute('aria-expanded')).toBe('true')
  await act(async()=>toggle().click());await render()
  expect(rows('.pinned-group')).toEqual([]);expect(rows()).toEqual(['other']);expect(toggle().getAttribute('aria-expanded')).toBe('false')
  expect(toggle().querySelector('[role="img"]')).toBeNull()
  const signals=()=>[...toggle().querySelectorAll('[role="img"]')].map(node=>node.getAttribute('aria-label'))
  mocks.state.unread={child:true};await render();expect(signals()).toEqual(['New reply'])
  mocks.state.statuses={'pin-a':'running',child:'waiting'};await render();expect(signals()).toEqual(['Work in progress in pinned conversations','Attention needed'])
  await act(async()=>toggle().click());await render();expect(rows('.pinned-group')).toContain('pin-a')
})

it('keeps the mark-all-seen action available to Jarvis and disabled in Tools when there is nothing to clear',async()=>{
  mocks.state.sessions=[session('already-seen')]
  await render()
  const button=dom.host.querySelector<HTMLButtonElement>('[data-jarvis-action="mark-all-seen"]')
  expect(button).not.toBeNull()
  expect(button?.closest('[popover="auto"]')).toBeTruthy()
  expect(button?.disabled).toBe(true)
  expect(button?.textContent).toContain('Mark all as seen')
})
it('replaces native quota gauges with API balance and weekly Apex spend in the account footer',async()=>{
  mocks.state.prefs.sidebarAccountsCollapsed=false
  mocks.state.accounts=[{id:'api',provider:'abliteration',label:'Abliteration',letter:'A',color:'#000',kind:'profile',loggedIn:true,apiBalance:{availableUsd:101,usageUsd:500,updatedAt:now},apiSpending:{weekStart:spendingWeek(),amountUsd:2.34,unpricedTokens:0,partial:false,estimated:true}}]
  await render()
  const footer=dom.host.querySelector('.accounts-button')!
  expect(footer.textContent).toContain('$101.00');expect(footer.textContent).toContain('≈ $2.34 /wk')
  expect(footer.querySelector('.usage-bar')).toBeNull()
})
it('shows the Experiential wallet and remaining daily key allowance in the footer',async()=>{
  mocks.state.prefs.sidebarAccountsCollapsed=false
  mocks.state.accounts=[{id:'api',provider:'experiential',label:'Experiential',letter:'E',color:'#000',kind:'profile',loggedIn:true,apiBalance:{availableUsd:85,usageUsd:15,updatedAt:now},apiKeyLimits:{dailyLimitUsd:5,dailyRemainingUsd:2.5,updatedAt:now}}]
  await render();const footer=dom.host.querySelector('.accounts-button')!
  expect(footer.textContent).toContain('$85.00');expect(footer.textContent).toContain('$2.50 /day');expect(footer.querySelector('.usage-bar')).toBeNull()
})

it('resumes only the selected older Google session from its sidebar menu',async()=>{
  mocks.state.sessions=[session('older',{provider:'antigravity',googleResume:'available'}),session('other')]
  mocks.resume.mockResolvedValue({started:0,failed:0,uncertain:0,awaiting:1})
  await render()
  await act(async()=>{dom.host.querySelector('[data-session-id="older"]')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))})
  const action=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button=>button.textContent==='Resume this Google chat')!
  expect(action.getAttribute('data-jarvis')).toBe('never')
  await act(async()=>action.click())
  expect(mocks.resume).toHaveBeenCalledExactlyOnceWith('older',true,true)
})

it('re-renders only the rows whose data changed, and their unchanged handlers still act on the latest list',async()=>{
  const a=session('a'),b=session('b',{lastActivityAt:now-1}),c=session('c',{lastActivityAt:now-2})
  const organizer=session('organizer',{lastActivityAt:now-3}),member=session('member',{coordinatorId:'organizer',lastActivityAt:now-4})
  mocks.state.sessions=[a,b,c,organizer,member];mocks.state.prefs.collapsedOrganizers=['organizer']
  mocks.move.mockResolvedValue(undefined);mocks.update.mockReset();mocks.expand.mockReset()
  await render();expect(rows()).toEqual(['a','b','c','organizer'])
  // An unchanged catalog keeps the same objects: no row renders again, folded group included.
  mocks.rendered.length=0;mocks.state={...mocks.state}
  await render();expect(mocks.rendered).toEqual([])
  // One renamed conversation re-renders its row, and not the organizer that keeps its group's latest activity.
  mocks.state={...mocks.state,sessions:[a,{...b,title:'Renamed'},c,organizer,member]}
  await render();expect(mocks.rendered).toEqual(['b'])
  const nudge=(id:string)=>act(async()=>{dom.host.querySelector(`[data-session-id="${id}"] .row-select`)!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',altKey:true,shiftKey:true,bubbles:true,cancelable:true}))})
  await nudge('b');expect(mocks.move).toHaveBeenLastCalledWith('b','c','after')
  // c moves above b: b's row does not render again, yet its handler uses the new order.
  mocks.rendered.length=0;mocks.state={...mocks.state,sessions:[a,mocks.state.sessions[1],{...c,lastActivityAt:now+1},organizer,member]}
  await render();expect(rows()).toEqual(['c','a','b','organizer']);expect(mocks.rendered).not.toContain('b')
  await nudge('b');expect(mocks.move).toHaveBeenLastCalledWith('b','organizer','after')
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-session-id="organizer"] .row-group')!.click())
  expect(mocks.expand).toHaveBeenCalledExactlyOnceWith('organizer',true)
  await act(async()=>{dom.host.querySelector('[data-session-id="b"]')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))})
  await act(async()=>[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button=>button.textContent==='Renommer')!.click())
  const input=dom.host.querySelector<HTMLInputElement>('[data-session-id="b"] input.rename')!
  input.value='Renamed';await act(async()=>{input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(mocks.update).not.toHaveBeenCalled()
  await act(async()=>{dom.host.querySelector('[data-session-id="b"]')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))})
  await act(async()=>[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(button=>button.textContent==='Renommer')!.click())
  const again=dom.host.querySelector<HTMLInputElement>('[data-session-id="b"] input.rename')!
  again.value='Final';await act(async()=>{again.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(mocks.update).toHaveBeenCalledExactlyOnceWith('b',{title:'Final'})
})
it('re-renders unchanged rows once a minute so relative times stay true, and not while the window is hidden',async()=>{
  vi.useFakeTimers({toFake:['setInterval','clearInterval','Date']})
  try {
    vi.setSystemTime(new Date('2026-12-10T10:00:30Z'))
    mocks.state.sessions=[session('quiet',{lastActivityAt:Date.now()})]
    await render();mocks.rendered.length=0
    // Nothing changes within the same minute: no row render.
    await act(async()=>{vi.advanceTimersByTime(15_000)});expect(mocks.rendered).toEqual([])
    // The minute turns: the row renders again with its new relative time.
    await act(async()=>{vi.advanceTimersByTime(15_000)});expect(mocks.rendered).toContain('quiet')
    mocks.rendered.length=0
    Object.defineProperty(document,'hidden',{configurable:true,get:()=>true})
    await act(async()=>{vi.advanceTimersByTime(120_000)});expect(mocks.rendered).toEqual([])
  } finally {
    Object.defineProperty(document,'hidden',{configurable:true,get:()=>false})
    vi.useRealTimers()
  }
})
it('a signal or a status on 3 conversations out of 5,000 works out only those, and their rows follow',async()=>{
  const folders=['dev','marketing','operation','productivite','autre'] as const
  mocks.state.sessions=Array.from({length:5000},(_,i)=>session(`s${i}`,{categoryOverride:folders[i%5],lastActivityAt:now-i*1000,...(i>4000 && i<4010?{coordinatorId:'s3'}:{})}))
  await render()
  const folderOf=vi.spyOn(categoryRules,'conversationFolder'),placing=[vi.spyOn(categoryRules,'categoryGroups'),vi.spyOn(groupRules,'coordinationTree'),vi.spyOn(orderRules,'orderedConversations')],reading=vi.spyOn(activityRules,'conversationActivity')
  const settle=()=>{const calls=[placing.map(spy=>spy.mock.calls.length),Math.max(reading.mock.calls.length,folderOf.mock.calls.length)];for(const spy of [...placing,reading,folderOf])spy.mockClear();return calls}
  const patch=(ids:string[],change:Partial<SessionSummary>)=>{mocks.state.sessions=mocks.state.sessions.map((s:SessionSummary)=>ids.includes(s.id)?{...s,...change}:s)}
  patch(['s0','s5','s4001'],{lastSignalAt:now+1,limit:{accountId:'a'} as SessionSummary['limit']});await render()
  let [places,read]=settle();expect(places).toEqual([0,0,0]);expect(read).toBeLessThan(20)
  expect(dom.host.querySelector('[data-session-id="s0"]')?.outerHTML).toContain('Account limit')
  mocks.state.statuses={s10:'running',s4002:'running',s4999:'running'};await render()
  ;[places,read]=settle();expect(places).toEqual([0,0,0]);expect(read).toBeLessThan(20)
  expect(rows().slice(0,2)).toEqual(['s10','s0']);expect(rows('[data-category="productivite"]')[0]).toBe('s3');expect(rows('[data-category="autre"]')[0]).toBe('s4999')
  patch(['s15'],{lastActivityAt:now+5});await render()
  expect(settle()[0]).not.toEqual([0,0,0]);expect(rows().slice(0,2)).toEqual(['s10','s15'])
  vi.restoreAllMocks()
})

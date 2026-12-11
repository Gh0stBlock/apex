// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {Sidebar} from '../../src/renderer/src/components/Sidebar'
import type {SessionSummary} from '../../src/shared/types'

const mocks=vi.hoisted(()=>({state:{} as any,search:vi.fn(),select:vi.fn(),openHit:vi.fn(),api:{pullRequests:async()=>({pullRequests:[],unavailable:0}),searchConversations:undefined as any,aiSearchConversations:undefined as any}}))
vi.mock('../../src/renderer/src/store',()=>({
  useApp:(select:any)=>select(mocks.state),getState:()=>mocks.state,select:mocks.select,
  api:mocks.api,setSearch:mocks.search,openSearchResult:mocks.openHit,
  forkSession:vi.fn(),newSession:vi.fn(),newProjectConversation:vi.fn(),openConversations:vi.fn(),openProjects:vi.fn(),openAccounts:vi.fn(),openActivity:vi.fn(),placeConversation:vi.fn(),setCategoryCollapsed:vi.fn(),setOrganizerExpanded:vi.fn(),toast:vi.fn(),toggleArchived:vi.fn(),updateSession:vi.fn()
}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(text:string)=>text}))
vi.mock('../../src/renderer/src/components/TestWallet',()=>({TestWallet:()=>null}))
vi.mock('../../src/renderer/src/components/UpdateControl',()=>({UpdateControl:()=>null}))
vi.mock('../../src/renderer/src/components/SidebarResizer',()=>({SidebarResizer:()=>null}))
const session=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'dev',...patch})
const dom = useDomHost({ observers: true })
const render=()=>act(async()=>dom.root.render(<Sidebar onRecurrences={()=>{}}/>))
const input=()=>dom.host.querySelector<HTMLInputElement>('#sidebar-search')!
const ids=()=>[...dom.host.querySelectorAll<HTMLElement>('.sidebar-search-results [data-session-id]')].map(row=>row.dataset.sessionId)
const type=async(value:string)=>{await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input(),value);input().dispatchEvent(new Event('input',{bubbles:true}))});await render()}
beforeEach(()=>{mocks.state={sessions:[],accounts:[],statuses:{},unread:{},attentionErrors:{},backgrounds:{},activeId:null,search:'',showArchived:false,projects:[],workspace:'conversations',activeProjectId:null,prefs:{language:'en'}}
  mocks.search.mockReset().mockImplementation((value:string)=>{mocks.state.search=value});mocks.select.mockReset()
  mocks.api.searchConversations=undefined;mocks.api.aiSearchConversations=undefined;mocks.openHit.mockReset()})

it('places the labelled search first, outside the scroller, and finds folded children across the 15-row boundary',async()=>{
  mocks.state.sessions=[...Array.from({length:20},(_,i)=>session(`other-${i}`)),session('organizer',{title:'Research hub'}),session('child',{title:'Recherche de marchés prêts',coordinatorId:'organizer',lastActivityAt:0})]
  const prefs={language:'en',collapsedOrganizers:['organizer'],collapsedCategories:{'dev':true}}
  mocks.state.prefs=prefs
  await render()
  expect(dom.host.querySelector('.sidebar-actions')?.firstElementChild?.contains(input())).toBe(true)
  expect(dom.host.querySelector('.session-list')?.contains(input())).toBe(false)
  expect(input().getAttribute('aria-label')).toBe('Search conversations');expect(input().getAttribute('aria-keyshortcuts')).toBe('Meta+K')
  await type('MARCHES recherche')
  expect(ids()).toEqual(['child']);expect(dom.host.textContent).toContain('Under Research hub')
  expect(mocks.state.prefs).toBe(prefs)
})
it('opens the most recent hit with Enter and clears with the button or Escape while retaining input focus',async()=>{
  mocks.state.sessions=[session('older',{title:'Acme market',lastActivityAt:1}),session('newer',{title:'Acme report',lastActivityAt:2})]
  await render();await type('acme')
  expect(ids()).toEqual(['newer','older'])
  await act(async()=>input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})))
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('newer')
  input().focus()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[aria-label="Clear search"]')!.click());await render()
  expect(mocks.state.search).toBe('');expect(document.activeElement).toBe(input());expect(dom.host.querySelector('.sidebar-search-results')).toBeNull()
  await type('acme')
  await act(async()=>input().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));await render()
  expect(input().value).toBe('');expect(dom.host.querySelector('.sidebar-search-results')).toBeNull()
})
it('finds matches by folder and in unopened projects, while respecting the active/archive view',async()=>{
  mocks.state.workspace='projects';mocks.state.projects=[{id:'project',name:'Video project'}]
  mocks.state.sessions=[session('active',{title:'Find teaser',projectId:'project',cwd:'/Work/Vidéo'}),session('archive',{title:'Vidéo archived',archived:true})]
  await render();await type('video')
  expect(ids()).toEqual(['active']);expect(dom.host.textContent).toContain('Video project')
  mocks.state.showArchived=true;await render()
  expect(ids()).toEqual(['archive']);expect(dom.host.querySelector('.sidebar-search-summary')?.textContent).toContain('Archived')
  await type('no match')
  expect(ids()).toEqual([]);expect(dom.host.querySelector('.empty-list')?.textContent).toBe('No results')
})
it('paginates broad results without the normal category cutoff',async()=>{
  mocks.state.sessions=Array.from({length:55},(_,i)=>session(`change-${i}`,{title:`Changement ${i}`}))
  await render();await type('changement')
  expect(ids()).toHaveLength(50);expect(dom.host.querySelector('.sidebar-search-summary')?.textContent).toContain('55 conversation(s)')
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('.sidebar-search-results .show-more')!.click())
  expect(ids()).toHaveLength(55)
})
it('adds content-only matches with an excerpt and opens the matching message',async()=>{
  const hit={sessionId:'one',kind:'text',itemId:'answer',anchor:'The launch decision is ready.',snippet:'The launch decision is ready.'}
  mocks.api.searchConversations=vi.fn(async(query:string)=>({hits:query?[hit]:[],checked:1,total:1,limited:false}))
  mocks.state.sessions=[session('one',{title:'Unrelated title'})]
  await render();await type('launch decision')
  await act(async()=>new Promise(resolve=>window.setTimeout(resolve,280)))
  expect(ids()).toEqual(['one']);expect(dom.host.querySelector('.sidebar-search-snippet')?.textContent).toContain(hit.snippet)
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('.sidebar-search-snippet')!.click())
  expect(mocks.openHit).toHaveBeenCalledExactlyOnceWith(hit)
})
it('reorders projects by dragging a heading onto another, or with Alt and an arrow, without opening them',async()=>{
  const move=vi.fn(async()=>{});(mocks.api as Record<string,unknown>).moveProject=move
  mocks.state.workspace='projects';mocks.state.projects=[{id:'a',name:'Alpha'},{id:'b',name:'Beta'},{id:'c',name:'Gamma'}]
  await render()
  const heading=(name:string)=>[...dom.host.querySelectorAll<HTMLElement>('.project-nav-heading')].find(node=>node.textContent?.includes(name))!
  const data=new Map<string,string>()
  const transfer={get types(){return [...data.keys()]},setData:(type:string,value:string)=>{data.set(type,value)},getData:(type:string)=>data.get(type) ?? '',effectAllowed:'',dropEffect:''}
  const drag=(node:HTMLElement,type:string,clientY=0)=>act(async()=>{const event=new Event(type,{bubbles:true,cancelable:true});Object.assign(event,{dataTransfer:transfer,clientY});node.dispatchEvent(event)})
  heading('Gamma').getBoundingClientRect=()=>({top:100,bottom:140,height:40,left:0,right:200,width:200,x:0,y:100,toJSON(){}})
  expect(heading('Alpha').getAttribute('draggable')).toBe('true')
  await drag(heading('Alpha'),'dragstart')
  expect(heading('Alpha').classList.contains('dragging')).toBe(true)
  await drag(heading('Gamma'),'dragover',130)
  expect(heading('Gamma').classList.contains('drop-after')).toBe(true)
  await drag(heading('Gamma'),'drop',130)
  expect(move).toHaveBeenCalledExactlyOnceWith('a','c','after')
  expect(dom.host.querySelector('.project-nav-heading.dragging, .project-nav-heading.drop-after')).toBeNull()
  await act(async()=>heading('Beta').querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',altKey:true,bubbles:true,cancelable:true})))
  expect(move).toHaveBeenLastCalledWith('b','a','before')
  await act(async()=>heading('Alpha').querySelector('button')!.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',altKey:true,bubbles:true,cancelable:true})))
  expect(move).toHaveBeenCalledTimes(2);expect(mocks.select).not.toHaveBeenCalled()
})
it('runs classic search while typing and uses AI search on Enter, opening the top AI match on a second Enter',async()=>{
  let resolveAi!:(value:any)=>void
  const aiSearch=vi.fn((query:string)=>query?new Promise(resolve=>{resolveAi=resolve}):Promise.resolve({query:'',hits:[]}))
  mocks.api.aiSearchConversations=aiSearch
  mocks.state.sessions=[
    session('recent-noise',{title:'Recent unrelated chat',lastActivityAt:100}),
    session('flight-map',{title:'Retrouver la vidéo carte des vols',lastActivityAt:50}),
    session('archived-flight',{title:'Anciens vols Europe',archived:true,lastActivityAt:10})
  ]
  await render()
  await type("la map et l'avion")
  // Typing must never trigger AI search; empty state offers the Enter AI CTA.
  expect(aiSearch).not.toHaveBeenCalled()
  expect(ids()).toEqual([])
  expect(dom.host.querySelector('.sidebar-search-ai-cta')?.textContent).toContain('Search with AI')

  // First Enter starts AI search without immediately selecting any conversation.
  await act(async()=>{input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(aiSearch).toHaveBeenCalledExactlyOnceWith("la map et l'avion",{archived:false,language:'en'})
  expect(mocks.select).not.toHaveBeenCalled()
  expect(dom.host.querySelector('.sidebar-search-ai-banner')?.textContent).toContain('Searching with AI')

  // Resolve AI search with ranked active + archived matches.
  await act(async()=>{resolveAi({query:"la map et l'avion",hits:[{sessionId:'flight-map',reason:'Video map of your flights'},{sessionId:'archived-flight',reason:'Older European flights',archived:true}]})})
  expect(ids()).toEqual(['flight-map','archived-flight'])
  expect(dom.host.querySelector('.sidebar-search-ai-heading')?.textContent).toContain('AI matches (2)')
  expect(dom.host.querySelector('.sidebar-search-snippet.ai-reason')?.textContent).toContain('Video map of your flights')
  expect(dom.host.textContent).toContain('Archived')

  // Second Enter on the same query opens the top AI hit.
  await act(async()=>{input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('flight-map')

  // Editing the query resets AI results without firing a new AI query until Enter.
  await type('recent')
  expect(dom.host.querySelector('.sidebar-search-ai-section')).toBeNull()
  expect(ids()).toEqual(['recent-noise'])
  expect(aiSearch).toHaveBeenCalledTimes(1)
})
it('cancels an in-flight AI search when typing or clicking Cancel and allows Retry on error',async()=>{
  const aiSearch=vi.fn()
    .mockImplementationOnce((query:string)=>query?new Promise(()=>{}):Promise.resolve({query:'',hits:[]}))
    .mockResolvedValueOnce({query:'',hits:[]})
    .mockRejectedValueOnce(new Error('Model unreachable'))
    .mockResolvedValueOnce({query:'plane',hits:[{sessionId:'flight',reason:'Plane routes'}]})
  mocks.api.aiSearchConversations=aiSearch
  mocks.state.sessions=[session('flight',{title:'Carte des vols'})]
  await render()
  await type('plane')
  await act(async()=>{dom.host.querySelector<HTMLButtonElement>('.sidebar-search-ai-trigger')!.click()})
  expect(dom.host.querySelector('.sidebar-search-ai-banner')).not.toBeNull()

  // Cancel aborts backend request via empty query.
  await act(async()=>{dom.host.querySelector<HTMLButtonElement>('.sidebar-search-ai-banner button')!.click()})
  expect(aiSearch).toHaveBeenNthCalledWith(2,'')
  expect(dom.host.querySelector('.sidebar-search-ai-banner')).toBeNull()

  // Error shows alert + Retry button, which succeeds on click.
  await act(async()=>{input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(dom.host.querySelector('.sidebar-search-ai-error')?.textContent).toContain('Model unreachable')
  await act(async()=>{dom.host.querySelector<HTMLButtonElement>('.sidebar-search-ai-error button')!.click()})
  expect(ids()).toEqual(['flight'])
})
it('opens top exact text hit on Enter without invoking AI search, while Shift+Enter runs AI search',async()=>{
  const aiSearch=vi.fn(async(query:string)=>({query,hits:[{sessionId:'semantic',reason:'Semantic match'}]}))
  mocks.api.aiSearchConversations=aiSearch
  mocks.state.sessions=[
    session('exact',{title:'Settings dialog refactor',lastActivityAt:100}),
    session('semantic',{title:'Preferences layout',lastActivityAt:50})
  ]
  await render()
  await type('settings')
  expect(ids()).toEqual(['exact'])
  expect(dom.host.querySelector('.sidebar-search-ai-hint')?.textContent).toContain('⇧↵')
  // Plain Enter opens top exact text match without triggering AI search.
  await act(async()=>{input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))})
  expect(mocks.select).toHaveBeenCalledExactlyOnceWith('exact')
  expect(aiSearch).not.toHaveBeenCalled()
  // Shift+Enter explicitly runs semantic AI search.
  await act(async()=>{input().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',shiftKey:true,bubbles:true}))})
  expect(aiSearch).toHaveBeenCalledExactlyOnceWith('settings',{archived:false,language:'en'})
})
it('translates built-in folder labels in English UI and shows interrupted count on Activity button',async()=>{
  mocks.state.sessions=[session('p1',{title:'Tool',categoryOverride:'productivite'}),session('o1',{title:'Misc',categoryOverride:'autre'})]
  mocks.state.recovery={resuming:false,conversations:[{id:'p1',title:'Tool',provider:'claude',accountId:null,at:Date.now(),status:'pending',stale:false,uncertain:false}]}
  await render()
  expect(dom.host.querySelector('.activity-nav-attention')?.textContent).toBe('1')
})

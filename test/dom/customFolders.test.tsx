// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {Sidebar} from '../../src/renderer/src/components/Sidebar'
import type {SessionSummary} from '../../src/shared/types'
import type {ConversationFolder} from '../../src/shared/categories'

const mocks=vi.hoisted(()=>({state:{} as any,create:vi.fn(),rename:vi.fn(),remove:vi.fn(async()=>{}),place:vi.fn(),newSession:vi.fn(),reveal:vi.fn(async()=>{}),collapse:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(select:any)=>select(mocks.state),getState:()=>mocks.state,select:vi.fn(),api:{createFolder:mocks.create,renameFolder:mocks.rename,removeFolder:mocks.remove,pullRequests:async()=>({pullRequests:[],unavailable:0})},
  placeInFolder:mocks.place,newSession:mocks.newSession,revealConversation:mocks.reveal,forkSession:vi.fn(),newProjectConversation:vi.fn(),openConversations:vi.fn(),openProjects:vi.fn(),openAccounts:vi.fn(),openActivity:vi.fn(),placeConversation:vi.fn(),setCategoryCollapsed:mocks.collapse,setOrganizerExpanded:vi.fn(),setSearch:vi.fn(),toast:vi.fn(),toggleArchived:vi.fn(),updateSession:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(text:string)=>text}))
vi.mock('../../src/renderer/src/components/TestWallet',()=>({TestWallet:()=>null}));vi.mock('../../src/renderer/src/components/UpdateControl',()=>({UpdateControl:()=>null}));vi.mock('../../src/renderer/src/components/SidebarResizer',()=>({SidebarResizer:()=>null}))
const folder:ConversationFolder={id:'folder:11111111-1111-4111-8111-111111111111',name:'Research'}
const session:SessionSummary={id:'c',title:'A task',cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'operation'}
const dom = useDomHost({ observers: true })
const render=()=>act(async()=>dom.root.render(<Sidebar onRecurrences={()=>{}}/>))
const nameInput=()=>dom.host.querySelector<HTMLInputElement>('[aria-label="Folder name"]')!
const typeName=(value:string)=>act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(nameInput(),value);nameInput().dispatchEvent(new Event('input',{bubbles:true}))})
const menuButton=(label:string)=>[...document.querySelectorAll<HTMLButtonElement>('.context-menu button')].find(button=>button.textContent===label)!
beforeEach(()=>{vi.stubGlobal('requestAnimationFrame',(cb:FrameRequestCallback)=>{cb(0);return 1})
  mocks.state={sessions:[session],accounts:[],statuses:{},unread:{},attentionErrors:{},backgrounds:{},activeId:null,search:'',showArchived:false,projects:[],workspace:'conversations',activeProjectId:null,prefs:{language:'en',customFolders:[]}}
  mocks.create.mockReset().mockImplementation(async(name:string)=>{const next={...folder,name};mocks.state.prefs={...mocks.state.prefs,customFolders:[next]};return next})
  mocks.rename.mockReset().mockImplementation(async(id:string,name:string)=>{const next={id,name};mocks.state.prefs={...mocks.state.prefs,customFolders:[next]};return next})
  mocks.place.mockReset();mocks.newSession.mockReset();mocks.remove.mockClear();mocks.reveal.mockClear();mocks.collapse.mockReset()})

it('creates a named folder inline and offers a new conversation inside it',async()=>{
  await render();await act(async()=>dom.host.querySelector<HTMLButtonElement>('.new-folder')!.click())
  expect(document.activeElement).toBe(nameInput());await typeName('Research')
  await act(async()=>dom.host.querySelector<HTMLFormElement>('.folder-editor')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})))
  expect(mocks.create).toHaveBeenCalledExactlyOnceWith('Research')
  const section=dom.host.querySelector(`[data-category="${folder.id}"]`)!
  expect(section.textContent).toContain('Research');expect(dom.host.querySelector('.folder-editor')).toBeNull()
  await act(async()=>section.querySelector<HTMLButtonElement>('.category-new')!.click())
  expect(mocks.newSession).toHaveBeenCalledExactlyOnceWith(folder.id)
})
it('shows an empty folder as its heading only, still ready to receive or start a conversation',async()=>{
  mocks.state.prefs.customFolders=[folder];await render()
  const empty=dom.host.querySelector<HTMLElement>(`[data-category="${folder.id}"]`)!,full=dom.host.querySelector<HTMLElement>('[data-category="operation"]')!
  expect([empty.hasAttribute('data-empty'),empty.dataset.expanded,full.hasAttribute('data-empty'),full.dataset.expanded]).toEqual([true,'false',false,'true'])
  expect(empty.querySelector('.category-content')!.textContent).toBe('')
  await act(async()=>empty.querySelector<HTMLButtonElement>('.category-toggle')!.click())
  expect(mocks.collapse).not.toHaveBeenCalled()
  await act(async()=>empty.querySelector<HTMLButtonElement>('.category-new')!.click())
  expect(mocks.newSession).toHaveBeenCalledExactlyOnceWith(folder.id)
})
it('retains invalid input on a backend error and lets Escape cancel the editor',async()=>{
  mocks.create.mockRejectedValue(Error('Duplicate folder'))
  await render();await act(async()=>dom.host.querySelector<HTMLButtonElement>('.new-folder')!.click());await typeName('Research')
  await act(async()=>dom.host.querySelector<HTMLFormElement>('.folder-editor')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})))
  expect(dom.host.querySelector('[role=alert]')?.textContent).toBe('Duplicate folder');expect(nameInput().value).toBe('Research')
  await act(async()=>nameInput().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
  expect(dom.host.querySelector('.folder-editor')).toBeNull()
})
it('offers custom destinations in a conversation menu',async()=>{
  mocks.state.prefs.customFolders=[folder];await render()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-session-id="c"] .row-more')!.click())
  await act(async()=>menuButton('Move to Research').click())
  expect(mocks.place).toHaveBeenCalledExactlyOnceWith('c',folder.id)
})
it('renames a custom folder by stable id and exposes deletion separately from conversation deletion',async()=>{
  mocks.state.prefs.customFolders=[folder];await render()
  const openMenu=()=>dom.host.querySelector<HTMLButtonElement>(`[data-category="${folder.id}"] .category-menu`)!
  await act(async()=>openMenu().click());await act(async()=>menuButton('Rename folder').click())
  expect(nameInput().value).toBe('Research');await typeName('Studies')
  await act(async()=>dom.host.querySelector<HTMLFormElement>('.folder-editor')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})))
  expect(mocks.rename).toHaveBeenCalledExactlyOnceWith(folder.id,'Studies')
  expect(dom.host.querySelector(`[data-category="${folder.id}"] .category-label`)?.textContent).toBe('Studies')
  await act(async()=>openMenu().click());await act(async()=>menuButton('Delete folder').click())
  expect(mocks.remove).toHaveBeenCalledExactlyOnceWith(folder.id)
})

describe('Folder bar',()=>{
  const dev:SessionSummary={...session,id:'n',title:'Dev task',categoryOverride:'dev',lastActivityAt:2}
  const pinned:SessionSummary={...session,id:'p',title:'Pinned dev',categoryOverride:'dev',pinned:true}
  const chips=()=>[...dom.host.querySelectorAll<HTMLButtonElement>('.folder-chip')]
  const chip=(label:string)=>chips().find(button=>button.textContent===label)!
  const list=()=>dom.host.querySelector<HTMLElement>('.session-list')!
  beforeEach(()=>{mocks.state.sessions=[session,dev,pinned];mocks.state.prefs.customFolders=[folder]})
  it('scrolls the whole list to a folder, unfolding it, without hiding the others',async()=>{
    mocks.state.prefs.collapsedCategories={operation:true};await render()
    expect(chips().map(button=>button.textContent)).toEqual(['Recent','Dev','Operation','Research'])
    expect(chip('Operation').getAttribute('aria-keyshortcuts')).toBe('Meta+2')
    const scrollTo=vi.fn();list().scrollTo=scrollTo as never
    const section=dom.host.querySelector<HTMLElement>('[data-category="operation"]')!
    list().getBoundingClientRect=()=>({top:100} as DOMRect);section.getBoundingClientRect=()=>({top:700} as DOMRect);list().scrollTop=50
    await act(async()=>chip('Operation').click())
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({top:650,behavior:'smooth'})
    expect(mocks.collapse).toHaveBeenCalledExactlyOnceWith('operation',false)
    expect(chip('Operation').getAttribute('aria-current')).toBe('location')
    expect([...dom.host.querySelectorAll('[data-category]')].map(node=>node.getAttribute('data-category'))).toContain('dev')
    expect(dom.host.querySelector('.pinned-group [data-session-id="p"]')).not.toBeNull()
  })
  it('lists recently opened conversations with their folder, opens one where it lives, and explains the empty menu',async()=>{
    mocks.state.recentConversations=[];await render()
    await act(async()=>chip('Recent').click())
    expect(document.querySelector('.recent-menu-empty')?.textContent).toBe('Conversations you open will appear here.')
    await act(async()=>chip('Recent').click());expect(document.querySelector('.recent-menu-empty')).toBeNull()
    mocks.state.recentConversations=['n','gone','c'];await render()
    await act(async()=>chip('Recent').click())
    const items=[...document.querySelectorAll<HTMLButtonElement>('.recent-menu-item')]
    expect(items.map(item=>item.textContent)).toEqual(['Dev taskDev','A taskOperation'])
    await act(async()=>items[1].click())
    expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith('c',false);expect(document.querySelector('.recent-menu-item')).toBeNull()
  })
  it('highlights the folder on screen, follows Command + digit and moves a dropped conversation into a folder chip',async()=>{
    await render()
    const rect=(top:number,bottom:number)=>()=>({top,bottom} as DOMRect)
    list().getBoundingClientRect=rect(100,800)
    dom.host.querySelector<HTMLElement>('[data-category="dev"]')!.getBoundingClientRect=rect(-300,90)
    dom.host.querySelector<HTMLElement>('[data-category="operation"]')!.getBoundingClientRect=rect(95,400)
    await act(async()=>list().dispatchEvent(new Event('scroll')))
    expect(chips().filter(button=>button.getAttribute('aria-current')).map(button=>button.textContent)).toEqual(['Operation'])
    const scrollTo=vi.fn();list().scrollTo=scrollTo as never
    await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit1',key:'1',metaKey:true,bubbles:true,cancelable:true})))
    expect(scrollTo).toHaveBeenCalledTimes(1);expect(chip('Dev').getAttribute('aria-current')).toBe('location')
    await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit9',key:'9',metaKey:true,bubbles:true,cancelable:true})))
    await act(async()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'Digit2',key:'2',metaKey:true,shiftKey:true,bubbles:true,cancelable:true})))
    expect(scrollTo).toHaveBeenCalledTimes(1)
    const data=new Map<string,string>()
    const transfer={get types(){return [...data.keys()]},setData:(type:string,value:string)=>{data.set(type,value)},getData:(type:string)=>data.get(type) ?? '',effectAllowed:'',dropEffect:''}
    const drag=(node:Element,type:string)=>act(async()=>{const event=new Event(type,{bubbles:true,cancelable:true});Object.assign(event,{dataTransfer:transfer});node.dispatchEvent(event)})
    await drag(dom.host.querySelector('[data-session-id="c"]')!,'dragstart')
    await drag(chip('Research'),'dragover');expect(chip('Research').classList.contains('drag-over')).toBe(true)
    await drag(chip('Research'),'drop')
    expect(mocks.place).toHaveBeenCalledExactlyOnceWith('c',folder.id);expect(chip('Research').classList.contains('drag-over')).toBe(false)
  })
  it('hides a chip that does not fit whole and offers every folder in the » menu when overflowing',async()=>{
    await render()
    const bar=dom.host.querySelector<HTMLElement>('.folder-bar')!
    Object.defineProperty(bar,'clientWidth',{value:120,configurable:true})
    Object.defineProperty(bar,'scrollWidth',{value:360,configurable:true})
    Object.defineProperty(bar,'scrollLeft',{value:0,configurable:true,writable:true})
    const across=(left:number,right:number)=>()=>({left,right} as DOMRect)
    bar.getBoundingClientRect=across(0,120)
    const all=[...bar.querySelectorAll<HTMLElement>('.folder-chip')],clipped=()=>all.map(node=>node.hasAttribute('data-clipped'))
    all.forEach((node,index)=>{node.getBoundingClientRect=across(index*80,index*80+76)})
    await act(async()=>{bar.dispatchEvent(new Event('scroll'))})
    // Cut by the right edge: hidden. Further away: untouched, a scroll brings it in.
    expect(clipped()).toEqual([false,true,false,false])
    all.forEach((node,index)=>{node.getBoundingClientRect=across(index*80-80,index*80-4)})
    await act(async()=>{bar.dispatchEvent(new Event('scroll'))})
    expect(clipped()).toEqual([false,false,true,false])
    const more=dom.host.querySelector<HTMLButtonElement>('.folder-bar-overflow')!
    expect(more).not.toBeNull()
    await act(async()=>more.click())
    const items=[...document.querySelectorAll<HTMLButtonElement>('.folder-overflow-item')]
    expect(items.length).toBe(3)
    await act(async()=>items[2].click())
    expect(chip('Research').getAttribute('aria-current')).toBe('location')
  })
})

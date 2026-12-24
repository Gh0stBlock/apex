// @vitest-environment jsdom
import {act,useState} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,describe,expect,it,vi} from 'vitest'
import {organizerDisclosure,organizerIsExpanded} from '../../src/shared/coordination'
import type {SessionSummary} from '../../src/shared/types'
import {ConversationRow} from '../../src/renderer/src/components/ConversationRow'

const mocks=vi.hoisted(()=>({select:vi.fn(),detach:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({api:{pullRequests:async()=>({pullRequests:[],unavailable:0}),detach:mocks.detach},select:mocks.select,toast:vi.fn(),getState:()=>({prefs:{language:'fr'}})}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'fr',t:(fr:string)=>fr}),translate:(fr:string)=>fr}))

const dom = useDomHost({ observers: true })
beforeEach(()=>{mocks.select.mockClear();mocks.detach.mockClear()})
const parent:SessionSummary={id:'parent',title:'Feature organizer',accountId:null,cwd:'/work',pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false}

describe('Visible group control',()=>{
  it.each([{searching:true,activeInside:true},{searching:false,activeInside:true}])('folds and reopens without selecting or detaching the parent: %j',async context=>{
    function Harness() {
      const [prefs,setPrefs]=useState({expandedOrganizers:['parent'],collapsedOrganizers:[] as string[]})
      const open=organizerIsExpanded('parent',prefs,context)
      return <><ConversationRow s={parent} account={{id:'google',label:'Google',kind:'cli',configDir:null,provider:'antigravity',loggedIn:true,color:'#4B9485',letter:'G'}} active={false} status="idle" unread={false} renaming={false} onRenamed={()=>{}} onMenu={()=>{}} onDragging={()=>{}}
        group={{count:2,expanded:open,working:false,attention:false,unread:false,onToggle:()=>setPrefs(current=>organizerDisclosure(current,'parent',!open))}}/>
        {open && <div role="group" id="organizer-group-parent">Worker conversations</div>}</>
    }
    await act(async()=>dom.root.render(<Harness/>))
    const badge=dom.host.querySelector<HTMLElement>('.row-select .badge')!
    expect(badge.querySelector('img')?.alt).toBe('Google · Antigravity')
    expect(badge.style.background).toBe('rgb(75, 148, 133)')
    let toggle=dom.host.querySelector<HTMLButtonElement>('.row-group')!
    expect(toggle.title).toBe('Replier le groupe');expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await act(async()=>toggle.click())
    expect(dom.host.querySelector('[role="group"]')).toBeNull()
    expect(mocks.select).not.toHaveBeenCalled();expect(mocks.detach).not.toHaveBeenCalled()
    toggle=dom.host.querySelector<HTMLButtonElement>('.row-group')!
    expect(toggle.title).toBe('Déplier le groupe');expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await act(async()=>toggle.click())
    expect(dom.host.querySelector('[role="group"]')).not.toBeNull()
  })
  it('keeps servers, pull requests, group and state in one order, after the button that only shows on hover',async()=>{
    const row=(props:Partial<Parameters<typeof ConversationRow>[0]>)=>act(async()=>dom.root.render(<ConversationRow s={parent} account={undefined} active={false} status="idle" unread={false} renaming={false} onRenamed={()=>{}} onMenu={()=>{}} onDragging={()=>{}} {...props}/>))
    const slot=(name:string)=>dom.host.querySelector<HTMLElement>(`.row-end > .row-${name}`)!
    await row({status:'running',group:{count:25,expanded:false,working:true,attention:false,unread:false,onToggle:()=>{}}})
    expect([...dom.host.querySelectorAll('.row-end > .row-more, .row-end > .row-slot')].map(node=>node.className)).toEqual(['row-more','row-slot row-servers','row-slot row-prs','row-slot row-toggle','row-slot row-state'])
    expect([...slot('toggle').firstElementChild!.children].map(node=>node.getAttribute('class'))).toEqual(['agent-activity small','row-group-count','row-group-chevron'])
    expect(slot('state').querySelector('.agent-activity')?.getAttribute('aria-label')).toBe('Réponse en cours')
    // The columns are built on :empty: an unused one must hold nothing at all.
    await row({})
    for(const name of ['servers','prs','toggle','state'])expect(slot(name).childNodes).toHaveLength(0)
  })
})

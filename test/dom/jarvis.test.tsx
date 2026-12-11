// @vitest-environment jsdom
// Jarvis bar: card content, Esc capture (never reaches the composer), Annuler / Envoyer, chips;
// generic click: exclusions, never markers, lexicon (spec 5.9, 5.10, 13).
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'

const runner={cancelCard:vi.fn(),editCard:vi.fn(async()=>undefined),dispatch:vi.fn(async()=>undefined),receive:vi.fn(async()=>undefined)}
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'fr',t:(fr:string)=>fr})}))
const {openSettingsMock}=vi.hoisted(()=>({openSettingsMock:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({openAccounts:vi.fn(),openSettings:openSettingsMock,revealConversation:vi.fn(async()=>undefined),toast:vi.fn()}))
vi.mock('../../src/renderer/src/jarvis',()=>({jarvisApi:()=>({}),jarvisRunner:()=>runner,toggleJarvis:vi.fn()}))
import {JarvisBar,JarvisButton} from '../../src/renderer/src/components/Jarvis'
import {resetJarvisState,setJarvis} from '../../src/renderer/src/jarvis/state'
import {findClickTargets,refusedClick} from '../../src/renderer/src/jarvis/click'
import {DEFAULT_JARVIS_PREFS} from '../../src/shared/jarvis/types'

let host:HTMLDivElement,root:Root
beforeEach(()=>{vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);host=document.createElement('div');document.body.append(host);root=createRoot(host);resetJarvisState();vi.clearAllMocks()})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();document.body.innerHTML='';vi.unstubAllGlobals()})
const view={status:'listening' as const,engine:'parakeet' as const,install:{state:'idle' as const},modelsInstalled:true,model:'available' as const,prefs:DEFAULT_JARVIS_PREFS}

describe('Jarvis bar',()=>{
  it('shows the exact target, settings and text of the pending card, with Annuler, Modifier, Envoyer',async()=>{
    await act(async()=>{setJarvis({view,card:{id:'c1',deadline:Date.now()+3000,dispatched:false,askedConfirm:false,card:{target:{kind:'session',id:'a',title:'Fix Stripe checkout'},labels:['Compte Acme','Fable 5.2'],notes:['Nouveau fil, contexte résumé'],message:'Fais ça',countdown:3,confirm:false}}});root.render(<JarvisBar/>)})
    expect(host.textContent).toContain('Fix Stripe checkout')
    expect(host.textContent).toContain('Compte Acme · Fable 5.2 · Nouveau fil, contexte résumé')
    expect(host.querySelector('.jarvis-card-text')?.textContent).toBe('Fais ça')
    const buttons=[...host.querySelectorAll('button')].map(button=>button.textContent)
    expect(buttons).toEqual(['Annuler','Modifier','Envoyer'])
    await act(async()=>(host.querySelectorAll('button')[0] as HTMLButtonElement).click())
    expect(runner.cancelCard).toHaveBeenCalledWith(true)
    await act(async()=>(host.querySelectorAll('button')[2] as HTMLButtonElement).click())
    expect(runner.dispatch).toHaveBeenCalledWith('c1')
  })
  it('choice chips answer with the ordinal phrase',async()=>{
    await act(async()=>{setJarvis({view,choice:{choice:{slot:'conversation',options:[{id:'a',label:'Fix Stripe checkout'},{id:'b',label:'Stripe webhook'}]},text:'ouvre stripe',context:{focusedSessionId:null,appFocused:true,mainFocused:true,wake:true,followUp:false},overrides:{}}});root.render(<JarvisBar/>)})
    await act(async()=>(host.querySelectorAll('.jarvis-choices button')[1] as HTMLButtonElement).click())
    expect(runner.receive).toHaveBeenCalledWith(expect.objectContaining({kind:'utterance',text:'la deuxième'}))
  })
  it('the button reflects the state without an infinite animation and deep-links to Settings > Modules on right-click',async()=>{
    await act(async()=>{setJarvis({view:{...view,status:'error',error:{code:'microphoneDenied',message:'Micro refusé.'}}});root.render(<JarvisButton/>)})
    const button=host.querySelector('button')!
    expect(button.className).toContain('jarvis-error')
    expect(button.title).toContain('Micro refusé.')
    expect(getComputedStyle(button).animationIterationCount).not.toBe('infinite')
    await act(async()=>{button.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))})
    expect(openSettingsMock).toHaveBeenCalledWith('modules','jarvis')
  })
})

describe('Generic click',()=>{
  function page() {
    document.body.innerHTML=`
      <button>Nouvelle conversation</button>
      <button aria-label="Navigateur">N</button>
      <button data-jarvis="never">Supprimer d’Apex</button>
      <section data-jarvis="never"><button>Connecter un iPhone</button></section>
      <div class="composer-settings"><button>Opus 5.5</button></div>
      <div role="listbox"><button role="option">Sans permission</button></div>
      <label role="switch"><button>Mode rapide</button></label>
      <button class="send" data-jarvis-action="composer-send">Envoyer le message</button>
      <button disabled>Archiver</button>
      <button>Toujours autoriser</button>
      <div aria-hidden="true"><button>Caché</button></div>
      <button>Ouvrir le projet</button><button>Ouvrir le dossier</button>`
  }
  it('clicks one decisive visible match and offers a choice for several',()=>{
    page()
    expect(findClickTargets(document,'nouvelle conversation').map(element=>element.textContent)).toEqual(['Nouvelle conversation'])
    expect(findClickTargets(document,'navigateur')).toHaveLength(1)
    expect(findClickTargets(document,'ouvrir')).toHaveLength(2)
  })
  it('never offers never-marked, composer settings, options, switches, Send, disabled or hidden controls',()=>{
    page()
    for(const label of ['Supprimer d’Apex','Connecter un iPhone','Opus 5.5','Sans permission','Mode rapide','Envoyer le message','Archiver','Toujours autoriser','Caché'])
      expect(findClickTargets(document,label),label).toEqual([])
  })
  it('refuses lexicon words and never-marked labels instead of saying "not found"',()=>{
    page()
    expect(refusedClick(document,'supprimer')).toBe(true)
    expect(refusedClick(document,'toujours autoriser')).toBe(true)
    expect(refusedClick(document,'connecter un iphone')).toBe(true)
    expect(refusedClick(document,'nouvelle conversation')).toBe(false)
  })
})

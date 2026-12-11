// @vitest-environment jsdom
// The real window wiring (src/renderer/src/jarvis/index.ts): Esc with a pending card cancels it and
// never reaches the composer; ⌥⌘J toggles Jarvis; the main window reports ready after boot.
import {afterEach,expect,it,vi} from 'vitest'

const api={view:vi.fn(async()=>view),ready:vi.fn(async()=>view),setEnabled:vi.fn(async()=>({...view,status:'off'})),typed:vi.fn(async()=>undefined),outcome:vi.fn(async()=>undefined),onMessage:vi.fn(()=>()=>undefined),speak:vi.fn(),summary:vi.fn(),focusWindow:vi.fn()}
const view={status:'listening',engine:'parakeet',install:{state:'idle'},modelsInstalled:true,model:'available',prefs:{enabled:true,followUpSeconds:8,ack:'ok',announce:{done:true,waiting:true,error:true,limit:true,merged:true},autoOpen:'never',countdownSeconds:3,pauseDuringCalls:true,engine:'parakeet'}}
const storeState:{prefs?:{modules?:{jarvis?:boolean}}}={prefs:{modules:{jarvis:true}}}
vi.mock('../../src/renderer/src/store',()=>({boot:vi.fn(async()=>undefined),getState:()=>storeState,api:{},toast:vi.fn(),...Object.fromEntries(['revealConversation','select','newSession','setNewDraft','updateSessionStrict','placeInFolderStrict','respondStrict','forkSessionStrict','interruptStrict','setSearch','toggleArchived','openConversations','openProjects','setCategoryCollapsed','openAccounts','openActivity','openDesignPalette','toggleBrowser','openLocalServer','loadEarlier'].map(name=>[name,vi.fn()]))}))
vi.mock('../../src/renderer/src/composerDrafts',()=>({textDrafts:{get:()=>({text:''}),edit:vi.fn()}}))
afterEach(()=>{document.body.innerHTML=''})

it('captures Esc for a pending card, toggles with ⌥⌘J and reports ready',async()=>{
  vi.stubGlobal('apexJarvis',api)
  ;(window as unknown as {apexJarvis:typeof api}).apexJarvis=api
  const {startJarvis}=await import('../../src/renderer/src/jarvis')
  const {setJarvis,jarvisState}=await import('../../src/renderer/src/jarvis/state')
  startJarvis(true)
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(api.ready).toHaveBeenCalled()
  setJarvis({card:{id:'c',deadline:Date.now()+3000,dispatched:false,askedConfirm:false,card:{target:{kind:'session',id:'a',title:'A'},labels:[],notes:[],message:'Fais ça',countdown:3,confirm:false}}})
  const composer=document.createElement('textarea');document.body.append(composer)
  const interrupt=vi.fn();composer.addEventListener('keydown',event=>{if(event.key==='Escape')interrupt()})
  composer.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  expect(interrupt).not.toHaveBeenCalled()
  expect(jarvisState().card).toBeUndefined()
  // Without a card, Esc reaches the composer as before.
  composer.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))
  expect(interrupt).toHaveBeenCalledOnce()
  setJarvis({view:view as never})
  window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyJ',key:'∆',metaKey:true,altKey:true,bubbles:true}))
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(api.setEnabled).toHaveBeenCalledWith(false)
  api.setEnabled.mockClear()
  storeState.prefs={modules:{jarvis:false}}
  window.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyJ',key:'∆',metaKey:true,altKey:true,bubbles:true}))
  await new Promise(resolve=>setTimeout(resolve,0))
  expect(api.setEnabled).not.toHaveBeenCalled()
})

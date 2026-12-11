import {beforeEach,afterEach,expect,it,vi} from 'vitest'
import type {NewDraft} from '../src/renderer/src/store'
import type {Account} from '../src/shared/types'

let storage:Map<string,string>,setItem:ReturnType<typeof vi.fn>
const fallback:NewDraft={accountId:'work',cwd:'/default',model:'claude-opus-5-5',effort:'xhigh',permissionMode:'default'}
const accounts:Account[]=['work','gmail'].map(id=>({id,label:id,letter:id[0],color:'#000',kind:'cli',configDir:null,loggedIn:true}))
beforeEach(()=>{
  vi.resetModules();storage=new Map()
  setItem=vi.fn((key:string,value:string)=>{storage.set(key,value)})
  vi.stubGlobal('window',{localStorage:{getItem:(key:string)=>storage.get(key) ?? null,setItem}})
  vi.stubGlobal('location',{search:''})
})
afterEach(()=>vi.unstubAllGlobals())
it('restores a new-conversation text with its chosen account/folder/project, keeping Fast off',async()=>{
  let drafts=await import('../src/renderer/src/composerDrafts')
  drafts.saveNewDraft({...fallback,accountId:'gmail',cwd:'/personal',projectId:'fitness',permissionMode:'plan',fastMode:true})
  drafts.textDrafts.edit('new','Long unsent mobile-app request')
  drafts.saveComposerDrafts();vi.resetModules();drafts=await import('../src/renderer/src/composerDrafts')
  expect(drafts.textDrafts.get('new').text).toBe('Long unsent mobile-app request')
  expect(drafts.restoredNewDraft(fallback,accounts,[{id:'fitness'}])).toMatchObject({accountId:'gmail',cwd:'/personal',projectId:'fitness',permissionMode:'plan',fastMode:false})
})
it('uses the restored account in the actual renderer boot rather than replacing it with the default',async()=>{
  const drafts=await import('../src/renderer/src/composerDrafts')
  drafts.saveNewDraft({...fallback,accountId:'gmail',cwd:'/personal'});drafts.textDrafts.edit('new','Personal request')
  const {DEFAULT_PREFS}=await import('../src/main/store')
  Object.assign(window,{relais:{onEvent:vi.fn(),boot:async()=>({prefs:{...DEFAULT_PREFS,defaultAccountId:'work'},accounts,sessions:[],projects:[],dataDir:'/fixture',claudeBin:'claude'})}})
  const renderer=await import('../src/renderer/src/store');await renderer.boot()
  expect(renderer.getState().newDraft).toMatchObject({accountId:'gmail',cwd:'/personal',fastMode:false})
  expect(drafts.textDrafts.get('new').text).toBe('Personal request')
})
it('keeps detached-window storage separate from the main window',async()=>{
  const main=await import('../src/renderer/src/composerDrafts');main.textDrafts.edit('thread','Main draft')
  vi.stubGlobal('location',{search:'?conversation=thread&detached=1'});vi.resetModules()
  const detached=await import('../src/renderer/src/composerDrafts')
  expect(detached.textDrafts.get('thread').text).toBe('');detached.textDrafts.edit('thread','Detached draft')
  vi.stubGlobal('location',{search:''});vi.resetModules()
  expect((await import('../src/renderer/src/composerDrafts')).textDrafts.get('thread').text).toBe('Main draft')
})
it('prevents Design and Artifacts windows from overwriting the main new-conversation account',async()=>{
  const main=await import('../src/renderer/src/composerDrafts')
  main.saveNewDraft({...fallback,accountId:'gmail'});main.textDrafts.edit('new','Personal request')
  for(const search of ['?design=website','?artifacts=1']) {
    vi.stubGlobal('location',{search});vi.resetModules()
    const other=await import('../src/renderer/src/composerDrafts');other.saveNewDraft(fallback)
    expect(other.textDrafts.get('new').text).toBe('')
  }
  vi.stubGlobal('location',{search:''});vi.resetModules()
  expect((await import('../src/renderer/src/composerDrafts')).restoredNewDraft(fallback,accounts,[]).accountId).toBe('gmail')
})
it('requires a new account choice when the saved account was removed, and rejects malformed settings',async()=>{
  const drafts=await import('../src/renderer/src/composerDrafts')
  drafts.saveNewDraft({...fallback,accountId:'removed',cwd:'/bad\nfolder',effort:'fake' as never,permissionMode:'fake' as never,model:'../../bad',projectId:'missing'})
  drafts.textDrafts.edit('new','Must not go to the default account')
  expect(drafts.restoredNewDraft(fallback,accounts,[])).toMatchObject({accountId:null,cwd:'/default',effort:'xhigh',permissionMode:'default',model:'claude-opus-5-5',projectId:undefined})
})
it('keeps editable text in memory but blocks update on failed persistence, then permits a successful save retry',async()=>{
  const drafts=await import('../src/renderer/src/composerDrafts')
  setItem.mockImplementation(()=>{throw Error('Storage full')})
  drafts.saveNewDraft({...fallback,accountId:'gmail'});drafts.textDrafts.edit('new','Keep this draft')
  expect(drafts.textDrafts.get('new').text).toBe('Keep this draft')
  expect(()=>drafts.saveComposerDrafts()).toThrow('Impossible d’enregistrer')
  setItem.mockImplementation((key:string,value:string)=>{storage.set(key,value)})
  expect(()=>drafts.saveComposerDrafts()).not.toThrow()
  vi.resetModules();const reopened=await import('../src/renderer/src/composerDrafts')
  expect(reopened.textDrafts.get('new').text).toBe('Keep this draft')
  expect(reopened.restoredNewDraft(fallback,accounts,[]).accountId).toBe('gmail')
})
it('preserves an unavailable free-only model on restored text instead of substituting a paid default',async()=>{
  const drafts=await import('../src/renderer/src/composerDrafts')
  drafts.saveNewDraft({...fallback,accountId:'api',model:'glm-5.3-uncensored:free'});drafts.textDrafts.edit('new','An unsent free-only request')
  const api:Account={id:'api',provider:'experiential',label:'API',letter:'E',color:'#000',kind:'profile',configDir:'/fixture',loggedIn:true,defaultModel:'glm-5.3-flash-uncensored',models:[{value:'glm-5.3-flash-uncensored',label:'Flash'}]}
  expect(drafts.restoredNewDraft(fallback,[api],[])).toMatchObject({accountId:'api',model:'glm-5.3-uncensored:free'})
})

it('preserves an explicit Google permission choice and migrates older drafts using the Google default', async () => {
  const drafts=await import('../src/renderer/src/composerDrafts')
  const account:Account={...accounts[0],id:'antigravity-personal',provider:'antigravity'}
  const saved={...fallback,accountId:account.id,permissionMode:'bypassPermissions' as const}
  drafts.textDrafts.edit('new','Continue')
  drafts.saveNewDraft(saved)
  expect(drafts.restoredNewDraft(fallback,[account],[]).permissionMode).toBe('bypassPermissions')
  const key=[...storage.keys()].find(key=>key.endsWith('.settings'))!
  storage.set(key,JSON.stringify(saved))
  expect(drafts.restoredNewDraft(fallback,[account],[]).permissionMode).toBe('default')
  expect(drafts.restoredNewDraft(fallback,[account],[],[],'acceptEdits').permissionMode).toBe('acceptEdits')
})

it('preserves auto routing on restored Claude/Google drafts and keeps manual pins fixed across boot', async () => {
  const drafts=await import('../src/renderer/src/composerDrafts')
  const future=Math.ceil(Date.now()/1000)+3600
  const pool:Account[]=[
    {...accounts[0],id:'work',usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:.92,resetsAt:future},sevenDay:{utilization:.4,resetsAt:future+86400}}},
    {...accounts[1],id:'gmail',usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:.2,resetsAt:future+1800},sevenDay:{utilization:.4,resetsAt:future+86400}}}
  ]
  drafts.saveNewDraft({...fallback,accountId:'work',accountRouting:'auto',cwd:'/personal'})
  drafts.textDrafts.edit('new','Auto draft')
  const {DEFAULT_PREFS}=await import('../src/main/store')
  Object.assign(window,{relais:{onEvent:vi.fn(),boot:async()=>({prefs:{...DEFAULT_PREFS,defaultAccountId:'work'},accounts:pool,sessions:[],projects:[],dataDir:'/fixture',claudeBin:'claude'})}})
  const renderer=await import('../src/renderer/src/store');await renderer.boot()
  expect(renderer.getState().newDraft).toMatchObject({accountId:'gmail',accountRouting:'auto',cwd:'/personal'})
})

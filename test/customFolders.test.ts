import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {categoryGroups,categoryPatch,conversationCategory,conversationFolder,isConversationCategory,isConversationFolder,newConversationCategory,sanitizeCollapsedCategories} from '../src/shared/categories'
import {conversationOrderKey} from '../src/shared/conversationOrder'
import {categoryAttention} from '../src/shared/attention'
import type {SessionSummary} from '../src/shared/types'

const stores:Store[]=[]
const create=(dir=mkdtempSync(join(tmpdir(),'apex-folders-')))=>{const store=new Store(dir);stores.push(store);return store}
afterEach(()=>{const dirs=new Set(stores.map(store=>store.dir));for(const store of stores.splice(0))store.flush();for(const dir of dirs)rmSync(dir,{recursive:true,force:true})})
const summary=(id:string,patch:Partial<SessionSummary>={}):SessionSummary=>({id,title:id,cwd:'/work',accountId:null,pinned:false,archived:false,lastActivityAt:1,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,...patch})

it('persists folders, assignments, collapse and manual order across restart and rename',()=>{
  const store=create(),folder=store.createFolder('  Recherche  ')
  for(const id of ['one','two'])store.patchSession(id,{categoryOverride:folder.id,cwd:'/work',title:id,accountId:'a',claudeSessionId:`native-${id}`})
  const sessions=['one','two'].map(id=>summary(id,{categoryOverride:folder.id}))
  store.moveConversation('two','one','before',sessions);store.patchPrefs({collapsedCategories:{[folder.id]:true}});store.flush()
  const loaded=create(store.dir)
  expect(loaded.state.prefs.customFolders).toEqual([folder]);expect(loaded.session('one').categoryOverride).toBe(folder.id)
  expect(loaded.state.prefs.conversationOrders?.[conversationOrderKey(folder.id,false)]).toEqual(['two','one'])
  expect(loaded.renameFolder(folder.id,'Études')).toEqual({...folder,name:'Études'})
  const again=create(store.dir)
  expect(again.state.prefs.customFolders?.[0].name).toBe('Études');expect(again.state.prefs.collapsedCategories?.[folder.id]).toBe(true)
  expect(again.session('one').claudeSessionId).toBe('native-one')
})
it('removes only folder metadata and restores automatic placement without deleting native work',()=>{
  const store=create(),folder=store.createFolder('Personnel')
  store.patchSession('claude',{categoryOverride:folder.id,cwd:'/work/code/web-app',provider:'claude',claudeSessionId:'native-c',unread:true})
  store.patchSession('codex',{categoryOverride:folder.id,provider:'codex',threadId:'native-x',archived:true,pinned:true,projectId:'project'})
  store.removeFolder(folder.id)
  expect(store.state.prefs.customFolders).toEqual([]);expect(store.session('claude')).toMatchObject({claudeSessionId:'native-c',unread:true,provider:'claude'})
  expect(store.session('codex')).toMatchObject({threadId:'native-x',archived:true,pinned:true,projectId:'project'})
  expect(store.session('claude').categoryOverride).toBeUndefined();expect(conversationFolder({...summary('claude'),...store.session('claude')},[])).toBe('dev')
  expect(store.state.prefs.collapsedCategories?.[folder.id]).toBeUndefined()
})
it('rejects invalid, duplicate and nonexistent folder choices without overwriting a valid assignment',()=>{
  const store=create(),folder=store.createFolder('Études')
  for(const name of ['', ' '.repeat(4),'x'.repeat(65),'bad\nname','etudes','Dev'])expect(()=>store.createFolder(name)).toThrow()
  expect(()=>store.renameFolder('dev','Custom')).toThrow();expect(()=>store.removeFolder('dev')).toThrow()
  store.patchSession('s',{categoryOverride:folder.id})
  const missing='folder:00000000-0000-0000-0000-000000000000'
  store.patchSession('s',{categoryOverride:missing});expect(store.session('s').categoryOverride).toBe(folder.id)
  expect(categoryPatch(missing,store.state.prefs.customFolders)).toEqual({});expect(isConversationFolder(folder.id,store.state.prefs.customFolders)).toBe(true)
  expect(()=>store.patchPrefs({customFolders:[]})).toThrow()
})
it('retains valid stored folders and clears malformed or orphaned references when loading',()=>{
  const store=create(),folder=store.createFolder('Research')
  writeFileSync(store.file,JSON.stringify({sessions:{valid:{categoryOverride:folder.id},orphan:{categoryOverride:'folder:00000000-0000-0000-0000-000000000000'}},prefs:{customFolders:[folder,{...folder,name:'Duplicate'},{id:'bad',name:'Invalid'}]}}))
  const loaded=create(store.dir)
  expect(loaded.state.prefs.customFolders).toEqual([folder]);expect(loaded.session('valid').categoryOverride).toBe(folder.id);expect(loaded.session('orphan').categoryOverride).toBeUndefined()
})
it('groups custom folders, including empty targets, and aggregates their attention independently',()=>{
  const store=create(),folder=store.createFolder('Research'),empty=store.createFolder('Notes')
  const sessions=[summary('c',{categoryOverride:folder.id,status:'waiting'}),summary('pin',{categoryOverride:folder.id,pinned:true})]
  const groups=categoryGroups(sessions,store.state.prefs.customFolders)
  expect(groups.categories.find(group=>group.id===folder.id)?.sessions.map(item=>item.id)).toEqual(['c'])
  expect(groups.categories.find(group=>group.id===empty.id)?.sessions).toEqual([]);expect(groups.pinned.map(item=>item.id)).toEqual(['pin'])
  expect(categoryAttention(sessions,{}, {},false,store.state.prefs.customFolders)[folder.id]).toMatchObject([{id:'c',reason:'waiting'}])
})
it('keeps the legacy/mobile category projection limited to built-in categories',()=>{
  const store=create(),folder=store.createFolder('Research'),session=summary('c',{cwd:'/work/code/web-app',categoryOverride:folder.id})
  expect(conversationFolder(session,[folder])).toBe(folder.id);expect(conversationCategory(session)).toBe('dev');expect(isConversationCategory(folder.id)).toBe(false)
  expect(newConversationCategory(undefined,session,[folder])).toBe(folder.id);expect(newConversationCategory(folder.id,undefined,[folder])).toBe(folder.id)
  expect(sanitizeCollapsedCategories({[folder.id]:true,operation:true})).toEqual({operation:true})
  expect(sanitizeCollapsedCategories({[folder.id]:true},[folder])).toEqual({[folder.id]:true})
})

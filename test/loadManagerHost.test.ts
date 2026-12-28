import {execFileSync} from 'node:child_process'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,test,vi} from 'vitest'
import {LoadManagerHost} from '../src/main/loadManagerHost'
import {loadProject,projectAllowed} from '../src/main/loadManager/project'
import {emptyLoadView,loadMargin,type LoadSettings} from '../src/shared/loadManager'

function host(over:{enabled?:boolean;settings?:LoadSettings;confirm?:boolean;start?:()=>Promise<void>}={}) {
  const state={enabled:over.enabled ?? true,settings:over.settings,created:0,stopped:0}
  const deps={
    cores:10,enabled:()=>state.enabled,settings:()=>state.settings,save:(next:LoadSettings)=>{state.settings=next},
    create:()=>{state.created++;return {
      start:over.start ?? (async()=>undefined),stop:async()=>{state.stopped++},settingsChanged:vi.fn(),
      view:()=>({...emptyLoadView(10,state.settings,'on'),mac:{...emptyLoadView(10,state.settings).mac,busy:6}}),
      engine:()=>({env:{A:'1'},pathPrefix:'/w',args:['-c','x']}),
      folder:async(job:string)=>({app:'/code/app',plain:'/nogit'})[job] ?? null
    }},
    changed:vi.fn(),
    project:async(cwd:string)=>cwd==='/nogit'?null:{folder:'/code/app',origin:'https://host/app',name:'app'},
    confirmProject:vi.fn(async()=>over.confirm ?? true)
  }
  return {state,deps,host:new LoadManagerHost(deps)}
}

test('off: nothing starts, engines and the conversation limit are untouched, the view says off',async()=>{
  const {state,host:it}=host({enabled:false})
  await it.sync()
  expect(state.created).toBe(0)
  expect(it.engine('claude','c')).toEqual({env:{},pathPrefix:'',args:[]})
  expect(it.room()).toBeUndefined()
  expect(it.view()).toMatchObject({status:'off',mac:{busy:null,margin:2}})
})
test('a quick on, off, on never leaves two queues',async()=>{
  const {state,host:it}=host()
  void it.sync();state.enabled=false;void it.sync();state.enabled=true;await it.sync()
  expect(state.created-state.stopped).toBe(1)
  expect(it.engine('codex')).toMatchObject({pathPrefix:'/w'})
  expect(it.room()).toEqual({max:24,busy:6,cores:10,margin:2})
})
test('a queue that cannot start never prevents an engine from starting',async()=>{
  const error=vi.spyOn(console,'error').mockImplementation(()=>undefined)
  const {host:it}=host({start:async()=>{throw Error('socket')}})
  await it.sync()
  expect(it.engine('claude','c').env).toEqual({A:'1'})
  error.mockRestore()
})
test('settings: bounds, default with null, and nothing that needs a native dialog',()=>{
  const {state,host:it}=host({settings:{connector:'/bin/tool',allowedProjects:[{folder:'/a',origin:null},{folder:'/b',origin:'o'}]}})
  expect(it.patch({margin:3,maxConversations:8})).toMatchObject({margin:3,maxConversations:8})
  expect(it.patch({margin:null}).margin).toBeUndefined()
  for(const bad of [{margin:10},{margin:1.5},{maxConversations:3},{maxConversations:25},null,[],{connector:'/tmp/evil'},{allowedProjects:[{folder:'/new',origin:null}]},{allowedProjects:[{folder:'/b',origin:'other'}]}])expect(()=>it.patch(bad)).toThrow()
  expect(host({settings:{connector:'/bin/tool'}}).host.patch({connector:undefined}).connector).toBeUndefined()
  expect(it.patch({allowedProjects:[{folder:'/b',origin:'o'}]}).allowedProjects).toEqual([{folder:'/b',origin:'o'}])
  expect(state.settings?.connector).toBe('/bin/tool')
  expect(it.patch({connector:null}).connector).toBeUndefined()
})
test('a project leaves only after the native answer, and a new origin asks again',async()=>{
  const refused=host({confirm:false})
  await refused.host.sync()
  expect(await refused.host.allowProject('app')).toBe(false)
  expect(refused.state.settings).toBeUndefined()
  const {state,deps,host:it}=host({settings:{allowedProjects:[{folder:'/code/app',origin:'https://host/old'}]}})
  await it.sync()
  expect(await it.allowProject('app')).toBe(true)
  expect(state.settings?.allowedProjects).toEqual([{folder:'/code/app',origin:'https://host/app'}])
  expect(await it.allowProject('app')).toBe(true)
  expect(deps.confirmProject).toHaveBeenCalledTimes(1)
  await expect(it.allowProject('plain')).rejects.toThrow('git')
})
test('a command that left the queue, or a module that is off, gets a plain sentence and no question',async()=>{
  const {deps,host:it}=host()
  await expect(it.allowProject('app')).rejects.toThrow('n’est plus dans la file')
  await it.sync()
  for(const gone of ['ended','/code/app'])await expect(it.allowProject(gone)).rejects.toThrow('n’est plus dans la file')
  expect(deps.confirmProject).not.toHaveBeenCalled()
})
test('real git: worktrees and submodules are recognised, a folder that points at an allowed repository is not',async()=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'load-project-'))),at=(...parts:string[])=>join(dir,...parts)
  const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=t','-c','user.email=t@t.invalid','-c','protocol.file.allow=always',...args],{cwd,stdio:'pipe'})
  try {
    for(const name of ['app','lib']) {mkdirSync(at(name));git(at(name),'init','-q');git(at(name),'commit','-q','--allow-empty','-m','a')}
    git(at('app'),'remote','add','origin','https://host/team/app')
    git(at('app'),'worktree','add','-q',at('tree'))
    git(at('app'),'submodule','add','-q',at('lib'),'lib')
    mkdirSync(at('tree','src'))
    const app={folder:at('app'),origin:'https://host/team/app',name:'app'}
    expect(await loadProject(at('app'))).toEqual(app)
    expect(await loadProject(at('tree','src'))).toEqual(app)
    // The folder decides, never a git variable Apex was started with.
    vi.stubEnv('GIT_DIR',at('lib','.git'));vi.stubEnv('GIT_WORK_TREE',at('lib'))
    try{expect(await loadProject(at('app'))).toEqual(app)}finally{vi.unstubAllEnvs()}
    expect(await loadProject(at('app','lib'))).toMatchObject({folder:at('app','.git','modules','lib')})
    mkdirSync(at('private'));writeFileSync(at('private','diary.txt'),'x')
    for(const target of [at('app','.git'),at('app','.git','worktrees','tree'),at('app','.git','modules','lib')]) {
      writeFileSync(at('private','.git'),`gitdir: ${target}\n`)
      expect(await loadProject(at('private')),target).toBeNull()
    }
    mkdirSync(at('archive','.git','objects'),{recursive:true});mkdirSync(at('archive','.git','refs'))
    writeFileSync(at('archive','.git','HEAD'),'ref: refs/heads/main\n');writeFileSync(at('archive','.git','commondir'),at('app','.git'))
    expect(await loadProject(at('archive'))).toBeNull()
    expect(await loadProject(dir)).toBeNull()
  } finally {rmSync(dir,{recursive:true,force:true})}
})
test('project: worktrees share the main folder, credentials never stay in the origin',async()=>{
  const answers:Record<string,string|null>={'rev-parse':'true\n/code/app/.git\n/code/app-worktree',worktree:'worktree /code/app\n\nworktree /code/app-worktree',config:'https://user:secret@host/team/app.git'}
  const project=await loadProject('/code/app-worktree',async(_cwd,args)=>answers[args[0]])
  expect(project).toEqual({folder:'/code/app',origin:'https://host/team/app',name:'app'})
  expect(await loadProject('/tmp',async()=>null)).toBeNull()
  expect(projectAllowed(project,undefined)).toBe(false)
  expect(projectAllowed(null,{allowedProjects:[]})).toBe(false)
  expect(projectAllowed(project,{allowedProjects:[{folder:'/code/app',origin:'https://host/team/app'}]})).toBe(true)
})
test('margin: a fifth of the cores by default, never the whole Mac',()=>{
  expect([loadMargin(10),loadMargin(8),loadMargin(1),loadMargin(10,{margin:0}),loadMargin(4,{margin:9})]).toEqual([2,2,0,0,3])
})

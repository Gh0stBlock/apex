import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {Accounts} from '../src/main/accounts'
import {Store} from '../src/main/store'

vi.mock('../src/main/env',()=>({claudeBin:async()=>'/fixture/claude',claudeHome:()=>'/fixture/home',dataDir:()=>'/fixture',childEnv:async()=>({PATH:'/usr/bin'}),cliGlobalConfigPath:()=>'/fixture/no-config'}))
const cleanup:(()=>void)[]=[]
afterEach(()=>{for(const dispose of cleanup.splice(0))dispose()})
function fixture(){
  const dir=mkdtempSync(join(tmpdir(),'apex-browser-account-')),store=new Store(dir)
  store.state.accounts=[{id:'friend',label:'Friend',letter:'F',color:'#000',kind:'profile',configDir:dir,loggedIn:false}]
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:vi.fn(()=>true)})
  const open=vi.fn(async()=>{}),spawn=vi.fn(()=>child),service=new Accounts(store,()=>{},{open,spawn:spawn as any})
  vi.spyOn(service,'ensureProfileLinks').mockReturnValue([])
  const status=vi.spyOn(service,'authStatus'),refresh=vi.spyOn(service,'refreshUsage').mockResolvedValue()
  cleanup.push(()=>{service.dispose();store.flush();rmSync(dir,{recursive:true,force:true})})
  const start=async()=>{const login=service.login('friend');await vi.waitFor(()=>expect(spawn).toHaveBeenCalledTimes(1));child.stdout.write('https://claude.com/cai/oauth/authorize?state=fixture&code_challenge=fixture\n');await login}
  return{store,service,child,spawn,status,refresh,start}
}
it('waits for native completion and verified identity before marking a browser sign-in complete',async()=>{
  const t=fixture();let finish!:(value:any)=>void;t.status.mockImplementation(()=>new Promise(resolve=>{finish=resolve}))
  await t.start();expect(t.store.account('friend')?.loginPending).toBe(true);expect(t.status).not.toHaveBeenCalled()
  t.child.emit('close',0);expect(t.store.account('friend')?.loginPending).toBe(true)
  finish({loggedIn:true,email:'friend@example.com'})
  await vi.waitFor(()=>expect(t.store.account('friend')).toMatchObject({loggedIn:true,email:'friend@example.com',loginPending:false}))
  expect(t.refresh).toHaveBeenCalledExactlyOnceWith('friend')
})
it('ignores an in-flight successful auth response after cancellation',async()=>{
  const t=fixture();let finish!:(value:any)=>void;t.status.mockImplementation(()=>new Promise(resolve=>{finish=resolve}))
  await t.start();t.child.emit('close',0);t.service.cancelLogin('friend');finish({loggedIn:true,email:'late@example.com'})
  await Promise.resolve();await Promise.resolve()
  expect(t.store.account('friend')).toMatchObject({loggedIn:false,loginPending:false});expect(t.store.account('friend')?.email).toBeUndefined();expect(t.refresh).not.toHaveBeenCalled()
})
it('does not report success when the native client finishes without a verified login',async()=>{
  const t=fixture();t.status.mockResolvedValue({loggedIn:false});await t.start();t.child.emit('close',0)
  await vi.waitFor(()=>expect(t.store.account('friend')?.loginPending).toBe(false))
  expect(t.store.account('friend')?.error).toContain('vérifiée');expect(t.refresh).not.toHaveBeenCalled()
})
it('reconnects a signed-out account with its last email pre-filled and reports a different account',async()=>{
  const t=fixture();t.store.state.prefs.language='en'
  t.store.patchAccount('friend',{kind:'cli',configDir:null,email:'friend@example.com',loggedIn:false})
  t.status.mockResolvedValue({loggedIn:true,email:'work@example.com'})
  await t.start()
  expect((t.spawn.mock.calls[0] as any[])[1]).toEqual(expect.arrayContaining(['auth','login','--claudeai','--email','friend@example.com']))
  expect((t.spawn.mock.calls[0] as any[])[2].cwd).toBe('/fixture/home')
  t.child.emit('close',0)
  await vi.waitFor(()=>expect(t.store.account('friend')?.loginPending).toBe(false))
  expect(t.store.account('friend')).toMatchObject({loggedIn:true,email:'work@example.com'})
  expect(t.store.account('friend')?.error).toBe('Signed in as work@example.com, not friend@example.com. If that is not the account you wanted, use Reconnect in Options and choose friend@example.com.')
  expect(t.refresh).toHaveBeenCalledExactlyOnceWith('friend')
})
it('reconnects the same account without a notice',async()=>{
  const t=fixture()
  t.store.patchAccount('friend',{kind:'cli',configDir:null,email:'Friend@Example.com',loggedIn:false})
  t.status.mockResolvedValue({loggedIn:true,email:'friend@example.com'})
  await t.start();t.child.emit('close',0)
  await vi.waitFor(()=>expect(t.store.account('friend')).toMatchObject({loggedIn:true,loginPending:false}))
  expect(t.store.account('friend')?.error).toBeUndefined()
})
it('marks an expired Claude OAuth login signed out while keeping its email for reconnect',async()=>{
  const t=fixture()
  const past=Date.now()-60_000
  t.store.patchAccount('friend',{loggedIn:true,email:'friend@example.com',loginExpiresAt:past})
  t.status.mockResolvedValue({loggedIn:false,expired:true,loginExpiresAt:past,email:'friend@example.com'})
  await t.service.check('friend')
  expect(t.store.account('friend')).toMatchObject({loggedIn:false,email:'friend@example.com',error:'Session expirée. Clique sur Se reconnecter.'})
  expect(t.store.account('friend')?.loginExpiresAt).toBeUndefined()
  t.store.patchAccount('friend',{loggedIn:true,email:'friend@example.com',loginExpiresAt:past,error:undefined})
  await t.service.refreshAllUsage(false)
  expect(t.store.account('friend')).toMatchObject({loggedIn:false,email:'friend@example.com',error:'Session expirée. Clique sur Se reconnecter.'})
})

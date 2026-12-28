import {lstatSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,symlinkSync,writeFileSync,utimesSync,existsSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {Onboarding,readAccountLocalTools} from '../src/main/onboarding'
import {Store} from '../src/main/store'
import {expectedAccountEmail,matchesExpectedEmail} from '../src/shared/onboarding'
import type {Account} from '../src/shared/types'
import {execFileSync} from 'node:child_process'

afterEach(()=>vi.useRealTimers())
function setup() {
  const dir=mkdtempSync(join(tmpdir(),'apex-setup-')),store=new Store(dir),profile=join(dir,'profile')
  mkdirSync(profile);writeFileSync(join(profile,'.claude.json'),JSON.stringify({oauthAccount:{accountUuid:'fixture-account',organizationUuid:'fixture-org',emailAddress:'real@example.com'}}))
  const account:Account={id:'fixture',label:'Work',letter:'W',color:'#000',kind:'profile',configDir:profile,loggedIn:true,email:'real@example.com',orgId:'fixture-org'}
  store.state.accounts=[account]
  const accounts={get:(id:string)=>id===account.id?account:undefined,list:()=>[account],check:vi.fn(async()=>account),update:vi.fn((_id,patch)=>Object.assign(account,patch))}
  const recurrences={cloud:vi.fn(async()=>({tasks:[],checkedAt:1})),options:vi.fn(async()=>({connectors:[{name:'Notion',url:'https://private-connector.invalid',id:'private-connector'}]}))}
  const openTerminal=vi.fn(async(_file:string)=>{}),verifyView=vi.fn(async()=>{})
  const service=new Onboarding({store,accounts:accounts as any,recurrences:recurrences as any,defaultCwd:join(dir,'Apex'),binaries:async()=>({claude:'/native/claude',codex:null}),openTerminal,verifyView})
  return {dir,store,account,accounts,recurrences,openTerminal,verifyView,service}
}
describe('Guided setup',()=>{
  it('keeps an expected email distinct from actual verified identity',()=>{
    expect(expectedAccountEmail('  Person@Example.com  ')).toBe('Person@Example.com')
    expect(()=>expectedAccountEmail('not-an-email')).toThrow('invalide')
    const t=setup();t.account.expectedEmail='other@example.com'
    expect(matchesExpectedEmail(t.account)).toBe(false)
    t.account.expectedEmail='REAL@example.com';expect(matchesExpectedEmail(t.account)).toBe(true)
    t.service.dispose();t.store.flush()
  })
  it('offers first-run setup for fresh state while migrating existing accounts without reopening onboarding',()=>{
    const freshDir=mkdtempSync(join(tmpdir(),'apex-first-run-')),fresh=new Store(freshDir)
    expect(fresh.state.prefs.setupCompleted).toBe(false)
    fresh.state.accounts=[{id:'auto-imported'} as Account];fresh.flush()
    expect(new Store(freshDir).state.prefs.setupCompleted).toBe(false)
    const legacyDir=mkdtempSync(join(tmpdir(),'apex-legacy-'))
    writeFileSync(join(legacyDir,'state.json'),JSON.stringify({version:1,prefsVersion:2,accounts:[{id:'legacy'}],sessions:{},prefs:{defaultModel:'claude-opus-5-5',defaultEffort:'high',defaultMode:'bypassPermissions'}}))
    const legacy=new Store(legacyDir)
    expect(legacy.state.prefs.setupCompleted).toBe(true)
    expect(legacy.state.prefs.defaultMode).toBe('bypassPermissions')
    expect(legacy.state.prefs.defaultEffort).toBe('high')
    expect(legacy.state.prefs.defaultModel).toBe('opus')
    // Explicit non-5.5 choices stay untouched during v2 -> v3 migration, and v3 stays untouched if user picks 5.5 again.
    const explicitDir=mkdtempSync(join(tmpdir(),'apex-legacy-fable-'))
    writeFileSync(join(explicitDir,'state.json'),JSON.stringify({version:1,prefsVersion:2,accounts:[{id:'legacy'}],sessions:{},prefs:{defaultModel:'fable',defaultMode:'default'}}))
    expect(new Store(explicitDir).state.prefs.defaultModel).toBe('fable')
    const pinnedV3Dir=mkdtempSync(join(tmpdir(),'apex-v3-pinned-'))
    writeFileSync(join(pinnedV3Dir,'state.json'),JSON.stringify({version:1,prefsVersion:3,accounts:[{id:'legacy'}],sessions:{},prefs:{defaultModel:'claude-opus-5-5',defaultMode:'default'}}))
    expect(new Store(pinnedV3Dir).state.prefs.defaultModel).toBe('claude-opus-5-5')
  })
  it('coalesces read-only service verification and publishes only connector names, not provider payloads',async()=>{
    const t=setup()
    const [first,second]=await Promise.all([t.service.inspect(t.account.id),t.service.inspect(t.account.id)])
    expect(first).toEqual(second);expect(first.cloudAccess).toBe('verified')
    expect(first.connectors).toEqual(['Notion']);expect(JSON.stringify(first)).not.toContain('private-connector')
    expect(t.recurrences.cloud).toHaveBeenCalledExactlyOnceWith(t.account.id,true)
    expect((await t.service.snapshot()).checks).toHaveLength(1)
    t.account.email='changed@example.com';expect((await t.service.snapshot()).checks).toEqual([])
    t.service.dispose();t.store.flush()
  })
  it('does not claim cloud availability on failed verification or unsupported Codex transport',async()=>{
    const t=setup();t.recurrences.cloud.mockRejectedValueOnce(Error('Unavailable'))
    expect((await t.service.inspect(t.account.id)).cloudAccess).toBe('unavailable')
    t.account.provider='codex';expect((await t.service.inspect(t.account.id)).cloudAccess).toBe('unsupported')
    expect(t.recurrences.cloud).toHaveBeenCalledTimes(1)
    t.service.dispose();t.store.flush()
  })
  it('opens one isolated official selector and imports its selected environment without changing shared profile settings',async()=>{
    const t=setup();vi.useFakeTimers()
    await Promise.all([t.service.selectCloud(t.account.id),t.service.selectCloud(t.account.id)])
    expect(t.openTerminal).toHaveBeenCalledTimes(1)
    const script=t.openTerminal.mock.calls[0][0],source=readFileSync(script,'utf8')
    expect(source).toContain('/remote-env');expect(source).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR')
    expect(source).toContain('PICKER_PARENT=$$')
    execFileSync('/bin/zsh',['-n',script])
    expect(t.verifyView).toHaveBeenCalledTimes(1)
    const settings=join(t.dir,'cloud-setup',t.account.id,'settings.json')
    writeFileSync(settings,JSON.stringify({remote:{defaultEnvironmentId:'env_fixtureCloud123'}}));utimesSync(settings,new Date(Date.now()+1),new Date(Date.now()+1))
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.accounts.update).toHaveBeenCalledWith(t.account.id,{cloudEnvId:'env_fixtureCloud123'})
    expect((await t.service.snapshot()).selections[0]).toMatchObject({state:'selected',environmentId:'env_fixtureCloud123'})
    expect(readFileSync(join(t.account.configDir!,'.claude.json'),'utf8')).not.toContain('env_fixtureCloud123')
    expect(existsSync(script)).toBe(false)
    t.service.dispose();t.store.flush()
  })
  it('refuses a selector result if the account identity changes before selection is saved',async()=>{
    const t=setup();vi.useFakeTimers();await t.service.selectCloud(t.account.id)
    t.account.orgId='other-org'
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.accounts.update).not.toHaveBeenCalled()
    expect((await t.service.snapshot()).selections).toEqual([])
    t.service.dispose();t.store.flush()
  })
  it('finishes with a real working directory, keeping cloud optional and rejecting an unconnected account',()=>{
    const t=setup()
    expect(()=>t.service.complete('relative')).toThrow('existant')
    t.service.complete(t.dir,'default')
    expect(t.store.state.prefs).toMatchObject({lastCwd:t.dir,setupCompleted:true,defaultMode:'default'})
    t.account.loginPending=true;expect(()=>t.service.complete(t.dir)).toThrow('compte');t.account.loginPending=false
    t.account.expectedEmail='other@example.com';expect(()=>t.service.complete(t.dir)).toThrow('identité');t.account.expectedEmail=undefined
    t.account.loggedIn=false;expect(()=>t.service.complete(t.dir)).toThrow('compte')
    t.service.dispose();t.store.flush()
  })
  it('cancels a pending picker without importing a later settings change',async()=>{
    const t=setup();vi.useFakeTimers();await t.service.selectCloud(t.account.id)
    t.service.cancelCloud(t.account.id)
    writeFileSync(join(t.dir,'cloud-setup',t.account.id,'settings.json'),JSON.stringify({remote:{defaultEnvironmentId:'env_lateSelection123'}}))
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.accounts.update).not.toHaveBeenCalled()
    expect((await t.service.snapshot()).selections[0].state).toBe('cancelled')
    expect(existsSync(t.openTerminal.mock.calls[0][0])).toBe(false)
    t.service.dispose();t.store.flush()
  })
  it('never writes the selector files through a link, and leaves no script when Terminal cannot open',async()=>{
    const t=setup(),root=join(t.dir,'cloud-setup'),view=join(root,t.account.id),mine=join(t.dir,'mine'),outside=join(t.dir,'outside')
    mkdirSync(view,{recursive:true});writeFileSync(mine,'my own file')
    for(const name of ['.claude.json','choose-cloud.command'])symlinkSync(mine,join(view,name))
    t.openTerminal.mockRejectedValueOnce(Error('no Terminal'))
    await expect(t.service.selectCloud(t.account.id)).rejects.toThrow('no Terminal')
    expect(readFileSync(mine,'utf8')).toBe('my own file');expect(lstatSync(join(view,'.claude.json')).isSymbolicLink()).toBe(false)
    expect(JSON.parse(readFileSync(join(view,'.claude.json'),'utf8')).hasCompletedOnboarding).toBe(true)
    expect(existsSync(join(view,'choose-cloud.command'))).toBe(false)
    rmSync(root,{recursive:true});mkdirSync(outside);symlinkSync(outside,root)
    await expect(t.service.selectCloud(t.account.id)).rejects.toThrow('invalide');expect(readdirSync(outside)).toEqual([])
    t.service.dispose();t.store.flush()
  })
  it('offers a dedicated workspace without creating it until setup finishes, then remembers the chosen account',async()=>{
    const t=setup(),cwd=(await t.service.snapshot()).defaultCwd
    expect(cwd).toBe(join(t.dir,'Apex'));expect(existsSync(cwd)).toBe(false)
    expect(()=>t.service.complete(cwd,'default','missing')).toThrow('compte');expect(existsSync(cwd)).toBe(false)
    t.service.complete(cwd,'default',t.account.id)
    expect(statSync(cwd).isDirectory()).toBe(true);expect(statSync(cwd).mode&0o777).toBe(0o700)
    expect(t.store.state.prefs).toMatchObject({lastCwd:cwd,defaultAccountId:t.account.id,setupCompleted:true})
    t.service.dispose();t.store.flush()
  })
  it('does not invent a missing user-chosen folder or finish while a non-native model catalog is unavailable',()=>{
    const t=setup(),missing=join(t.dir,'some-other-folder')
    expect(()=>t.service.complete(missing,'default',t.account.id)).toThrow('existant');expect(existsSync(missing)).toBe(false)
    t.account.provider='codex';expect(()=>t.service.complete(t.dir,'default',t.account.id)).toThrow('modèles')
    t.account.models=[{value:'gpt-fixture',label:'Fixture'}];t.service.complete(t.dir,'default',t.account.id)
    expect(t.store.state.prefs.defaultAccountId).toBe(t.account.id)
    t.service.dispose();t.store.flush()
  })
  it('reads only local MCP server names per provider (handling missing configs cleanly and never leaking credentials)',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-tools-'))
    const empty=readAccountLocalTools({id:'c-empty',provider:'claude',label:'Claude',letter:'C',color:'#000',kind:'profile',configDir:join(dir,'missing'),loggedIn:true},{home:dir,storeDir:dir})
    expect(empty).toEqual({localTools:[]})

    const claudeDir=join(dir,'claude-prof');mkdirSync(claudeDir,{recursive:true})
    writeFileSync(join(claudeDir,'.claude.json'),JSON.stringify({mcpServers:{slack:{command:'npx',env:{SLACK_TOKEN:'secret-token-123'}},relais_browser:{url:'http://127.0.0.1'},disabled_srv:{disabled:true},github:{command:'gh'}}}))
    const claudeTools=readAccountLocalTools({id:'c1',provider:'claude',label:'Claude',letter:'C',color:'#000',kind:'profile',configDir:claudeDir,loggedIn:true},{home:dir,storeDir:dir})
    expect(claudeTools.localTools).toEqual(['Slack','GitHub'])
    expect(claudeTools.mcpConfigPath).toBe(join(claudeDir,'.claude.json'))
    expect(JSON.stringify(claudeTools)).not.toContain('secret-token-123')

    const codexDir=join(dir,'codex-prof');mkdirSync(codexDir,{recursive:true})
    writeFileSync(join(codexDir,'config.toml'),'[mcp_servers.slack]\nurl = "https://example.invalid"\n[mcp_servers."linear-mcp"]\ntoken = "secret-codex"\n[mcp_servers.relais_browser]\n')
    const codexTools=readAccountLocalTools({id:'o1',provider:'codex',label:'ChatGPT',letter:'C',color:'#000',kind:'profile',configDir:codexDir,loggedIn:true},{home:dir,storeDir:dir})
    expect(codexTools.localTools).toEqual(['Slack','Linear Mcp'])
    expect(codexTools.mcpConfigPath).toBe(join(codexDir,'config.toml'))
    expect(JSON.stringify(codexTools)).not.toContain('secret-codex')

    const googleDir=join(dir,'antigravity-profile','config');mkdirSync(googleDir,{recursive:true})
    writeFileSync(join(googleDir,'mcp_config.json'),JSON.stringify({mcpServers:{slack:{env:{TOKEN:'secret-google'}},notion:{url:'https://mcp.notion.invalid'}}}))
    const googleTools=readAccountLocalTools({id:'antigravity-personal',provider:'antigravity',label:'Google',letter:'G',color:'#000',kind:'profile',configDir:null,loggedIn:true},{home:dir,storeDir:dir})
    expect(googleTools.localTools).toEqual(['Slack','Notion'])
    expect(googleTools.mcpConfigPath).toBe(join(googleDir,'mcp_config.json'))
    expect(JSON.stringify(googleTools)).not.toContain('secret-google')
  })
})

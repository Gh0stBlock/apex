// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {AccountsPanel} from '../../src/renderer/src/components/AccountsPanel'

const mocks=vi.hoisted(()=>({state:{} as any,login:vi.fn(),check:vi.fn(),refresh:vi.fn(),prefs:vi.fn(),toast:vi.fn(),setupState:vi.fn(),inspect:vi.fn(),openExternal:vi.fn(),reveal:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({getState:()=>mocks.state,useApp:(selector:any)=>selector(mocks.state),api:{loginAccount:mocks.login,checkAccount:mocks.check,refreshUsage:mocks.refresh,openExternal:mocks.openExternal,setPrefs:mocks.prefs,updateAccount:vi.fn(),removeAccount:vi.fn(),logoutAccount:vi.fn(),reveal:mocks.reveal,setupState:mocks.setupState,inspectSetupAccount:mocks.inspect},toast:mocks.toast,openAccounts:vi.fn(),openSetup:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(value:string)=>value}))
vi.mock('../../src/renderer/src/components/RemotePanel',()=>({RemotePanel:()=>null}))
vi.mock('../../src/renderer/src/components/AccountList',()=>({AccountList:({accounts,children}:any)=><div>{accounts.map((a:any)=><div key={a.id} data-account={a.id}>{children(a)}</div>)}</div>}))

const signedOut={id:'cli',label:'alex.personal',letter:'J',color:'#D97757',kind:'cli',configDir:null,email:'alex.personal@example.com',loggedIn:false,subscriptionType:'Claude Ultra'}
const signedIn={id:'p-1',label:'work account',letter:'N',color:'#788C5D',kind:'profile',configDir:'/fixture/p-1',email:'work@example.com',loggedIn:true}
const dom = useDomHost()
beforeEach(()=>{for(const value of Object.values(mocks))if(vi.isMockFunction(value))value.mockReset()
  mocks.login.mockResolvedValue(undefined);mocks.refresh.mockResolvedValue(undefined)
  mocks.setupState.mockResolvedValue({claudeAvailable:true,codexAvailable:true,defaultCwd:'/fixture',checks:[],selections:[],accountTools:{}})
  mocks.inspect.mockResolvedValue(undefined);mocks.openExternal.mockResolvedValue(undefined);mocks.reveal.mockResolvedValue(undefined)
  mocks.state={accounts:[signedOut,signedIn],prefs:{defaultAccountId:'p-1',autoSwitch:false,guardConnectors:true,language:'en'},claudeVersion:'fixture',dataDir:'/fixture',commonRulesPath:'/fixture/RULES.md'}})
const card=(id:string)=>dom.host.querySelector<HTMLElement>(`[data-account="${id}"]`)!
const buttons=(id:string)=>[...card(id).querySelectorAll<HTMLButtonElement>('button')]
const named=(id:string,text:string)=>buttons(id).find(button=>button.textContent?.trim().startsWith(text))

it('opens on the Accounts tab by default and places Language in the General tab',async()=>{
  await act(async()=>dom.root.render(<AccountsPanel/>))
  expect(card('cli')).toBeTruthy()
  expect(card('p-1')).toBeTruthy()
  expect(dom.host.querySelector('.settings-language')).toBeNull()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-settings-tab="general"]')!.click())
  expect(dom.host.querySelector('.settings-language')).not.toBeNull()
})

it('offers Reconnect directly on a signed-out account managed by the claude command, and starts the official sign-in',async()=>{
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const reconnect=named('cli','Reconnect')!
  expect(reconnect).toBeTruthy();expect(reconnect.closest('.account-actions')).toBeTruthy()
  expect(named('p-1','Reconnect')).toBeUndefined() // Signed-in accounts keep it under Options.
  await act(async()=>reconnect.click())
  expect(mocks.login).toHaveBeenCalledExactlyOnceWith('cli')
  await act(async()=>named('cli','Options')!.click())
  expect(card('cli').textContent).toContain('Shared with the claude command on this Mac')
})
it('shows sign-in progress instead of a second button, and Reconnect in Options once signed in',async()=>{
  mocks.state.accounts=[{...signedOut,loginPending:true},signedIn]
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const pending=named('cli','Signing in')!
  expect(pending.disabled).toBe(true)
  await act(async()=>named('p-1','Options')!.click())
  await act(async()=>named('p-1','Reconnect')!.click())
  expect(mocks.login).toHaveBeenCalledExactlyOnceWith('p-1')
})
it('labels a never-signed-in account Sign in and never offers it on API key accounts',async()=>{
  mocks.state.accounts=[{...signedOut,id:'new',email:undefined,kind:'profile',configDir:'/fixture/new'},{id:'api',provider:'abliteration',label:'Abliteration',letter:'A',color:'#000',kind:'profile',configDir:'/fixture/api',loggedIn:false}]
  await act(async()=>dom.root.render(<AccountsPanel/>))
  expect(named('new','Sign in')).toBeTruthy();expect(named('new','Reconnect')).toBeUndefined()
  expect(buttons('api').some(button=>/Sign in|Reconnect/.test(button.textContent ?? ''))).toBe(false)
})

it('shows a distinct provider logo on the account color, and observed Gemini limits inside the Google card', async () => {
  const now=Date.now()
  mocks.state.accounts=[{...signedIn,id:'c1',color:'#788C5D'},{...signedIn,id:'c2',color:'#C2557A'},
    {...signedIn,id:'o',provider:'codex'},{...signedIn,id:'g',provider:'antigravity',subscriptionType:'Google AI Ultra',
      usage:{status:'observed',updatedAt:now,fiveHour:{utilization:0.2768,resetsAt:now/1000+3600},sevenDay:{utilization:0.289,resetsAt:now/1000+86400}}}]
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const badge=(id:string)=>card(id).querySelector<HTMLElement>('.account-identity')!.previousElementSibling as HTMLElement
  const src=(id:string)=>badge(id).querySelector('img')!.src
  expect(src('c1')).toBe(src('c2'))
  expect(badge('c1').style.background).not.toBe(badge('c2').style.background)
  expect(new Set([src('c1'),src('o'),src('g')]).size).toBe(3)
  expect(card('g').textContent).toContain('Gemini quota used')
  expect([...card('g').querySelectorAll('.usage-num')].map(el=>el.textContent)).toEqual(['27.68 %','28.9 %'])
})

it('inherits the global mode and lets Google Antigravity override it once in General settings', async () => {
  mocks.state.accounts=[signedIn,{...signedIn,id:'g',provider:'antigravity'}]
  mocks.state.prefs.defaultMode='bypassPermissions'
  await act(async()=>dom.root.render(<AccountsPanel/>))
  expect(card('g').querySelector('select')).toBeNull()
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-settings-tab="general"]')!.click())
  const select=dom.host.querySelector<HTMLSelectElement>('[data-testid="antigravity-mode-select"]')!
  expect(select.value).toBe('bypassPermissions')
  expect(Array.from(select.options,option=>option.value)).toEqual(['default','acceptEdits','plan','bypassPermissions'])
  await act(async()=>{select.value='acceptEdits';select.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(mocks.prefs).toHaveBeenCalledWith({antigravityDefaultMode:'acceptEdits'})
})

it('shows each account connected tools and cloud configuration drawer for Claude, Codex and Google', async () => {
  const codex={...signedIn,id:'o',provider:'codex' as const,label:'ChatGPT'}
  const google={...signedIn,id:'g',provider:'antigravity' as const,label:'Google'}
  mocks.state.accounts=[signedIn,codex,google]
  mocks.setupState.mockResolvedValue({
    claudeAvailable:true,codexAvailable:true,defaultCwd:'/fixture',selections:[],
    checks:[{accountId:'p-1',identity:JSON.stringify(['p-1','claude',signedIn.email,undefined,'/fixture/p-1']),checkedAt:1,cloudAccess:'verified',connectors:['Slack','Notion'],localTools:['GitHub']}],
    accountTools:{
      'p-1':{localTools:['GitHub'],mcpConfigPath:'/fixture/p-1/.claude.json'},
      o:{localTools:['Linear'],mcpConfigPath:'/fixture/codex/config.toml'},
      g:{localTools:['Slack'],mcpConfigPath:'/fixture/google/mcp_config.json'}
    }
  })
  await act(async()=>dom.root.render(<AccountsPanel/>))
  expect(card('p-1').textContent).toContain('Cloud ready')
  expect(card('p-1').textContent).toContain('Slack')
  expect(card('p-1').textContent).toContain('Notion')
  expect(card('p-1').textContent).toContain('GitHub')
  expect(card('o').textContent).toContain('Linear')
  expect(card('g').textContent).toContain('Slack')

  await act(async()=>named('g','Configure')!.click())
  await act(async()=>named('g','mcp_config.json')!.click())
  expect(mocks.reveal).toHaveBeenCalledWith('/fixture/google/mcp_config.json')
  await act(async()=>named('p-1','Configure')!.click())
  await act(async()=>named('p-1','Scan tools')!.click())
  expect(mocks.inspect).toHaveBeenCalledWith('p-1')
})

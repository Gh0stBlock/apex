// @vitest-environment jsdom
import {act} from 'react'
import { useDomHost } from './helpers'
import {beforeEach,expect,it,vi} from 'vitest'
import {AccountsPanel} from '../../src/renderer/src/components/AccountsPanel'
import {Composer} from '../../src/renderer/src/components/Composer'
import {AbliterationBalanceSummary} from '../../src/renderer/src/components/AbliterationBilling'
import {spendingWeek} from '../../src/shared/apiSpending'
import {experientialModels} from '../../src/shared/experiential'
import {experientialCatalog,experientialGrants,EXP_KEY,EXP_MODEL} from '../experientialFixture'
import {ApiCost} from '../../src/renderer/src/components/ApiCost'
import {abliterationBalance} from '../../src/shared/abliteration'
const DEFAULT_PREFS={defaultModel:'claude-opus-5-5',defaultEffort:'xhigh',defaultMode:'bypassPermissions',autoSwitch:false,guardConnectors:true,recentCwds:[],language:'en'}

const mocks=vi.hoisted(()=>({state:{} as any,add:vi.fn(),setKey:vi.fn(),setExperiential:vi.fn(),refresh:vi.fn(),toast:vi.fn(),draft:vi.fn(),update:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(selector:any)=>selector(mocks.state),getState:()=>mocks.state,api:{addAccount:mocks.add,setAbliterationKey:mocks.setKey,setExperientialKey:mocks.setExperiential,refreshUsage:mocks.refresh,openExternal:vi.fn(),importFiles:vi.fn()},toast:mocks.toast,openAccounts:vi.fn(),openSetup:vi.fn(),setNewDraft:mocks.draft,interrupt:vi.fn(),pickFolder:vi.fn(),sendMessage:vi.fn(),updateSession:mocks.update,setConversationFastMode:vi.fn()}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(value:string)=>value}))
vi.mock('../../src/renderer/src/components/RemotePanel',()=>({RemotePanel:()=>null}))
vi.mock('../../src/renderer/src/components/AccountList',()=>({AccountList:({accounts,children}:any)=><div>{accounts.map((a:any)=><div key={a.id}>{children(a)}</div>)}</div>}))
vi.mock('../../src/renderer/src/components/Menu',()=>({Picker:({title,options,onChange,value,disabled}:any)=><select aria-label={title} value={value} disabled={disabled} onChange={event=>onChange(event.target.value)}>{options.flatMap((o:any)=>[o,...(o.children ?? [])]).map((o:any)=><option key={o.value} value={o.value} disabled={o.disabled}>{typeof o.label==='string'?o.label:o.value}</option>)}</select>}))
const dom = useDomHost()
beforeEach(()=>{mocks.add.mockReset();mocks.setKey.mockReset();mocks.setExperiential.mockReset();mocks.refresh.mockResolvedValue(undefined);mocks.toast.mockReset();mocks.draft.mockReset();mocks.update.mockReset()
  mocks.state={accounts:[{id:'api',provider:'abliteration',label:'Abliteration Work',letter:'A',color:'#000',kind:'profile',configDir:'/fixture',loggedIn:true,defaultModel:'abliterated-model-large-flash',models:[{value:'abliterated-model-large-flash',label:'Large Flash',efforts:['low','high','max'],defaultEffort:'high'}]}],prefs:DEFAULT_PREFS,sessions:[],statuses:{},newDraft:{accountId:'api',cwd:'/fixture',model:'abliterated-model-large-flash',effort:'high',permissionMode:'default'},claudeVersion:'fixture',dataDir:'/fixture',commonRulesPath:'/fixture/RULES.md'}
  mocks.state.backgrounds={};mocks.state.stopping={}})
const button=(text:string)=>[...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(button=>button.textContent===text)!
async function input(field:HTMLInputElement,value:string) {await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,value);field.dispatchEvent(new Event('input',{bubbles:true}))})}

it('connects an API key through the usual account form, masks it, coalesces clicks and clears it after success',async()=>{
  let finish!:(value:string)=>void;mocks.add.mockImplementation(()=>new Promise(resolve=>{finish=resolve}))
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const addToggle=dom.host.querySelector<HTMLButtonElement>('[data-testid="add-account-toggle"]')!
  const firstCard=dom.host.querySelector<HTMLElement>('.account-card')!
  expect(addToggle.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await act(async()=>addToggle.click())
  await act(async()=>button('Abliteration · API').click())
  const key=dom.host.querySelector<HTMLInputElement>('.add-account input[type="password"]')!
  expect(key.autocomplete).toBe('off');await input(key,'ak_fixture_00000000000')
  const connect=button('Connect API key');await act(async()=>{connect.click();connect.click()})
  expect(mocks.add).toHaveBeenCalledTimes(1);expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({provider:'abliteration',apiKey:'ak_fixture_00000000000'}))
  await act(async()=>finish('connected'));expect(key.value).toBe('')
  expect(dom.host.textContent).not.toContain('ak_fixture_00000000000')
})
it('shows API billing without Claude quota gauges or OAuth sign-in, and exposes key replacement',async()=>{
  mocks.state.accounts[0].apiBalance=abliterationBalance({data:{total_credits:101,total_usage:55.65}})
  mocks.state.accounts[0].apiSpending={weekStart:spendingWeek(),amountUsd:55.88,unpricedTokens:100,partial:true,estimated:true}
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const card=dom.host.querySelector<HTMLElement>('[data-provider="abliteration"]')!
  expect(card.textContent).toContain('Credit balance (API)');expect(card.textContent).not.toContain('5 h');expect(card.textContent).not.toContain('Anthropic')
  expect([...card.querySelectorAll('dd')].map(node=>node.textContent)).toEqual(['$45.35','≈ $55.88'])
  expect(card.textContent).toContain('Apex · estimate');expect(card.textContent).toContain('Partial estimate')
  expect(card.textContent).toContain('Total credited (API) : $101.00');expect(card.textContent).toContain('Account lifetime usage (API) : $55.65')
  await act(async()=>card.querySelector<HTMLButtonElement>('.account-options-toggle')!.click())
  expect(card.querySelector('input[type="password"]')).not.toBeNull();expect(card.textContent).toContain('Save key')
})
it('keeps model and effort selectable while responding and identifies the next-message setting',async()=>{
  mocks.state.sessions=[{id:'s',accountId:'api',provider:'abliteration',model:'abliterated-model-large-flash',effort:'high',pendingConfiguration:true}]
  mocks.state.statuses={s:'running'}
  mocks.state.accounts[0].models.push({value:'abliterated-model-large-v2',label:'Large v2',efforts:['low','high','max']})
  await act(async()=>dom.root.render(<Composer sessionId="s"/>))
  const models=dom.host.querySelector<HTMLSelectElement>('[aria-label="Abliteration models"]')!,effort=dom.host.querySelector<HTMLSelectElement>('[aria-label="Effort"]')!
  expect(models.disabled).toBe(false);expect(effort.disabled).toBe(false)
  expect(dom.host.querySelector('textarea')?.placeholder).toBe('Write while it works…')
  expect(dom.host.querySelector('select')!.disabled).toBe(true)
  await act(async()=>{models.value='abliterated-model-large-v2';models.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(mocks.update).toHaveBeenCalledWith('s',{model:'abliterated-model-large-v2'})
  await act(async()=>{effort.value='low';effort.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(mocks.update).toHaveBeenCalledWith('s',{effort:'low'})
  expect(dom.host.querySelector('[role="status"]')?.textContent).toContain('next message')
  expect(dom.host.querySelector('.fast-mode-toggle')).toBeNull()
})
it('shows a compact balance and weekly subtotal in the sidebar without nesting interactive controls',async()=>{
  const account={...mocks.state.accounts[0],apiBalance:{availableUsd:101,usageUsd:500,updatedAt:Date.now()},apiSpending:{weekStart:spendingWeek(),amountUsd:2.34,unpricedTokens:0,partial:false,estimated:true}}
  await act(async()=>dom.root.render(<AbliterationBalanceSummary account={account}/>))
  expect(dom.host.textContent).toBe('$101.00≈ $2.34 /wk');expect(dom.host.querySelector('button')).toBeNull()
  account.apiSpending.weekStart='2020-01-06'
  await act(async()=>dom.root.render(<AbliterationBalanceSummary account={account}/>))
  expect(dom.host.textContent).toBe('$101.00≈ $0.00 /wk')
})
it('offers only the project API models and supported efforts, never Opus aliases or native Fast mode',async()=>{
  await act(async()=>dom.root.render(<Composer sessionId={null}/>))
  const models=dom.host.querySelector<HTMLSelectElement>('[aria-label="Abliteration models"]')!
  expect([...models.options].map(option=>option.value)).toEqual(['abliterated-model-large-flash'])
  const effort=dom.host.querySelector<HTMLSelectElement>('[aria-label="Effort"]')!
  expect([...effort.options].map(option=>option.value)).toEqual(['low','high','max'])
  expect(dom.host.textContent).not.toContain('Opus');expect(dom.host.querySelector('.fast-mode-toggle')).toBeNull()
})
it('adds an Experiential key through the same masked account form and clears it after verification',async()=>{
  mocks.add.mockResolvedValue('experiential')
  await act(async()=>dom.root.render(<AccountsPanel/>))
  await act(async()=>dom.host.querySelector<HTMLButtonElement>('[data-testid="add-account-toggle"]')!.click())
  await act(async()=>button('Experiential · API').click())
  const key=dom.host.querySelector<HTMLInputElement>('.add-account input[type="password"]')!
  expect(key.placeholder).toBe('xpl_…');expect(key.autocomplete).toBe('off');await input(key,EXP_KEY)
  await act(async()=>button('Connect API key').click())
  expect(mocks.add).toHaveBeenCalledWith(expect.objectContaining({provider:'experiential',apiKey:EXP_KEY}))
  expect(key.value).toBe('');expect(dom.host.textContent).not.toContain(EXP_KEY)
})
it('shows wallet balance and daily key remaining separately, and replaces only the Experiential credential',async()=>{
  mocks.state.accounts[0]={...mocks.state.accounts[0],provider:'experiential',label:'Experiential',apiBalance:{availableUsd:85,usageUsd:15,updatedAt:Date.now()},apiKeyLimits:{dailyLimitUsd:5,dailyRemainingUsd:2.5,requestsPerMinute:10,tokensPerMinute:250000,updatedAt:Date.now()}}
  mocks.setExperiential.mockResolvedValue(undefined)
  await act(async()=>dom.root.render(<AccountsPanel/>))
  const card=dom.host.querySelector<HTMLElement>('[data-provider="experiential"]')!
  expect([...card.querySelectorAll('dd')].map(node=>node.textContent)).toEqual(['$85.00','$2.50'])
  expect(card.textContent).toContain('Cap : $5.00');expect(card.textContent).toContain('250,000 tokens/min');expect(card.querySelector('.usage-bar')).toBeNull()
  await act(async()=>card.querySelector<HTMLButtonElement>('.account-options-toggle')!.click())
  const key=card.querySelector<HTMLInputElement>('input[type="password"]')!;await input(key,EXP_KEY);await act(async()=>button('Save key').click())
  expect(mocks.setExperiential).toHaveBeenCalledWith('api',EXP_KEY);expect(mocks.setKey).not.toHaveBeenCalled();expect(key.value).toBe('')
})
it('offers separate free-only and standard Experiential models with the supported reasoning efforts',async()=>{
  mocks.state.accounts[0]={...mocks.state.accounts[0],provider:'experiential',models:experientialModels(experientialGrants(),experientialCatalog())}
  mocks.state.newDraft={...mocks.state.newDraft,model:`${EXP_MODEL}:free`,effort:'high'}
  await act(async()=>dom.root.render(<Composer sessionId={null}/>))
  const models=dom.host.querySelector<HTMLSelectElement>('[aria-label="Experiential models"]')!
  expect([...models.options].map(o=>o.value)).toContain(`${EXP_MODEL}:free`);expect([...models.options].map(o=>o.value)).toContain(EXP_MODEL)
  expect([...dom.host.querySelector<HTMLSelectElement>('[aria-label="Effort"]')!.options].map(o=>o.value)).toEqual(['low','high'])
  expect(dom.host.textContent).toContain('Free-only route');expect(dom.host.querySelector('.fast-mode-toggle')).toBeNull()
})
it('does not estimate Experiential bills using native subscription model prices',async()=>{
  await act(async()=>dom.root.render(<ApiCost provider="experiential" simulationModel="claude-opus-5-5" usage={{input:1e6,output:1e6,cacheRead:0,cacheWrite:0,total:2e6}}/>))
  expect(dom.host.textContent).toContain('Experiential route');expect(dom.host.textContent).not.toContain('$24.00');expect(dom.host.textContent).not.toContain('Estimated API equivalent')
})

it('enables No approvals in a running Antigravity conversation',async()=>{
  const google={...mocks.state.accounts[0],id:'g',provider:'antigravity',models:[{value:'gemini',label:'Gemini'}]}
  mocks.state.accounts=[google]
  mocks.state.sessions=[{id:'conversation',cwd:'/fixture',provider:'antigravity',accountId:'g',permissionMode:'default',model:'gemini',effort:'high'}]
  mocks.state.statuses={conversation:'running'}
  await act(async()=>dom.root.render(<Composer sessionId="conversation"/>))
  const select=dom.host.querySelector<HTMLSelectElement>('[aria-label="Permissions"]')!
  expect(select.disabled).toBe(false)
  expect(dom.host.querySelector('textarea')?.placeholder).toBe('Steer active turn…')
  expect(Array.from(select.options,o=>o.value)).toContain('bypassPermissions')
  await act(async()=>{select.value='bypassPermissions';select.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(mocks.update).toHaveBeenCalledWith('conversation',{permissionMode:'bypassPermissions'})
})

it.each(['idle','running'])('allows switching a %s Google conversation to Claude in the Mac composer', async status => {
  const base = mocks.state.accounts[0]
  mocks.state.accounts = [
    {...base,id:'g',provider:'antigravity',models:[{value:'gemini',label:'Gemini'}]},
    {...base,id:'c',provider:'claude'},
    {...base,id:'off',provider:'codex',loggedIn:false}
  ]
  mocks.state.sessions = [{id:'conversation',cwd:'/fixture',provider:'antigravity',accountId:'g',model:'gemini',effort:'high'}]
  mocks.state.statuses={conversation:status}
  await act(async()=>dom.root.render(<Composer sessionId="conversation"/>))
  const select=dom.host.querySelector<HTMLSelectElement>('[aria-label="Compte"]')!
  expect(select.disabled).toBe(false)
  expect(Array.from(select.options, option => [option.value,option.disabled])).toEqual([['auto:claude',false],['c',false],['off',true],['auto:antigravity',false],['g',status==='running'],['__google_remote__',false]])
  await act(async()=>{select.value='auto:claude';select.dispatchEvent(new Event('change',{bubbles:true}))})
  expect(mocks.update).toHaveBeenCalledWith('conversation',{accountId:'c',accountRouting:'auto'})
})

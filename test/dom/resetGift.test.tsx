// @vitest-environment jsdom
import {act} from 'react'
import {createRoot,type Root} from 'react-dom/client'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {SidebarAccounts} from '../../src/renderer/src/components/SidebarAccounts'
import {ResetCreditsSection} from '../../src/renderer/src/components/ResetCredits'

const mocks=vi.hoisted(()=>({state:{} as any,use:vi.fn(),toast:vi.fn()}))
vi.mock('../../src/renderer/src/store',()=>({useApp:(select:any)=>select(mocks.state),getState:()=>mocks.state,setSidebarAccountsCollapsed:vi.fn(),openAccounts:vi.fn(),api:{useResetCredit:mocks.use},toast:mocks.toast}))
vi.mock('../../src/renderer/src/i18n',()=>({useI18n:()=>({language:'en',t:(fr:string,en?:string)=>en ?? fr}),translate:(value:string)=>value}))
const now=Date.now()/1000,DAY=86400
const chatgpt={id:'codex-cli',provider:'codex',label:'ChatGPT',letter:'C',color:'#4B9485',kind:'cli',configDir:null,loggedIn:true,
  usage:{status:'allowed',updatedAt:Date.now(),windows:[{utilization:.4,resetsAt:now+3*DAY,label:'7 jours'}]},
  resetCredits:{available:2,updatedAt:Date.now(),credits:[{id:'late',title:'Full reset',grantedAt:now-9*DAY,expiresAt:now+22*DAY},{id:'soon',title:'Full reset',grantedAt:now-10*DAY,expiresAt:now+2*DAY}]}}
const claude={id:'p-1',label:'Claude Acme',letter:'N',color:'#D97757',kind:'profile',configDir:'/fixture',loggedIn:true,usage:{status:'allowed',updatedAt:Date.now(),sevenDay:{utilization:.1,resetsAt:now+DAY}}}
let root:Root,host:HTMLDivElement
beforeEach(()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);mocks.use.mockReset();mocks.toast.mockReset()
  mocks.state={prefs:{language:'en'},accounts:[claude,chatgpt]}
  host=document.createElement('div');document.body.append(host);root=createRoot(host)
})
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();vi.restoreAllMocks()})

it('shows a gift with the count on the folded Accounts heading and on the account that has resets, with their expiry',async()=>{
  await act(async()=>root.render(<SidebarAccounts/>))
  const head=host.querySelector('.accounts-head .reset-gift')!
  expect(head.textContent).toBe('2');expect(head.getAttribute('title')).toMatch(/^ChatGPT · 2 free limit resets · next expires .+ \(in 2 d\)$/);expect(head.hasAttribute('data-soon')).toBe(true)
  const lines=[...host.querySelectorAll('.account-line')]
  expect(lines[0].querySelector('.reset-gift')).toBeNull();expect(lines[1].querySelector('.reset-gift')?.getAttribute('aria-label')).toContain('2 free limit resets')
  mocks.state={...mocks.state,accounts:[claude,{...chatgpt,resetCredits:{available:0,credits:[],updatedAt:Date.now()}}]}
  await act(async()=>root.render(<SidebarAccounts/>));expect(host.querySelector('.reset-gift')).toBeNull()
})

it('lists each reset in Settings and spends one only after confirmation',async()=>{
  const confirm=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  mocks.use.mockResolvedValue('reset')
  await act(async()=>root.render(<ResetCreditsSection account={chatgpt as any}/>))
  expect([...host.querySelectorAll('.reset-credits-list li')].map(li=>li.textContent)).toEqual([expect.stringMatching(/^Full reset · expires .+ \(in 2 d\)$/),expect.stringMatching(/\(in 22 d\)$/)])
  const button=host.querySelector<HTMLButtonElement>('.reset-credits button')!
  await act(async()=>button.click());expect(mocks.use).not.toHaveBeenCalled()
  expect(confirm.mock.calls[0][0]).toContain('(now 7 d 40 %)')
  await act(async()=>button.click());expect(mocks.use).toHaveBeenCalledExactlyOnceWith('codex-cli');expect(mocks.toast).toHaveBeenCalledWith('Limits reset.','info')
})

it('says hours under a day, and an unknown date when ChatGPT reports only a count',async()=>{
  mocks.state={...mocks.state,accounts:[{...chatgpt,resetCredits:{available:1,updatedAt:Date.now(),credits:[{id:'today',grantedAt:now-DAY,expiresAt:now+5*3600+60}]}}]}
  await act(async()=>root.render(<SidebarAccounts/>))
  expect(host.querySelector('.accounts-head .reset-gift')?.getAttribute('aria-label')).toMatch(/1 free limit reset · expires .+ \(in 5 h\)$/)
  expect(host.querySelector('.accounts-head .reset-gift')?.getAttribute('role')).toBe('img')
  mocks.state={...mocks.state,accounts:[{...chatgpt,resetCredits:{available:3,updatedAt:Date.now()}}]}
  await act(async()=>root.render(<SidebarAccounts/>))
  expect(host.querySelector('.accounts-head .reset-gift')?.getAttribute('aria-label')).toBe('ChatGPT · 3 free limit resets · expiry date unknown')
})

it('shows Claude resets as a gift without a number, and Fable’s own weekly limit under the account',async()=>{
  const fableReset=now+3*DAY
  const claudeWithReset={...claude,usage:{...claude.usage,scoped:[{label:'Fable',utilization:.12,resetsAt:fableReset,sharePercent:50}]},resetCredits:{available:1,countUnknown:true,updatedAt:Date.now()-3600000,credits:[{id:'claude-limit-reset',grantedAt:now-3600}]}}
  mocks.state={...mocks.state,prefs:{language:'en',sidebarAccountsCollapsed:false},accounts:[claudeWithReset,chatgpt]}
  await act(async()=>root.render(<SidebarAccounts/>))
  // Two counted ChatGPT resets, plus Claude resets whose number Claude does not share.
  const head=host.querySelector('.accounts-head .reset-gift')!
  expect(head.textContent).toBe('2+');expect(head.getAttribute('title')).toContain('Claude Acme · Claude limit resets available')
  const line=host.querySelectorAll('.account-line')[0]
  expect(line.querySelector('.reset-gift')?.textContent).toBe('');expect(line.querySelector('.reset-gift')?.getAttribute('title')).toMatch(/^Claude limit resets available · use them on claude\.ai .+\/limit-reset .+ · checked by Claude /)
  const fable=host.querySelector('.account-line-scoped')!
  expect(fable.textContent).toContain('Fable');expect(fable.textContent).toContain('12 %');expect(fable.getAttribute('title')).toContain('up to 50% of weekly')
  // Only Claude resets: the heading shows the gift alone.
  mocks.state={...mocks.state,accounts:[claudeWithReset]}
  await act(async()=>root.render(<SidebarAccounts/>));expect(host.querySelector('.accounts-head .reset-gift')?.textContent).toBe('')
  await act(async()=>root.render(<ResetCreditsSection account={claudeWithReset as any}/>))
  expect(host.querySelector('.reset-credits button')).toBeNull();expect(host.querySelector('.reset-credits')?.textContent).toContain('/limit-reset fable')
})

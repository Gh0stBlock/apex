import {createRequire} from 'node:module'
import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs'
import {resolve,join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {spendingWeek} from '../src/shared/apiSpending'
import type {Account,SessionSummary} from '../src/shared/types'

it.skipIf(process.env.APEX_CHECK_SIDEBAR_FOOTER!=='1')('measures the compact footer, keyboard disclosure, persisted state and real provider windows in the production renderer',async()=>{
  const baseline=process.env.APEX_FOOTER_BASELINE==='1',directory=resolve('audit/2026-10-16/sidebar-footer-0.5.43'),{chromium}=createRequire(import.meta.url)('../promo-video/node_modules/playwright')
  const browser=await chromium.launch({headless:true}),results:any[]=[]
  try{for(const config of [
    {width:900,height:560,sidebar:220,language:'en',scheme:'dark',update:false},
    {width:1320,height:900,sidebar:280,language:'fr',scheme:'light',update:false},
    {width:1440,height:900,sidebar:560,language:'en',scheme:'dark',update:true},
    ...(!baseline?[{width:900,height:560,sidebar:220,language:'fr',scheme:'light',update:true} as const]:[])
  ] as const){
    const dir=mkdtempSync(join(tmpdir(),'apex-footer-ui-')),store=new Store(dir),page=await browser.newPage({viewport:{width:config.width,height:config.height},colorScheme:config.scheme}),errors:string[]=[],updates:string[]=[]
    const reset=Math.round(Date.now()/1000)+3600,week=reset+86400,usage=(session:number,weekly:number)=>({status:'allowed',isUsingOverage:false,updatedAt:Date.now(),fiveHour:{utilization:session,resetsAt:session?reset:0},sevenDay:{utilization:weekly,resetsAt:week}})
    const base={kind:'cli',configDir:null,color:'#788C5D',loggedIn:true} as const
    store.state.accounts=[{...base,id:'alpha',label:'Alpha',letter:'A',usage:usage(0,.49)},{...base,id:'beta',label:'Beta',letter:'B',usage:usage(.65,.73)},{...base,id:'gamma',label:'Gamma',letter:'G',usage:usage(0,.06)},
      {...base,id:'codex',provider:'codex',label:'ChatGPT',letter:'C',usage:{...usage(.04,.1),windows:[{label:'5 heures',utilization:.04,resetsAt:reset}]}},
      {...base,id:'api',provider:'abliteration',label:'API account',letter:'L',apiBalance:{availableUsd:27.95,usageUsd:4,updatedAt:Date.now()},apiSpending:{weekStart:spendingWeek(),amountUsd:14.01,unpricedTokens:0,partial:false,estimated:true}},
      {...base,id:'extra',provider:'experiential',label:'Extra API',letter:'E',apiBalance:{availableUsd:46,usageUsd:1,updatedAt:Date.now()},apiKeyLimits:{dailyLimitUsd:null,updatedAt:Date.now()}}
    ] satisfies Account[]
    const sessions=Array.from({length:24},(_,i):SessionSummary=>({id:`fixture-${i}`,title:`Conversation ${i}`,cwd:'/fixture',accountId:'alpha',pinned:false,archived:i>19,lastActivityAt:Date.now()-i,source:'relais',hasTranscript:true,status:'idle',heldElsewhere:false,categoryOverride:'dev'}))
    store.patchPrefs({setupCompleted:true,language:config.language,sidebarWidth:config.sidebar,defaultAccountId:'alpha'});store.flush()
    const view={currentVersion:baseline?'0.5.42':'0.5.43',availableVersion:config.update?'0.5.44':undefined,notes:[],canInstall:true,installing:false}
    try{
      page.on('pageerror',(error:Error)=>errors.push(error.message))
      await page.exposeFunction('footerBoot',()=>({prefs:store.state.prefs,accounts:store.state.accounts,sessions,projects:[],dataDir:'/fixture/private',updates:view}))
      await page.exposeFunction('footerSave',(patch:any)=>{const prefs=store.patchPrefs(patch);store.flush();return prefs})
      await page.exposeFunction('footerStored',()=>new Store(dir).state.prefs)
      await page.exposeFunction('footerUpdate',(version:string)=>{updates.push(version)})
      await page.route('**/*',(route:any)=>{const url=new URL(route.request().url()),root=resolve('out/renderer'),file=resolve(root,url.pathname.slice(1)||'index.html');if(url.origin!=='https://apex-fixture.invalid' || !file.startsWith(root+'/'))return route.abort();return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'})})
      await page.addInitScript(()=>{
        const w=window as any;let event=(_value:any)=>{}
        w.relais=new Proxy({boot:()=>w.footerBoot(),onEvent:(listener:any)=>{event=listener;return()=>{}},setPrefs:async(patch:any)=>{const prefs=await w.footerSave(patch);event({type:'prefs',prefs});return prefs},deliveryRepositories:async()=>({repos:[],partial:false}),checkUpdates:async()=>{},refreshUsage:async()=>{},installUpdate:(version:string)=>w.footerUpdate(version)}, {get:(target:any,key)=>key in target?target[key]:async()=>undefined})
        const off={enabled:false,status:'off',devices:[],dictation:false,pushConfigured:false}
        w.apexRemote={state:async()=>off,onChange:()=>()=>{},endPairing:async()=>off}
      })
      await page.goto('https://apex-fixture.invalid/');await page.locator('.sidebar-footer').waitFor()
      const metrics=()=>page.evaluate(()=>{
        const footer=document.querySelector('.sidebar-footer')!,list=document.querySelector('.session-list')!,version=document.querySelector('.update-control')!,box=footer.getBoundingClientRect()
        return {footerHeight:box.height,listHeight:list.getBoundingClientRect().height,footerOverflow:footer.scrollWidth-footer.clientWidth,versionHeight:version.getBoundingClientRect().height}
      })
      const initial=await metrics()
      if(baseline){results.push({...config,...initial});continue}
      const toggle=page.locator('.accounts-head')
      expect(await toggle.getAttribute('aria-expanded')).toBe('false');expect(initial.footerHeight).toBeLessThanOrEqual(114);expect(initial.footerOverflow).toBeLessThanOrEqual(1)
      expect(await page.locator('.accounts-count').textContent()).toBe('6')
      await toggle.focus();await page.keyboard.press('Enter');await page.locator('#sidebar-account-details').waitFor({state:'visible'})
      await page.waitForFunction(async()=>(await (window as any).footerStored()).sidebarAccountsCollapsed===false)
      const rows=page.locator('.account-line')
      expect(await rows.count()).toBe(6);expect(await rows.nth(0).locator('.account-line-usage').getAttribute('title')).toBe(config.language==='fr'?'7 jours':'7 days')
      expect(await rows.nth(0).textContent()).toContain('49 %');expect(await rows.nth(1).textContent()).toContain('65 %');expect(await rows.nth(2).textContent()).toContain('6 %')
      expect(await rows.nth(1).locator('.usage-window-label').textContent()).toBe('5 h')
      expect(await rows.nth(4).textContent()).toMatch(/27[,.]95/);expect(await rows.nth(5).textContent()).toMatch(/46[,.]00/)
      const expanded=await metrics();expect(expanded.listHeight).toBeGreaterThan(0)
      await page.reload();await page.locator('#sidebar-account-details').waitFor({state:'visible'});expect(await toggle.getAttribute('aria-expanded')).toBe('true')
      if(config.sidebar===280)await page.screenshot({path:join(directory,'expanded-light.png')})
      await page.getByRole('button',{name:config.language==='fr'?'Gérer les comptes':'Manage accounts',exact:true}).click()
      const settings=page.getByRole('dialog',{name:config.language==='fr'?'Réglages':'Settings',exact:true});await settings.waitFor()
      const alpha=settings.locator('.account-card').filter({hasText:'Alpha'})
      expect(await alpha.locator('.usage-label').allTextContents()).toEqual([config.language==='fr'?'7 j':'7 d'])
      await settings.locator('.modal-head .icon-button').click()
      await toggle.focus();await page.keyboard.press('Space');await page.locator('#sidebar-account-details').waitFor({state:'hidden'})
      await page.waitForFunction(async()=>(await (window as any).footerStored()).sidebarAccountsCollapsed===true)
      const compact=await metrics();expect(compact.listHeight-expanded.listHeight).toBeGreaterThan(100)
      const controls=page.locator('.sidebar-footer-actions button');const left=await controls.nth(0).boundingBox(),right=await controls.nth(1).boundingBox();expect(left!.y).toBe(right!.y)
      if(config.sidebar===280)await page.screenshot({path:join(directory,'collapsed-light.png')})
      if(config.update){await page.locator('.upgrade-button').click();expect(updates).toEqual(['0.5.44'])}
      expect(errors).toEqual([]);results.push({...config,...compact,expandedFooterHeight:expanded.footerHeight,conversationSpaceGained:compact.listHeight-expanded.listHeight,persisted:true,weeklyQuotaFallback:true,settingsAvailable:true,keyboardDisclosure:true})
    }finally{await page.close();store.flush();rmSync(dir,{recursive:true,force:true})}
  }
  writeFileSync(join(directory,baseline?'baseline.json':'results.json'),JSON.stringify({passed:true,baseline,nativeAppLaunched:false,realAccountsUsed:false,results},null,2))
  console.log(JSON.stringify({passed:true,baseline,results},null,2))
  }finally{await browser.close()}
},120000)

import {createRequire} from 'node:module'
import {readFileSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {expect,it} from 'vitest'
import {navigationFixture} from './navigationFixture'
import {readConversationView} from '../src/main/conversationView'
import {conversationLink} from '../src/shared/conversationLinks'

it.skipIf(process.env.APEX_TEST_NAVIGATION_RENDERER!=='1')('keeps grouped rows stable through real window reads and navigates message hyperlinks in the production renderer',async()=>{
  const {chromium}=createRequire(import.meta.url)('../promo-video/node_modules/playwright'),browser=await chromium.launch({headless:true})
  const version=JSON.parse(readFileSync(resolve('package.json'),'utf8')).version,directory=resolve(`audit/2026-10-16/navigation-${version}`),results:any[]=[]
  try{for(const width of [900,1320]){
    const t=navigationFixture('claude','origin'),page=await browser.newPage({viewport:{width,height:1000},colorScheme:'dark'}),errors:string[]=[],copied:string[]=[]
    let revision=0
    const summaries=()=>t.engines.summaries().map(summary=>({...summary,revision:++revision}))
    t.store.state.projects=[{id:'archive-project',name:'Archived work',context:'',revision:1,createdAt:1,updatedAt:1}]
    t.store.patchSession('archived',{createdInRelais:true,accountId:'native',title:'Archived result',cwd:t.store.dir,archived:true,projectId:'archive-project'})
    try{
      page.on('pageerror',(error:Error)=>errors.push(error.message))
      await page.exposeFunction('fixtureBoot',()=>({prefs:t.store.state.prefs,accounts:t.store.state.accounts,sessions:summaries(),projects:t.store.state.projects,dataDir:'/fixture/private'}))
      await page.exposeFunction('fixtureOpen',async(id:string)=>{
        await new Promise(resolve=>setTimeout(resolve,150))
        const snapshot=await readConversationView(t.engines,id,{}, {summary:value=>({...value,revision:++revision}),sequence:()=>0})
        snapshot.items.push({id:`${id}-links`,kind:'text',phase:'final',text:id==='archived'?'[Return to first](apex://conversation/first)':`[${id==='first'?'Second conversation':'First conversation'}](apex://conversation/${id==='first'?'second':'first'}) · [Archived work](apex://conversation/archived) · [Missing](apex://conversation/missing)`})
        return snapshot
      })
      await page.exposeFunction('fixtureCatalog',()=>{for(const id of ['first','second'])t.store.patchSession(id,{lastActivityAt:Date.now()+5000});return summaries()})
      await page.exposeFunction('fixtureCopy',(id:string)=>{copied.push(conversationLink(id)!)})
      await page.route('**/*',(route:any)=>{const url=new URL(route.request().url()),root=resolve('out/renderer'),file=resolve(root,url.pathname.slice(1)||'index.html');if(url.origin!=='https://apex-fixture.invalid' || !file.startsWith(root+'/'))return route.abort();return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'})})
      await page.addInitScript(()=>{
        const w=window as any;let event=(_value:any)=>{}
        w.fixtureEvents=(value:any)=>event(value);w.fixtureSends=0;w.fixtureExternal=0
        w.relais=new Proxy({onEvent:(listener:any)=>{event=listener;return()=>{}},boot:()=>w.fixtureBoot(),open:(id:string)=>w.fixtureOpen(id),setActive:async()=>{},copyConversationLink:(id:string)=>w.fixtureCopy(id),resolveConversationLink:async()=>null,
          deliveryRepositories:async()=>({repos:[],partial:false}),localServers:async()=>({servers:[],checkedAt:1}),pullRequestsBatch:async(ids:string[])=>ids.map(id=>[id,{pullRequests:[],unavailable:0}]),cloudTasks:async()=>({tasks:[]}),
          send:async()=>{w.fixtureSends++;throw Error('Generation is forbidden')},start:async()=>{w.fixtureSends++;throw Error('Generation is forbidden')},openExternal:async()=>{w.fixtureExternal++;throw Error('External navigation is forbidden')}
        },{get:(target:any,key)=>key in target?target[key]:async()=>undefined})
      })
      await page.goto('https://apex-fixture.invalid/')
      await page.locator('[data-session-id="first"]').waitFor()
      await page.evaluate(()=>{
        const w=window as any;w.firstRow=document.querySelector('[data-session-id="first"]');w.navigationViolations=0
        w.navigationObserver=new MutationObserver(()=>{for(const id of ['first','second'])if(document.querySelector(`[data-session-id="${id}"]`)?.closest('.organizer-children')?.id!=='organizer-group-organizer')w.navigationViolations++})
        w.navigationObserver.observe(document.querySelector('.session-list'),{childList:true,subtree:true})
      })
      for(let turn=0;turn<12;turn++){
        const id=turn%2?'second':'first'
        await page.evaluate(async()=>{const w=window as any;w.fixtureEvents({type:'catalog',sessions:await w.fixtureCatalog()})})
        await page.locator(`[data-session-id="${id}"] .row-select`).click()
        await page.getByText(`Answer ${id}`,{exact:true}).waitFor()
        await page.locator('.conversation-status').waitFor({state:'detached'})
        expect(await page.locator(`[data-session-id="${id}"] .row-select`).getAttribute('aria-current')).toBe('page')
      }
      await page.getByRole('link',{name:'First conversation',exact:true}).click();await page.getByText('Answer first',{exact:true}).waitFor()
      await page.locator('.conversation-status').waitFor({state:'detached'})
      await page.getByRole('link',{name:'Second conversation',exact:true}).click();await page.getByText('Answer second',{exact:true}).waitFor()
      await page.locator('.conversation-status').waitFor({state:'detached'})
      expect(await page.evaluate(()=>(window as any).navigationViolations)).toBe(0)
      expect(await page.evaluate(()=>(window as any).firstRow===document.querySelector('[data-session-id="first"]'))).toBe(true)
      expect(t.reads.length).toBeGreaterThanOrEqual(12)
      await page.locator('[data-session-id="first"]').hover()
      await page.locator('[data-session-id="first"] .row-more').click()
      await page.getByRole('menuitem',{name:'Copy conversation link',exact:true}).click();expect(copied).toEqual(['apex://conversation/first'])
      if(width===1320)await page.screenshot({path:join(directory,'grouped-conversations.png')})
      await page.evaluate(()=>(window as any).navigationObserver.disconnect())
      await page.getByRole('link',{name:'Archived work',exact:true}).click();await page.getByText('Answer archived',{exact:true}).waitFor()
      expect(await page.locator('[data-session-id="archived"] .row-select').getAttribute('aria-current')).toBe('page')
      await page.getByRole('link',{name:'Return to first',exact:true}).click();await page.getByText('Answer first',{exact:true}).waitFor()
      await page.getByRole('link',{name:'Missing',exact:true}).click();await page.getByText('Conversation not found on this Mac. It may have been removed.',{exact:true}).waitFor()
      expect(await page.locator('[data-session-id="first"] .row-select').getAttribute('aria-current')).toBe('page')
      expect(await page.evaluate(()=>(window as any).fixtureSends)).toBe(0);expect(await page.evaluate(()=>(window as any).fixtureExternal)).toBe(0)
      expect(errors).toEqual([])
      results.push({width,delayedSelections:12,rowPreserved:true,groupPreserved:true,internalLinks:true,archiveAndProjectLink:true,copyLink:true,missingTargetRetainsSelection:true,modelSends:0,externalOpens:0})
    }finally{await page.close();t.dispose()}
  }
  writeFileSync(join(directory,'results.json'),JSON.stringify({passed:true,nativeAppLaunched:false,realConversationsUsed:false,results},null,2))
  console.log(JSON.stringify({passed:true,results},null,2))
  }finally{await browser.close()}
},90000)

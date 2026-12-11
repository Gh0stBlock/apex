import {createRequire} from 'node:module'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {Onboarding} from '../src/main/onboarding'
import {Deliveries} from '../src/main/delivery'
import type {PermissionMode,SessionSummary} from '../src/shared/types'

it.skipIf(process.env.APEX_CHECK_OPTIONAL_DELIVERY!=='1')('keeps Delivery optional across fresh/legacy setup, Settings and native drag-region definitions',async()=>{
  const {chromium}=createRequire(import.meta.url)('../promo-video/node_modules/playwright'),browser=await chromium.launch({headless:true}),results:any[]=[]
  const directory=resolve('audit/2026-10-16/delivery-optional-0.5.44'),head='a'.repeat(40)
  try{for(const config of [{kind:'skip',width:900,language:'en',scheme:'light'},{kind:'opt-in',width:900,language:'fr',scheme:'dark'},{kind:'legacy',width:1320,language:'en',scheme:'dark'}] as const){
    const dir=mkdtempSync(join(tmpdir(),'apex-optional-delivery-'));mkdirSync(join(dir,'.git'))
    let store=new Store(dir),gitReads=0,githubReads=0
    store.state.accounts=[{id:'friend',kind:'cli',configDir:null,label:'Personal',letter:'P',color:'#788C5D',loggedIn:true,email:'friend@example.test'}]
    store.patchPrefs({setupCompleted:config.kind==='legacy',language:config.language,defaultAccountId:'friend'})
    if(config.kind==='legacy')delete store.state.prefs.modules
    store.flush();store=new Store(dir)
    expect(store.state.prefs.modules?.delivery).toBe(config.kind==='legacy')
    const onboarding=new Onboarding({store,accounts:{list:()=>store.state.accounts} as any,recurrences:{} as any,defaultCwd:dir,binaries:async()=>({claude:'/fixture/claude',codex:null})})
    const delivery=new Deliveries({enabled:()=>store.state.prefs.modules?.delivery===true,sources:()=>[{id:'conversation',title:'Sample work',cwd:dir,at:1}],git:async(_cwd,args)=>{
      gitReads++
      if(args[0]==='remote')return 'https://github.com/sample/project.git'
      if(args[0]==='rev-parse')return '.git'
      if(args[0]==='worktree')return `worktree ${dir}\nHEAD ${head}\nbranch refs/heads/feature/sample\n\n`
      if(args[0]==='status')return ''
      if(args[0]==='show')return '1'
      if(args[0]==='rev-list')return args.includes('--left-right')?'0\t0':head
      throw Error('Unexpected fixture Git read')
    },github:async args=>{
      githubReads++;if(args[1]!=='graphql')throw Error('Unexpected fixture GitHub read')
      return {data:{viewer:{login:'fixture'},repository:{nameWithOwner:'sample/project',open:{nodes:[{number:1,title:'Sample GitHub change',url:'https://github.com/sample/project/pull/1',state:'OPEN',headRefName:'feature/sample',headRefOid:head,baseRefName:'main',isDraft:false,updatedAt:'2026-10-30T12:00:00Z',author:{login:'fixture'},assignees:{nodes:[]},labels:{nodes:[]},commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:'SUCCESS'}}}]}}],pageInfo:{hasNextPage:false}},merged:{nodes:[],pageInfo:{hasNextPage:false}},published:{nodes:[{headRefName:'feature/sample',headRefOid:head}],pageInfo:{hasNextPage:false}}}}}
    }})
    const sessions:SessionSummary[]=[{id:'conversation',title:'General conversation',cwd:dir,accountId:'friend',source:'relais',pinned:false,archived:false,lastActivityAt:1,hasTranscript:true,status:'idle',heldElsewhere:false}]
    const page=await browser.newPage({viewport:{width:config.width,height:900},colorScheme:config.scheme}),errors:string[]=[]
    try{
      page.on('pageerror',(error:Error)=>errors.push(error.message))
      await page.exposeFunction('optionalBoot',()=>({prefs:store.state.prefs,accounts:store.state.accounts,sessions,projects:[],dataDir:'/fixture/private'}))
      await page.exposeFunction('optionalPrefs',(patch:any)=>{const prefs=store.patchPrefs(patch);store.flush();return prefs})
      await page.exposeFunction('optionalSetup',()=>onboarding.snapshot())
      await page.exposeFunction('optionalComplete',(cwd:string,mode:PermissionMode,accountId:string)=>{onboarding.complete(cwd,mode,accountId);store.flush();return store.state.prefs})
      await page.exposeFunction('optionalRepos',(force:boolean)=>delivery.repositories(force))
      await page.exposeFunction('optionalSnapshot',(id:string,force:boolean)=>delivery.snapshot(id,force))
      await page.route('**/*',(route:any)=>{const url=new URL(route.request().url()),root=resolve('out/renderer'),file=resolve(root,url.pathname.slice(1)||'index.html');if(url.origin!=='https://apex-fixture.invalid' || !file.startsWith(root+'/'))return route.abort();return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'})})
      await page.addInitScript(()=>{
        const w=window as any;let event=(_value:any)=>{}
        w.relais=new Proxy({boot:()=>w.optionalBoot(),onEvent:(listener:any)=>{event=listener;return()=>{}},setupState:()=>w.optionalSetup(),setActive:async()=>{},setPrefs:async(patch:any)=>{const prefs=await w.optionalPrefs(patch);event({type:'prefs',prefs});return prefs},completeSetup:async(cwd:string,mode:string,accountId:string)=>{const prefs=await w.optionalComplete(cwd,mode,accountId);event({type:'prefs',prefs})},deliveryRepositories:(force:boolean)=>w.optionalRepos(force),deliverySnapshot:(id:string,force:boolean)=>w.optionalSnapshot(id,force)}, {get:(target:any,key)=>key in target?target[key]:async()=>undefined})
        const off={enabled:false,status:'off',devices:[],pushConfigured:false,dictation:false};w.apexRemote={state:async()=>off,onChange:()=>()=>{},endPairing:async()=>off}
      })
      await page.goto('https://apex-fixture.invalid/')
      const en=config.language==='en',feature=()=>page.getByRole('checkbox',{name:en?'Show Delivery (GitHub tracking)':'Afficher Delivery (suivi GitHub)',exact:true})
      if(config.kind!=='legacy'){
        const wizard=page.getByRole('dialog');await wizard.waitFor()
        await page.getByRole('button',{name:en?'Continue':'Continuer',exact:true}).click();await page.getByRole('button',{name:en?'Continue':'Continuer',exact:true}).click()
        expect(await page.locator('.setup-modal .delivery-preference input').isChecked()).toBe(false);expect(gitReads+githubReads).toBe(0)
        if(config.kind==='opt-in'){
          await page.locator('summary').filter({hasText:en?'GitHub tracking with Delivery (optional)':'Suivi GitHub avec Delivery (facultatif)'}).click();await feature().check()
          expect(await page.locator('.delivery-bar').getAttribute('data-open')).toBe('false');expect(gitReads+githubReads).toBe(0)
          await page.screenshot({path:join(directory,'setup-opt-in-dark.png')})
        }
        await page.getByRole('button',{name:en?'Start':'Commencer',exact:true}).click();await wizard.waitFor({state:'detached'})
      }
      const settings=async()=>{await page.locator('.settings-button').click();await page.getByRole('dialog',{name:en?'Settings':'Réglages',exact:true}).waitFor()}
      const closeSettings=()=>page.locator('[role="dialog"] .modal-head .icon-button').click()
      if(config.kind==='skip'){
        expect(await page.locator('.delivery-bar').count()).toBe(0);expect(gitReads+githubReads).toBe(0)
        await settings();expect(await feature().isChecked()).toBe(false);await feature().check();await closeSettings()
      }
      await page.locator('.delivery-toggle').waitFor();expect(gitReads+githubReads).toBe(0)
      await page.locator('.delivery-toggle').click();await page.getByText('Sample GitHub change',{exact:true}).waitFor();expect(gitReads).toBeGreaterThan(0);expect(githubReads).toBeGreaterThan(0)
      const region=await page.evaluate(()=>{
        const heading=document.querySelector('.delivery-heading')!,space=document.querySelector('.delivery-drag-space')!,rect=space.getBoundingClientRect(),style=(node:Element)=>getComputedStyle(node).getPropertyValue('-webkit-app-region')
        return {heading:style(heading),space:style(space),width:rect.width,height:rect.height,inButton:!!space.closest('button'),hit:document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2)===space,controls:Array.from(heading.querySelectorAll('button,label,input')).map(style)}
      })
      expect(region.heading).toBe('drag');expect(region.space).toBe('drag');expect(region.width).toBeGreaterThanOrEqual(64);expect(region.height).toBeGreaterThanOrEqual(28);expect(region.inButton).toBe(false);expect(region.hit).toBe(true);expect(region.controls.every((value:string)=>value==='no-drag')).toBe(true)
      await page.locator('.delivery-drag-space').click();expect(await page.locator('.delivery-bar').getAttribute('data-open')).toBe('true')
      await page.locator('.delivery-mine input').check();expect(await page.locator('.delivery-mine input').isChecked()).toBe(true)
      await page.locator('.delivery-search input').fill('Sample');expect(await page.locator('.delivery-work').count()).toBe(1)
      await page.locator('.delivery-search input').press('Escape');expect(await page.locator('.delivery-panel').count()).toBe(0)
      await page.locator('.delivery-fold-button').click();await page.getByText('Sample GitHub change',{exact:true}).waitFor()
      if(config.kind==='legacy')await page.screenshot({path:join(directory,'delivery-draggable-dark.png')})
      const draft=page.locator('.new-composer textarea');await draft.fill('Keep this draft while changing optional modules')
      await settings();await feature().uncheck();await closeSettings();expect(await page.locator('.delivery-bar').count()).toBe(0)
      const reads=gitReads+githubReads
      await page.evaluate(()=>window.dispatchEvent(new Event('focus')));await page.waitForTimeout(100)
      expect(gitReads+githubReads).toBe(reads);expect(await draft.inputValue()).toBe('Keep this draft while changing optional modules')
      await page.reload();await page.locator('.settings-button').waitFor();expect(await page.locator('.delivery-bar').count()).toBe(0);expect(gitReads+githubReads).toBe(reads)
      expect(new Store(dir).state.prefs.modules?.delivery).toBe(false);expect(errors).toEqual([])
      results.push({...config,newInstallDefaultOff:config.kind!=='legacy',legacyPreserved:config.kind==='legacy',setupChoice:true,settingsChoice:true,disabledReads:0,persisted:true,draftPreserved:true,dragRegion:region,physicalNativeDragTested:false})
    }finally{await page.close();onboarding.dispose();store.flush();rmSync(dir,{recursive:true,force:true})}
  }
  writeFileSync(join(directory,'results.json'),JSON.stringify({passed:true,nativeAppLaunched:false,realGitOrGithubActions:false,results},null,2));console.log(JSON.stringify({passed:true,results},null,2))
  }finally{await browser.close()}
},120000)

import {createRequire} from 'node:module'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {expect,it,vi} from 'vitest'
import {localWorkFixture} from './localWorkFixture'
import {readConversationView} from '../src/main/conversationView'

it.skipIf(process.env.APEX_TEST_LOCAL_STOP_RENDERER!=='1')('separates response Stop from Stop local work in the production UI and switches account without losing the draft',async()=>{
  const {chromium}=createRequire(import.meta.url)('../promo-video/node_modules/playwright'),browser=await chromium.launch({headless:true}),results:any[]=[]
  const version=JSON.parse(readFileSync(resolve('package.json'),'utf8')).version,directory=resolve(`audit/2026-10-16/local-stop-${version}`)
  mkdirSync(directory,{recursive:true})
  try{for(const config of [{action:'background',language:'fr',width:1320},{action:'activity',language:'en',width:900},{action:'escape',language:'en',width:1320}] as const){
    const t=localWorkFixture(),page=await browser.newPage({viewport:{width:config.width,height:1000},colorScheme:'dark'}),errors:string[]=[]
    t.store.patchPrefs({language:config.language});let release:()=>void=()=>{},revision=0,listening=true
    let proc
    if(config.action==='escape'){await t.manager.send('main','Fixture main');proc=t.procs.at(-1)!;proc.say({type:'system',subtype:'task_started',task_id:'background-main',description:'Local dev server'})}
    else proc=await t.background()
    const other=await t.background('other')
    const summaries=()=>t.engines.summaries().map(summary=>({...summary,revision:++revision}))
    const event=(value:any)=>{if(listening)void page.evaluate((value:any)=>(window as any).fixtureEvents(value),value).catch((error:Error)=>{if(listening)errors.push(error.message)})}
    t.onEvent(event);t.onChanged(()=>event({type:'catalog',sessions:summaries()}))
    try{
      page.on('pageerror',(error:Error)=>errors.push(error.message))
      await page.exposeFunction('fixtureBoot',()=>({prefs:t.store.state.prefs,accounts:t.store.state.accounts,sessions:summaries(),projects:[],dataDir:'/fixture/private'}))
      await page.exposeFunction('fixtureOpen',(id:string)=>readConversationView(t.engines,id,{}, {summary:value=>({...value,revision:++revision}),sequence:()=>0}))
      await page.exposeFunction('fixtureInterrupt',(id:string,scope:'foreground'|'local')=>t.engines.interrupt(id,scope))
      await page.exposeFunction('fixtureUpdate',(id:string,patch:any)=>t.engines.update(id,patch))
      await page.route('**/*',(route:any)=>{const url=new URL(route.request().url()),root=resolve('out/renderer'),file=resolve(root,url.pathname.slice(1)||'index.html');if(url.origin!=='https://apex-fixture.invalid' || !file.startsWith(root+'/'))return route.abort();return route.fulfill({body:readFileSync(file),contentType:file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html'})})
      await page.addInitScript(()=>{
        const w=window as any;let event=(_value:any)=>{}
        w.fixtureEvents=(value:any)=>event(value);w.fixtureSends=0
        w.relais=new Proxy({onEvent:(listener:any)=>{event=listener;return()=>{}},boot:()=>w.fixtureBoot(),open:(id:string)=>w.fixtureOpen(id),setActive:async()=>{},interrupt:(id:string,scope:string)=>w.fixtureInterrupt(id,scope),update:(id:string,patch:any)=>w.fixtureUpdate(id,patch),cloudOverview:async()=>[],cloudTasks:async()=>({tasks:[]}),localServers:async()=>({servers:[],checkedAt:1}),pullRequestsBatch:async(ids:string[])=>ids.map(id=>[id,{pullRequests:[],unavailable:0}]),send:async()=>{w.fixtureSends++;throw Error('Generation forbidden')},start:async()=>{w.fixtureSends++;throw Error('Generation forbidden')}},{get:(target:any,key)=>key in target?target[key]:async()=>undefined})
      })
      await page.goto('https://apex-fixture.invalid/');await page.locator('[data-session-id="main"] .row-select').click()
      const en=config.language==='en',composer=page.locator('.conversation .composer'),draft=composer.locator('textarea'),picker=composer.locator('.picker-trigger').first()
      const send=composer.getByRole('button',{name:en?'Send message':'Envoyer le message',exact:true}),responseStop=composer.getByRole('button',{name:en?'Stop response':'Arrêter la réponse',exact:true})
      const localLabel=en?'Stop local work':'Arrêter le travail local'
      await draft.fill('Keep this unsent draft after Stop')
      if(config.action==='escape'){
        // A response Stop must not end the background dev server, as before 0.5.45.
        await responseStop.waitFor();await draft.press('Escape')
        await vi.waitFor(()=>expect(proc.requests.some(call=>call.subtype==='interrupt')).toBe(true))
        expect(proc.requests.some(call=>call.subtype==='stop_task')).toBe(false);expect(proc.alive).toBe(true);expect(proc.stopCalls).toBe(0)
        proc.say({type:'result',subtype:'success',is_error:false,result:'Foreground finished',queued_turn_count:0})
      }
      // Background only: Send stays available, Escape does nothing, the account waits for Stop local work.
      await send.waitFor();expect(await picker.isDisabled()).toBe(true)
      const requests=proc.requests.length;await draft.press('Escape');await page.waitForTimeout(100)
      expect(proc.requests.length).toBe(requests);expect(proc.alive).toBe(true)
      if(config.action==='background')await page.screenshot({path:join(directory,'background-stop-available.png')})
      proc.stopBarrier=new Promise<void>(resolve=>{release=resolve})
      if(config.action==='activity'){
        await page.locator('.activity-navigation').click()
        await page.locator('.activity-list li').filter({has:page.getByRole('button',{name:'Work main',exact:true})}).getByRole('button',{name:localLabel,exact:true}).click()
        await page.getByRole('dialog').getByRole('button',{name:'Close',exact:true}).click()
      } else await page.locator('.background-activity').getByRole('button',{name:localLabel,exact:true}).click()
      await vi.waitFor(()=>expect(proc.stopCalls).toBe(1))
      await composer.getByText(en?'Stopping local work…':'Arrêt du travail local…',{exact:true}).waitFor()
      expect(await picker.isDisabled()).toBe(true);expect(t.store.session('main').accountId).toBe('a')
      expect(await draft.inputValue()).toBe('Keep this unsent draft after Stop')
      if(config.action==='background')await page.screenshot({path:join(directory,'stopping-local-work.png')})
      release()
      await vi.waitFor(async()=>expect(await picker.isDisabled()).toBe(false))
      await picker.click();await page.getByRole('option').filter({hasText:'Backup'}).click()
      await vi.waitFor(()=>expect(t.store.session('main').accountId).toBe('b'))
      expect(await draft.inputValue()).toBe('Keep this unsent draft after Stop');expect(other.alive).toBe(true);expect(proc.alive).toBe(false)
      expect(await page.evaluate(()=>(window as any).fixtureSends)).toBe(0);expect(errors).toEqual([])
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
      if(config.action==='background')await page.screenshot({path:join(directory,'account-switch-after-stop.png')})
      results.push({...config,responseStopKeptBackground:config.action==='escape'?true:undefined,sendAvailableDuringBackground:true,escapeIgnoredForBackgroundOnly:true,waitedForExit:true,accountSwitched:true,draftPreserved:true,otherConversationUnaffected:true,extraSends:0})
    }finally{listening=false;release();await t.dispose();await page.close()}
  }
  writeFileSync(join(directory,'results.json'),JSON.stringify({passed:true,nativeAppLaunched:false,realUserTasksTouched:false,results},null,2));console.log(JSON.stringify({passed:true,results},null,2))
  }finally{await browser.close()}
},90000)

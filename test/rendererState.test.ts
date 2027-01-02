import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import type {Account,RelaisEvent,SessionSummary} from '../src/shared/types'
import {DEFAULT_PREFS} from '../src/main/store'
import {organizerDisclosure,organizerIsExpanded} from '../src/shared/coordination'

let event:(value:RelaisEvent)=>void
const projects=[{id:'garden',name:'Garden',context:'Trial',cwd:'/garden',createdAt:1,updatedAt:1,revision:1}]
const sessions=[{id:'research',title:'Research',projectId:'garden',categoryOverride:'operation',cwd:'/garden',unread:true,status:'idle'},
  {id:'general',title:'General',categoryOverride:'dev',cwd:'/general',status:'idle'}] as SessionSummary[]
beforeEach(()=>{
  vi.resetModules()
  let prefs={...DEFAULT_PREFS}
  const api={onEvent:vi.fn((callback)=>{event=callback}),boot:vi.fn(async()=>({prefs,projects,sessions,accounts:[{id:'cli',loggedIn:true}],dataDir:'/fixture',claudeBin:'claude'})),setActive:vi.fn(async()=>{}),open:vi.fn(async(id:string)=>({id,items:[],hiddenBefore:0,status:'idle',pending:[],limit:null,draft:null})),setPrefs:vi.fn(async()=>prefs),setCoordinator:vi.fn(async()=>{}),setOrganizerExpanded:vi.fn(async(id:string,expanded:boolean)=>{prefs={...prefs,...organizerDisclosure(prefs,id,expanded)};return prefs}),update:vi.fn(async()=>{}),refresh:vi.fn(async()=>{}),resolveConversationLink:vi.fn(async()=>null),send:vi.fn(),start:vi.fn()}
  vi.stubGlobal('window',{relais:api,setTimeout,clearTimeout})
  vi.stubGlobal('location',{search:''})
})
afterEach(()=>vi.unstubAllGlobals())
describe('Canonical reading state and project navigation',()=>{
  it('loads an Apex popup without changing the main selection, project, browser or new-conversation draft',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    const previous=s.getState()
    window.relais.apexChat=vi.fn(async()=>({...sessions[1],id:'apex-mac',accountId:'cli',cwd:'/source/apex'}))
    expect(await s.loadApexChat('mac')).toBe('apex-mac')
    expect(window.relais.apexChat).toHaveBeenCalledExactlyOnceWith('mac',previous.newDraft.accountId ?? undefined)
    expect(s.getState()).toMatchObject({activeId:previous.activeId,workspace:previous.workspace,activeProjectId:previous.activeProjectId,browserOpen:previous.browserOpen,newDraft:previous.newDraft})
    expect(s.getState().convs['apex-mac'].loaded).toBe(true)
    expect(window.relais.setActive).toHaveBeenLastCalledWith('research')
    expect(window.relais.send).not.toHaveBeenCalled();expect(window.relais.start).not.toHaveBeenCalled()
  })
  it('sends to the explicitly displayed popup even when the main selection changes, retaining failures there',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    window.relais.apexChat=vi.fn(async()=>({...sessions[1],id:'apex-mobile'}))
    await s.loadApexChat('mobile');await s.select('general')
    expect(await s.sendMessage('Change mobile',[],[],'apex-mobile')).toBe(true)
    expect(window.relais.send).toHaveBeenCalledExactlyOnceWith('apex-mobile','Change mobile',[],[],false,expect.any(String))
    expect(s.getState().activeId).toBe('general')
    vi.useFakeTimers()
    try {
      vi.mocked(window.relais.send).mockRejectedValueOnce(Error('Send refused'))
      expect(await s.sendMessage('Try again',[],[],'apex-mobile')).toBe(false)
      expect(s.getState().convs['apex-mobile'].actionError).toBe('Send refused')
      expect(s.getState().convs.general.actionError).toBeUndefined()
    } finally {vi.clearAllTimers();vi.useRealTimers()}
  })
  it('opens each screen asked for by voice, one at a time, and changes nothing else',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    vi.stubGlobal('window',Object.assign(window,{dispatchEvent:vi.fn()}))
    window.relais.openArtifacts=vi.fn(async()=>{})
    const at=(place:string,id?:string)=>{event({type:'open-place',place,...(id?{id}:{})} as RelaisEvent);const {accountsOpen,settingsTab,activityOpen,designPaletteOpen,workspace,showArchived,browserOpen,activeProjectId}=s.getState();return {accountsOpen,settingsTab,activityOpen,designPaletteOpen,workspace,showArchived,browserOpen,activeProjectId}}
    for(const tab of ['accounts','general','modules','safety','about'])expect(at(tab)).toMatchObject({accountsOpen:true,settingsTab:tab,activityOpen:false})
    expect(at('activity')).toMatchObject({accountsOpen:false,activityOpen:true})
    expect(at('design')).toMatchObject({activityOpen:false,designPaletteOpen:true})
    expect(at('archived')).toMatchObject({designPaletteOpen:false,workspace:'conversations',showArchived:true})
    expect(at('project','garden')).toMatchObject({workspace:'projects',activeProjectId:'garden'})
    expect(at('projects')).toMatchObject({workspace:'projects',activeProjectId:null})
    expect(at('folder','operation')).toMatchObject({workspace:'conversations',showArchived:false})
    expect(at('browser').browserOpen).toBe(true)
    expect(at('browser').browserOpen).toBe(true)
    at('documents');expect(window.relais.openArtifacts).toHaveBeenCalledTimes(1)
    at('new');expect(s.getState()).toMatchObject({activeId:null,workspace:'conversations'})
    expect(window.relais.send).not.toHaveBeenCalled();expect(window.relais.start).not.toHaveBeenCalled()
  })
  it('shares one pending Stop across controls, retains drafts and allows retry after failure',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    let finish!:()=>void
    window.relais.interrupt=vi.fn(()=>new Promise<void>(resolve=>{finish=resolve}))
    const first=s.interrupt('general'),second=s.interrupt('general')
    expect(first).toBe(second);expect(s.getState().stopping.general).toBe('foreground')
    await Promise.resolve();expect(window.relais.interrupt).toHaveBeenCalledTimes(1)
    expect(window.relais.interrupt).toHaveBeenLastCalledWith('general','foreground')
    // Stop local work supersedes a pending response Stop, and a later response Stop joins it.
    const local=s.interrupt('general','local');expect(local).not.toBe(first);expect(s.interrupt('general')).toBe(local)
    expect(s.getState().stopping.general).toBe('local')
    finish();await first;await vi.waitFor(()=>expect(window.relais.interrupt).toHaveBeenLastCalledWith('general','local'))
    finish();await local;expect(s.getState().stopping.general).toBeUndefined();expect(window.relais.interrupt).toHaveBeenCalledTimes(2)
    vi.useFakeTimers()
    try{
      vi.mocked(window.relais.interrupt).mockRejectedValueOnce(Error('Stop unavailable'))
      await s.interrupt('general','local');expect(s.getState().stopping.general).toBeUndefined();expect(s.getState().toast?.text).toBe('Stop unavailable')
      vi.mocked(window.relais.interrupt).mockResolvedValueOnce();await s.interrupt('general','local');expect(window.relais.interrupt).toHaveBeenCalledTimes(4)
    }finally{vi.clearAllTimers();vi.useRealTimers()}
  })
  it('keeps a disabled Delivery choice ahead of a delayed enable response and restores after failed persistence',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    const delivery=(on:boolean)=>({...DEFAULT_PREFS,modules:{delivery:on,githubBridge:false,testWallet:false,jarvis:false,design:false,loadManager:false,apexChats:false,jarvisAccess:false}})
    let enabled!:(prefs:typeof DEFAULT_PREFS)=>void,disabled!:(prefs:typeof DEFAULT_PREFS)=>void
    window.relais.setModuleEnabled=vi.fn().mockImplementationOnce(()=>new Promise(resolve=>{enabled=resolve})).mockImplementationOnce(()=>new Promise(resolve=>{disabled=resolve}))
    const enabling=s.setModuleEnabled('delivery',true),disabling=s.setModuleEnabled('delivery',false)
    event({type:'prefs',prefs:delivery(true)});expect(s.getState().prefs.modules?.delivery).toBe(false)
    disabled(delivery(false));await disabling;enabled(delivery(true));await enabling
    expect(s.getState().prefs.modules?.delivery).toBe(false);expect(s.getState().prefs).not.toHaveProperty('deliveryEnabled')
    vi.useFakeTimers()
    try{vi.mocked(window.relais.setModuleEnabled).mockRejectedValueOnce(Error('Save unavailable'));expect(await s.setModuleEnabled('delivery',true)).toBe(false);expect(s.getState().prefs.modules?.delivery).toBe(false)}
    finally{vi.clearAllTimers();vi.useRealTimers()}
  })
  it('reconciles setModuleEnabled against delayed prefs events, rolls back on failure and applies live test-wallet events',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    let finish!:(prefs:typeof DEFAULT_PREFS)=>void
    window.relais.setModuleEnabled=vi.fn(()=>new Promise<typeof DEFAULT_PREFS>(resolve=>{finish=resolve}))
    const enabling=s.setModuleEnabled('testWallet',true)
    expect(s.getState().prefs.modules?.testWallet).toBe(true)
    event({type:'prefs',prefs:{...DEFAULT_PREFS,modules:{delivery:false,githubBridge:false,testWallet:false,jarvis:false,design:false,loadManager:false,apexChats:false,jarvisAccess:false}}})
    expect(s.getState().prefs.modules?.testWallet).toBe(true)
    finish({...DEFAULT_PREFS,modules:{delivery:false,githubBridge:false,testWallet:true,jarvis:false,design:false,loadManager:false,apexChats:false,jarvisAccess:false}})
    expect(await enabling).toBe(true)
    event({type:'test-wallet',wallet:{address:'0x1111111111111111111111111111111111111111',portfolioUrl:'https://debank.com/profile/0x1111111111111111111111111111111111111111'}})
    expect(s.getState().testWallet?.address).toBe('0x1111111111111111111111111111111111111111')
    event({type:'test-wallet',wallet:undefined,error:undefined})
    expect(s.getState().testWallet).toBeUndefined()
    vi.useFakeTimers()
    try{
      vi.mocked(window.relais.setModuleEnabled).mockRejectedValueOnce(Error('Encryption unavailable'))
      expect(await s.setModuleEnabled('githubBridge',true)).toBe(false)
      expect(s.getState().prefs.modules?.githubBridge).toBe(false)
      expect(s.getState().toast?.text).toBe('Encryption unavailable')
    }finally{vi.clearAllTimers();vi.useRealTimers()}
  })
  it('keeps the latest account disclosure ahead of delayed preference echoes and restores it on a save failure',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    let opened!:(prefs:typeof DEFAULT_PREFS)=>void,closed!:(prefs:typeof DEFAULT_PREFS)=>void
    vi.mocked(window.relais.setPrefs).mockImplementationOnce(()=>new Promise(resolve=>{opened=resolve})).mockImplementationOnce(()=>new Promise(resolve=>{closed=resolve}))
    const opening=s.setSidebarAccountsCollapsed(false),closing=s.setSidebarAccountsCollapsed(true)
    event({type:'prefs',prefs:{...DEFAULT_PREFS,sidebarAccountsCollapsed:false}})
    expect(s.getState().prefs.sidebarAccountsCollapsed).toBe(true)
    closed({...DEFAULT_PREFS,sidebarAccountsCollapsed:true});await closing
    opened({...DEFAULT_PREFS,sidebarAccountsCollapsed:false});await opening
    expect(s.getState().prefs.sidebarAccountsCollapsed).toBe(true)
    vi.useFakeTimers()
    try{
      vi.mocked(window.relais.setPrefs).mockRejectedValueOnce(Error('Save unavailable'))
      await s.setSidebarAccountsCollapsed(false)
      expect(s.getState().prefs.sidebarAccountsCollapsed).toBe(true);expect(s.getState().toast?.text).toBe('Save unavailable')
      vi.mocked(window.relais.setPrefs).mockRejectedValueOnce(Error('Full quota unavailable'))
      const asked=s.setFullQuota(true)
      expect(s.getState().prefs.fullQuotaUntil).toBe(Date.now()+24*3_600_000)
      expect(window.relais.setPrefs).toHaveBeenLastCalledWith({fullQuotaUntil:Date.now()+24*3_600_000})
      await asked
      expect(s.getState().prefs.fullQuotaUntil).toBeUndefined();expect(s.getState().toast?.text).toBe('Full quota unavailable')
    }finally{vi.clearAllTimers();vi.useRealTimers()}
  })
  it('opens an archived/project link, reveals its group and clears search without sending a message',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    event({type:'catalog',sessions:[...sessions,{...sessions[0],id:'parent',archived:true},{...sessions[0],id:'linked',archived:true,coordinatorId:'parent'}]})
    event({type:'prefs',prefs:{...DEFAULT_PREFS,collapsedCategories:{operation:true},collapsedOrganizers:['parent']}})
    s.setSearch('unrelated query')
    await s.openConversationLink('apex://conversation/linked')
    expect(s.getState()).toMatchObject({activeId:'linked',showArchived:true,search:'',workspace:'conversations',projectHome:false})
    expect(s.getState().prefs.collapsedCategories?.operation).not.toBe(true)
    expect(s.getState().prefs.expandedOrganizers).toContain('parent')
    expect(s.getState().prefs.collapsedOrganizers).not.toContain('parent')
    expect(window.relais.open).toHaveBeenCalledWith('linked',expect.anything())
    expect(window.relais.send).not.toHaveBeenCalled();expect(window.relais.start).not.toHaveBeenCalled()
  })
  it('resolves a not-yet-cataloged link without replacing a newer catalog result',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('general')
    let finish!:(value:SessionSummary|null)=>void
    vi.mocked(window.relais.resolveConversationLink).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const opening=s.openConversationLink('apex://conversation/new')
    event({type:'catalog',sessions:[...sessions,{...sessions[1],id:'new',title:'Current title',revision:50}]})
    finish({...sessions[1],id:'new',title:'Old title',revision:49});await opening
    expect(s.getState().activeId).toBe('new');expect(s.getState().sessions.find(item=>item.id==='new')?.title).toBe('Current title')
  })
  it.each(['later-selection','target-removed'])('does not resurrect or redirect a delayed link after %s',async reason=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('general')
    let finish!:(value:SessionSummary|null)=>void
    vi.mocked(window.relais.resolveConversationLink).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const opening=s.openConversationLink('apex://conversation/late')
    if(reason==='later-selection')await s.select('research')
    else event({type:'session-removed',sessionId:'late'})
    finish({...sessions[1],id:'late'});await opening
    expect(s.getState().activeId).toBe(reason==='later-selection'?'research':'general')
    expect(s.getState().sessions.some(item=>item.id==='late')).toBe(false)
  })
  it('keeps the current conversation when a link is invalid or absent on this Mac',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('general')
    await expect(s.openConversationLink('https://example.com')).rejects.toThrow('invalide')
    await expect(s.openConversationLink('apex://conversation/missing')).rejects.toThrow('introuvable')
    expect(s.getState().activeId).toBe('general');expect(window.relais.open).toHaveBeenCalledTimes(1)
  })
  it('replays only events newer than the complete boot snapshot',async()=>{
    const base=await window.relais.boot()
    vi.mocked(window.relais.boot).mockImplementationOnce(async()=>{
      event({type:'accounts',cursor:9,accounts:[]})
      event({type:'prefs',cursor:11,prefs:{...base.prefs,language:'en'}})
      return {...base,eventCursor:10}
    })
    const s=await import('../src/renderer/src/store');await s.boot()
    expect(s.getState().accounts.map(account=>account.id)).toEqual(['cli']);expect(s.getState().prefs.language).toBe('en')
  })
  it('does not let a delayed catalog or event overwrite a newer canonical view',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research');await s.refreshConversation('research')
    const current={...sessions[0],title:'Current title',status:'running' as const,revision:20}
    vi.mocked(window.relais.open).mockResolvedValueOnce({id:'research',items:[],hiddenBefore:0,status:'running',pending:[],limit:null,draft:null,revision:20,summary:current})
    await s.refreshConversation('research')
    event({type:'catalog',sessions:[{...sessions[0],title:'Old title',revision:19},sessions[1]]})
    event({type:'session',sessionId:'research',revision:18,event:{type:'status',status:'idle'}})
    expect(s.getState().statuses.research).toBe('running');expect(s.getState().sessions.find(item=>item.id==='research')?.title).toBe('Current title')
  })
  it('keeps the objects, list and maps of an unchanged catalog and replaces only the conversation that changed',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    const listed=[{...sessions[0],revision:5},{...sessions[1],revision:7,background:{count:1,tasks:[{id:'build',label:'Build'}]}}] as SessionSummary[]
    event({type:'catalog',sessions:listed})
    const first=s.getState()
    expect(first.sessions).toEqual(listed);expect(first.unread).toEqual({research:true,general:false});expect(first.backgrounds).toEqual({general:{count:1,tasks:[{id:'build',label:'Build'}]}})
    event({type:'catalog',sessions:listed.map(summary=>({...summary}))})
    expect(s.getState()).toBe(first)
    event({type:'catalog',sessions:[{...listed[0]},{...listed[1],title:'Renamed',revision:8}]})
    const next=s.getState()
    expect(next.sessions[0]).toBe(first.sessions[0]);expect(next.sessions[1]).toMatchObject({title:'Renamed',revision:8})
    expect(next.statuses).toBe(first.statuses);expect(next.unread).toBe(first.unread);expect(next.backgrounds).toBe(first.backgrounds)
    // A live status from a session event stays on the kept summary.
    event({type:'session',sessionId:'research',revision:6,event:{type:'status',status:'running'}})
    event({type:'catalog',sessions:[{...listed[0],revision:5},{...listed[1],title:'Renamed',revision:8}]})
    expect(s.getState().sessions[0]).toMatchObject({title:'Research',status:'running'});expect(s.getState().statuses.research).toBe('running')
  })
  it('keeps every booted summary of a list longer than 1,024 conversations when the catalog did not change',async()=>{
    const many=Array.from({length:1500},(_,index)=>({...sessions[1],id:`many-${index}`,revision:index+1}))
    const base=await window.relais.boot()
    vi.mocked(window.relais.boot).mockResolvedValueOnce({...base,sessions:many})
    const s=await import('../src/renderer/src/store');await s.boot()
    const booted=s.getState()
    event({type:'catalog',sessions:many.map(summary=>({...summary}))})
    expect(s.getState()).toBe(booted)
    event({type:'catalog',sessions:many.map(summary=>({...summary}))})
    expect(s.getState()).toBe(booted)
  })
  it('lets the main process correct a summary edited in this window even when its revision did not change',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    const listed=sessions.map((summary,index)=>({...summary,revision:index+1}))
    event({type:'catalog',sessions:listed})
    vi.useFakeTimers()
    try{
      vi.mocked(window.relais.update).mockRejectedValueOnce(Error('Rename refused'))
      await expect(s.updateSessionStrict('research',{title:'Local title'})).rejects.toThrow('Rename refused')
      expect(s.getState().sessions[0].title).toBe('Local title');expect(window.relais.refresh).toHaveBeenCalledOnce()
    }finally{vi.clearAllTimers();vi.useRealTimers()}
    event({type:'catalog',sessions:listed.map(summary=>({...summary}))})
    const corrected=s.getState().sessions
    expect(corrected[0]).toMatchObject({title:'Research',revision:1})
    event({type:'catalog',sessions:listed.map(summary=>({...summary}))})
    expect(s.getState().sessions).toBe(corrected)
  })
  it('selects only API-account models and supported efforts, then returns to the native Claude defaults',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    const account:Account={id:'api',provider:'abliteration',kind:'profile',configDir:'/api',label:'Abliteration',letter:'A',color:'#000',loggedIn:true,defaultModel:'abliterated-model-large-flash',defaultEffort:'high',models:[{value:'abliterated-model-large-flash',label:'Flash',efforts:['low','high','max'],defaultEffort:'high'}]}
    event({type:'accounts',accounts:[{id:'cli',kind:'cli',configDir:null,label:'Claude',letter:'J',color:'#000',loggedIn:true},account]})
    s.setNewDraft({accountId:'api'});expect(s.getState().newDraft).toMatchObject({model:'abliterated-model-large-flash',effort:'high'})
    s.setNewDraft({effort:'xhigh'});expect(s.getState().newDraft.effort).toBe('high')
    await s.updateSession('research',{accountId:'api'});expect(s.getState().sessions.find(x=>x.id==='research')).toMatchObject({provider:'abliteration',model:'abliterated-model-large-flash',effort:'high'})
    s.setNewDraft({accountId:'cli'});expect(s.getState().newDraft.model).toBe(DEFAULT_PREFS.defaultModel)
  })
  it('keeps browser visibility with its conversation instead of carrying it into the next one',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    s.toggleBrowser();expect(s.getState().browserOpen).toBe(true)
    await s.select('general');expect(s.getState().browserOpen).toBe(false)
    await s.select('research');expect(s.getState().browserOpen).toBe(true)
    s.toggleBrowser();await s.select('general');await s.select('research')
    expect(s.getState().browserOpen).toBe(false)
  })
  it('opens Code only on request and isolates it from other conversations and browser reveals', async () => {
    const s = await import('../src/renderer/src/store')
    await s.boot()
    await s.select('research')
    expect(s.getState().codeTarget).toBeUndefined()
    s.toggleBrowser()
    const snippet = {kind: 'snippet' as const, text: 'const answer = 42'}
    s.openCode('general', snippet)
    expect(s.getState().browserOpen).toBe(true)
    s.openCode('research', snippet)
    event({type:'browser', sessionId:'research', state:{tabs:[],activeTabId:null}, reveal:true})
    expect(s.getState()).toMatchObject({browserOpen:false, codeTarget:snippet})
    s.closeCode()
    expect(s.getState().browserOpen).toBe(true)
    s.openCode('research', snippet)
    s.toggleBrowser()
    expect(s.getState().browserOpen).toBe(true)
    expect(s.getState().codeTarget).toBeUndefined()
    s.openCode('research', snippet)
    await s.select('general')
    expect(s.getState().codeTarget).toBeUndefined()
    expect(s.getState().browserOpen).toBe(false)
  })
  it('caches background browser updates without reopening a different or explicitly closed conversation',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research');s.toggleBrowser()
    await s.select('general')
    event({type:'browser',sessionId:'research',state:{tabs:[],activeTabId:null},reveal:true})
    expect(s.getState().browserOpen).toBe(false)
    event({type:'browser',sessionId:'general',state:{tabs:[],activeTabId:null},reveal:true})
    expect(s.getState().browserOpen).toBe(true)
    s.toggleBrowser();event({type:'browser',sessionId:'general',state:{tabs:[],activeTabId:null},reveal:true})
    expect(s.getState().browserOpen).toBe(false)
    await s.select('research');expect(s.getState().browserOpen).toBe(true)
  })
  it('queues native conversation ownership before committing the new renderer selection',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    vi.mocked(window.relais.setActive).mockImplementationOnce(async()=>{expect(s.getState().activeId).toBe('research')})
    await s.select('general');expect(s.getState().activeId).toBe('general')
  })
  it('shows the outgoing text before IPC resolves and correlates its native echo by ID',async()=>{
    const store=await import('../src/renderer/src/store');await store.boot();await store.select('research')
    let finish!:()=>void
    vi.mocked(window.relais.send).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const sent=store.sendMessage('same text',[],[],'research')
    const [preview]=store.getState().sendingItems.research
    expect(preview).toMatchObject({kind:'user',text:'same text',delivery:'queued'})
    expect(window.relais.send).toHaveBeenCalledWith('research','same text',[],[],false,preview.id)
    event({type:'session',sessionId:'research',event:{type:'items',patches:[{...preview,delivery:'sent'}]}})
    finish();expect(await sent).toBe(true)
    expect(store.getState().sendingItems.research).toBeUndefined()
    expect(store.getState().convs.research.items.filter(item=>item.id===preview.id)).toHaveLength(1)
  })
  it('does not carry the draft browser into a newly created conversation and restores it on creation failure',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    s.setNewDraft({cwd:'/fixture',accountId:'cli'});s.toggleBrowser()
    window.relais.start=vi.fn(async()=>{expect(s.getState().browserOpen).toBe(false);throw Error('Fixture start refused')})
    expect(await s.sendMessage('Fixture prompt',[])).toBe(false)
    expect(s.getState()).toMatchObject({activeId:null,browserOpen:true})
    expect(window.relais.setActive).toHaveBeenLastCalledWith(null)
  })
  it('sends a Codex-to-Claude account selection and reflects the chosen engine immediately',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    const accounts:Account[]=[{id:'cli',kind:'cli',configDir:null,label:'Claude',letter:'J',color:'#000',loggedIn:true},{id:'codex',provider:'codex',kind:'profile',configDir:'/codex',label:'ChatGPT',letter:'C',color:'#111',loggedIn:true}]
    event({type:'accounts',accounts})
    event({type:'catalog',sessions:sessions.map(summary=>summary.id==='research'?{...summary,provider:'codex',accountId:'codex',model:'gpt-test'}:summary)})
    await s.updateSession('research',{accountId:'cli'})
    expect(window.relais.update).toHaveBeenCalledWith('research',{accountId:'cli'})
    expect(s.getState().sessions.find(summary=>summary.id==='research')).toMatchObject({accountId:'cli',provider:'claude',model:DEFAULT_PREFS.defaultModel})
  })
  it('keeps a rejected switch error in the conversation and clears it after a successful retry',async()=>{
    vi.useFakeTimers()
    try {
      const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
      vi.mocked(window.relais.update).mockRejectedValueOnce(Error('Arrête la réponse en cours avant de changer de moteur.'))
      await s.updateSession('research',{accountId:'cli'})
      expect(s.getState().convs.research.actionError).toContain('avant de changer de moteur')
      expect(window.relais.refresh).toHaveBeenCalledTimes(1)
      await s.updateSession('research',{accountId:'cli'})
      expect(s.getState().convs.research.actionError).toBeUndefined()
    } finally {vi.clearAllTimers();vi.useRealTimers()}
  })
  it('opens a manual group only after the main process confirms the placement',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    let finish!:()=>void
    vi.mocked(window.relais.setCoordinator).mockImplementationOnce(()=>new Promise<void>(resolve=>{finish=resolve}))
    const grouping=s.placeConversation('general','research')
    expect(s.getState().prefs.expandedOrganizers ?? []).not.toContain('research')
    expect(window.relais.setPrefs).not.toHaveBeenCalled()
    finish();await grouping
    expect(window.relais.setCoordinator).toHaveBeenCalledWith('general','research')
    expect(s.getState().prefs.expandedOrganizers).toContain('research')
    expect(window.relais.setOrganizerExpanded).toHaveBeenCalledWith('research',true)
  })
  it('keeps a group folded when the main process rejects a now-invalid drop',async()=>{
    vi.useFakeTimers()
    try {
      const s=await import('../src/renderer/src/store');await s.boot()
      vi.mocked(window.relais.setCoordinator).mockRejectedValueOnce(Error('Cycle refusé'))
      await s.placeConversation('general','research')
      expect(s.getState().prefs.expandedOrganizers ?? []).not.toContain('research')
      expect(window.relais.setPrefs).not.toHaveBeenCalled()
      expect(s.getState().toast?.text).toBe('Cycle refusé')
    } finally {vi.clearAllTimers();vi.useRealTimers()}
  })
  it('keeps manual collapse ahead of stale preference echoes, search and selected children',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    await s.setOrganizerExpanded('research',true)
    let finish!:(prefs:typeof DEFAULT_PREFS)=>void
    vi.mocked(window.relais.setOrganizerExpanded).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const closing=s.setOrganizerExpanded('research',false)
    event({type:'prefs',prefs:{...DEFAULT_PREFS,expandedOrganizers:['research']}})
    expect(organizerIsExpanded('research',s.getState().prefs,{searching:true,activeInside:true})).toBe(false)
    finish({...DEFAULT_PREFS,...organizerDisclosure(DEFAULT_PREFS,'research',false)})
    await closing
    expect(organizerIsExpanded('research',s.getState().prefs,{activeInside:true})).toBe(false)
    await s.setOrganizerExpanded('research',true)
    expect(organizerIsExpanded('research',s.getState().prefs)).toBe(true)
  })
  it('ignores a late open response after a newer close without erasing another group',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    let opened!:(prefs:typeof DEFAULT_PREFS)=>void,closed!:(prefs:typeof DEFAULT_PREFS)=>void
    vi.mocked(window.relais.setOrganizerExpanded)
      .mockImplementationOnce(()=>new Promise(resolve=>{opened=resolve}))
      .mockImplementationOnce(()=>new Promise(resolve=>{closed=resolve}))
    const opening=s.setOrganizerExpanded('research',true),closing=s.setOrganizerExpanded('research',false)
    closed({...DEFAULT_PREFS,expandedOrganizers:['general'],collapsedOrganizers:['research']});await closing
    opened({...DEFAULT_PREFS,expandedOrganizers:['research']});await opening
    expect(organizerIsExpanded('research',s.getState().prefs,{searching:true,activeInside:true})).toBe(false)
    expect(s.getState().prefs.expandedOrganizers).toContain('general')
  })
  it('loads persisted unread state, synchronizes manual reads and ignores another window local completion',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    expect(s.getState().unread.research).toBe(true)
    event({type:'unread',sessionId:'research',unread:false})
    expect(s.getState().unread.research).toBe(false)
    event({type:'session',sessionId:'research',event:{type:'turn-done',isError:false}})
    expect(s.getState().unread.research).toBe(false)
    event({type:'unread',sessionId:'research',unread:true})
    expect(s.getState().unread.research).toBe(true)
    event({type:'catalog',sessions:sessions.map(summary=>({...summary,unread:false}))})
    expect(s.getState().unread.research).toBe(false)
  })
  it('inherits the active project and category for Cmd+N, while an explicit category wins',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    s.newSession()
    expect(s.getState().newDraft).toMatchObject({projectId:'garden',categoryOverride:'operation',cwd:'/garden',fastMode:false})
    s.newSession('dev')
    expect(s.getState().newDraft.projectId).toBeUndefined()
    expect(s.getState().newDraft.categoryOverride).toBe('dev');expect(s.getState().workspace).toBe('conversations')
  })
  it('remembers a conversation only once it stays open, and restores the history on this Mac',async()=>{
    const stored=new Map<string,string>([['apex.sidebar.recent','not json']])
    vi.stubGlobal('localStorage',{getItem:(key:string)=>stored.get(key) ?? null,setItem:(key:string,value:string)=>void stored.set(key,value)})
    vi.useFakeTimers()
    try {
      const s=await import('../src/renderer/src/store');await s.boot()
      expect(s.getState().recentConversations).toEqual([])
      await s.select('research');await vi.advanceTimersByTimeAsync(1000)
      await s.select('general');await vi.advanceTimersByTimeAsync(1000)
      expect(s.getState().recentConversations).toEqual([])
      await vi.advanceTimersByTimeAsync(600)
      expect(s.getState().recentConversations).toEqual(['general'])
      await s.select('research');await vi.advanceTimersByTimeAsync(1600)
      expect(s.getState().recentConversations).toEqual(['research','general'])
      expect(JSON.parse(stored.get('apex.sidebar.recent')!)).toEqual(['research','general'])
      vi.resetModules();const restored=await import('../src/renderer/src/store')
      expect(restored.getState().recentConversations).toEqual(['research','general'])
    } finally {vi.useRealTimers()}
  })
  it('opens project home, starts a scoped draft and clears removed project selections',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    s.openProjects('garden');expect(s.getState().projectHome).toBe(true)
    s.newProjectConversation('garden')
    expect(s.getState()).toMatchObject({workspace:'projects',projectHome:false,newDraft:{projectId:'garden',cwd:'/garden'}})
    event({type:'projects',projects:[]})
    expect(s.getState().activeProjectId).toBeNull();expect(s.getState().newDraft.projectId).toBeUndefined()
  })
  it('keeps the sidebar where the click came from when a project conversation opens',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot()
    await s.select('research')
    expect(s.getState()).toMatchObject({activeId:'research',workspace:'conversations',projectHome:false})
    s.openProjects('garden');await s.select('research')
    expect(s.getState()).toMatchObject({activeId:'research',workspace:'projects',activeProjectId:'garden',projectHome:false})
    const outside=s.getState().sessions.find(summary=>!summary.projectId)!
    await s.select(outside.id)
    expect(s.getState()).toMatchObject({activeId:outside.id,workspace:'conversations'})
  })
  it('updates the active workspace when a conversation is removed from a project in another window',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();s.openProjects();await s.select('research')
    expect(s.getState()).toMatchObject({workspace:'projects',activeProjectId:'garden'})
    event({type:'catalog',sessions:sessions.map(summary=>({...summary,projectId:undefined}))})
    expect(s.getState().workspace).toBe('conversations')
    s.newSession();expect(s.getState().newDraft.projectId).toBeUndefined()
  })
  it('retains a queued image arriving while an older native snapshot is in flight',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research');await s.select('general')
    event({type:'session',sessionId:'research',event:{type:'items',patches:[{kind:'text',id:'progress',text:'Still working'}]}})
    let finish!:(value:any)=>void
    const pending=new Promise<any>(resolve=>{finish=resolve})
    vi.mocked(window.relais.open).mockImplementationOnce(()=>pending)
    await s.select('research')
    const opening=s.refreshConversation('research')
    event({type:'session',sessionId:'research',event:{type:'items',patches:[{kind:'user',id:'photo',text:'',delivery:'queued',images:1,attachments:[{url:`apex-image://local/${'a'.repeat(64)}`,width:1,height:1}]}]}})
    event({type:'session',sessionId:'research',event:{type:'background',state:{count:2,tasks:[{id:'task',label:'Research'}],lastSignalAt:1}}})
    finish({id:'research',items:[],hiddenBefore:0,status:'idle',pending:[],limit:null,draft:null});await opening
    expect(s.getState().convs.research.items).toMatchObject([{id:'progress',text:'Still working'},{id:'photo',images:1,delivery:'queued'}])
    expect(s.getState().backgrounds.research.count).toBe(2)
  })
  it('coalesces native acceptance refreshes and replaces queued ordering with canonical history without sending again',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    event({type:'session',sessionId:'research',event:{type:'items',patches:[{kind:'user',id:'photo',text:'Photo',delivery:'queued',images:1}]}})
    vi.mocked(window.relais.open).mockResolvedValueOnce({id:'research',items:[{id:'old-work',kind:'text',phase:'final',text:'Previous turn finished'},{id:'photo',kind:'user',text:'Photo',images:1}],committedUserIds:['photo'],hiddenBefore:0,status:'idle',pending:[],limit:null,draft:null})
    for(let i=0;i<2;i++)event({type:'session',sessionId:'research',event:{type:'items',patches:[{kind:'user',id:'photo',text:'Photo',delivery:'sent',images:1}]}})
    await new Promise(resolve=>setTimeout(resolve,150))
    expect(window.relais.open).toHaveBeenCalledTimes(2)
    expect(s.getState().convs.research.items.map(item=>item.id)).toEqual(['old-work','photo'])
    expect(s.getState().convs.research.items.find(item=>item.id==='photo')).not.toMatchObject({delivery:'queued'})
  })
  it('clears stale background metadata on a canonical read and ignores a removed conversation in flight',async()=>{
    const s=await import('../src/renderer/src/store');await s.boot();await s.select('research')
    event({type:'session',sessionId:'research',event:{type:'background',state:{count:2,tasks:[],lastSignalAt:1}}})
    await s.refreshConversation('research');expect(s.getState().backgrounds.research).toBeUndefined()
    let finish!:(value:any)=>void
    vi.mocked(window.relais.open).mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const loading=s.refreshConversation('research')
    event({type:'session-removed',sessionId:'research'})
    finish({id:'research',items:[],hiddenBefore:0,status:'idle',pending:[],limit:null,draft:null})
    await loading;expect(s.getState().convs.research).toBeUndefined()
  })
})

it('applies the Google default to a new composer without leaking a mode across providers', async () => {
  const s=await import('../src/renderer/src/store')
  await s.boot()
  const google={id:'antigravity-personal',provider:'antigravity',loggedIn:true,models:[{value:'gemini',label:'Gemini'}]} as Account
  event({type:'accounts',accounts:[...s.getState().accounts,google]})
  event({type:'prefs',prefs:{...s.getState().prefs,defaultMode:'plan'}})
  s.setNewDraft({accountId:google.id})
  expect(s.getState().newDraft.permissionMode).toBe('plan')
  event({type:'prefs',prefs:{...s.getState().prefs,antigravityDefaultMode:'bypassPermissions'}})
  expect(s.getState().newDraft.permissionMode).toBe('bypassPermissions')
  s.setNewDraft({accountId:'cli'})
  expect(s.getState().newDraft.permissionMode).toBe('plan')
  s.setNewDraft({accountId:google.id})
  expect(s.getState().newDraft.permissionMode).toBe('bypassPermissions')
})

it('stores live load-manager events and starts unread before any snapshot arrives', async () => {
  const s=await import('../src/renderer/src/store')
  await s.boot()
  expect(s.getState().loadManager).toBeNull()
  const {emptyLoadView}=await import('../src/shared/loadManager')
  const view=emptyLoadView(10,undefined,'on')
  event({type:'load-manager',view})
  expect(s.getState().loadManager).toEqual(view)
})

it('restores Auto routing when returning from Codex or starting a new conversation, while keeping an explicit manual pick on the current draft', async () => {
  const s=await import('../src/renderer/src/store')
  await s.boot()
  const future=Math.ceil(Date.now()/1000)+3600
  const claudeBusy:Account={id:'cli',kind:'cli',configDir:null,label:'Busy',letter:'B',color:'#000',loggedIn:true,usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:0.95,resetsAt:future},sevenDay:{utilization:0.2,resetsAt:future+86400}}}
  const claudeFree:Account={id:'free',kind:'profile',configDir:'/free',label:'Free',letter:'F',color:'#111',loggedIn:true,usage:{status:'allowed',updatedAt:Date.now(),fiveHour:{utilization:0.1,resetsAt:future+600},sevenDay:{utilization:0.1,resetsAt:future+86400}}}
  const codex:Account={id:'codex-cli',provider:'codex',kind:'cli',configDir:'/cx',label:'ChatGPT',letter:'O',color:'#222',loggedIn:true,models:[{value:'gpt-test',label:'GPT'}]}
  event({type:'accounts',accounts:[claudeBusy,claudeFree,codex]})

  // Switching to Codex forces manual routing; returning to Claude without an explicit manual pick restores auto routing.
  s.setNewDraft({accountId:'codex-cli'})
  expect(s.getState().newDraft).toMatchObject({accountId:'codex-cli',accountRouting:'manual'})
  s.setNewDraft({accountId:'cli'})
  expect(s.getState().newDraft).toMatchObject({accountId:'free',accountRouting:'auto'})

  // Explicitly picking a specific Claude account pins manual for this draft only.
  s.setNewDraft({accountId:'cli',accountRouting:'manual',cwd:'/fixture'})
  expect(s.getState().newDraft).toMatchObject({accountId:'cli',accountRouting:'manual'})

  // Starting a new conversation resets draft routing back to auto and routes to the free account.
  s.newSession()
  expect(s.getState().newDraft).toMatchObject({accountId:'free',accountRouting:'auto'})

  // Sending a one-off manually pinned draft also resets the next draft back to auto.
  s.setNewDraft({accountId:'cli',accountRouting:'manual',cwd:'/fixture'})
  window.relais.start=vi.fn(async()=>'started-id')
  expect(await s.sendMessage('One-off pinned prompt',[])).toBe(true)
  expect(window.relais.start).toHaveBeenCalledWith(expect.objectContaining({accountId:'cli',accountRouting:'manual'}),'One-off pinned prompt',[],[],expect.any(String))
  expect(s.getState().newDraft).toMatchObject({accountId:'free',accountRouting:'auto'})
})

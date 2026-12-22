import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto'
import {mkdtempSync,readFileSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it,vi} from 'vitest'
import {ApiKeyVault,type ApiKeyStorage} from '../src/main/apiKeyVault'
import {AbliterationAccounts} from '../src/main/abliterationAccounts'
import {Store} from '../src/main/store'
import {Accounts} from '../src/main/accounts'
import {abliterationModels,abliterationBalance,ABLITERATION_ORIGIN} from '../src/shared/abliteration'
import {accountModel,modelEffort} from '../src/shared/accountModels'
import {estimateApiCost} from '../src/shared/apiCost'
import {Engines} from '../src/main/engines'
import {ConversationJournal} from '../src/main/journal'
import {ClaudeProcess,buildArgs} from '../src/main/claudeProcess'
import {Catalog} from '../src/main/catalog'

const KEY='ak_fixture-project-key-000000000000'
const OTHER='ak_fixture-other-key-000000000000'
const row=(id='abliterated-model-large-flash',extra:Record<string,unknown>={})=>({id,name:id,display_name:'Large Flash',access:{available:true,locked:false},is_ready:true,context_length:1048576,input_modalities:['text','image'],...extra})
const body=()=>({data:[row(),row('abliterated-model-large-v2',{input_modalities:['text']})]})
function encryption():ApiKeyStorage {
  const secret=randomBytes(32)
  return {isEncryptionAvailable:()=>true,encryptString:value=>{const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secret,iv);const bytes=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),bytes])},decryptString:value=>{const cipher=createDecipheriv('aes-256-gcm',secret,value.subarray(0,12));cipher.setAuthTag(value.subarray(12,28));return cipher.update(value.subarray(28),undefined,'utf8')+cipher.final('utf8')}}
}
const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0))store.flush();vi.restoreAllMocks();vi.unstubAllEnvs()})
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'apex-api-account-')),store=new Store(dir),vault=new ApiKeyVault(dir,encryption());stores.push(store)
  const fetcher=vi.fn<typeof fetch>().mockImplementation(async(url)=>new Response(JSON.stringify(String(url).endsWith('/credits')?{data:{total_credits:7.5,total_usage:2.5}}:body()),{status:200}))
  const changed=vi.fn(),profiles=vi.fn(),service=new AbliterationAccounts({store,vault,changed,ensureProfile:profiles,fetch:fetcher})
  const create=()=>service.create({label:'Work API',letter:'W',color:'#5FA8A0',apiKey:KEY})
  return {dir,store,vault,fetcher,service,create,changed,profiles}
}

describe('Abliteration project accounts',()=>{
  it('connects without inference, encrypts the key and keeps public state credential-free',async()=>{
    const t=fixture(),a=await t.create();t.store.flush()
    expect(a).toMatchObject({provider:'abliteration',loggedIn:true,defaultModel:'abliterated-model-large-flash',apiBalance:{availableUsd:5,totalCreditsUsd:7.5,usageUsd:2.5}})
    expect(t.fetcher.mock.calls.map(([url])=>url)).toEqual([`${ABLITERATION_ORIGIN}/v1/models`,`${ABLITERATION_ORIGIN}/v1/credits`])
    expect(t.fetcher.mock.calls[0][1]).toMatchObject({headers:{Authorization:`Bearer ${KEY}`},redirect:'error'})
    expect(t.vault.get(a.id)).toBe(KEY)
    expect(readFileSync(t.vault.file,'utf8')).not.toContain(KEY)
    expect(readFileSync(t.store.file,'utf8')).not.toContain(KEY)
    // Nor in the change journal written beside the state file between snapshots.
    t.store.patchSession('probe',{title:'After key'});t.store.flush()
    expect(readFileSync(t.store.journalFile,'utf8')).not.toContain(KEY)
    expect(JSON.stringify(a)).not.toContain(KEY)
    expect(statSync(t.vault.file).mode&0o777).toBe(0o600)
  })
  it('isolates simultaneous account credentials and native model mappings',async()=>{
    const t=fixture(),a=await t.create(),b=await t.service.create({label:'Second',letter:'S',color:'#000',apiKey:OTHER})
    const base={ANTHROPIC_API_KEY:'old',ANTHROPIC_DEFAULT_OPUS_MODEL:'opus',CLAUDE_CODE_OAUTH_TOKEN:'old',CLAUDE_CODE_USE_VERTEX:'1',PATH:'/fixture',CLAUDE_CONFIG_DIR:a.configDir!}
    const env=t.service.environment(a,a.defaultModel!,base)
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(KEY);expect(env.ANTHROPIC_API_KEY).toBeUndefined();expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined()
    expect(env.ANTHROPIC_BASE_URL).toBe(ABLITERATION_ORIGIN);expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('abliterated-model-large-flash[1m]')
    expect(t.service.environment(b,b.defaultModel!,{}).ANTHROPIC_AUTH_TOKEN).toBe(OTHER)
    expect(base.ANTHROPIC_API_KEY).toBe('old')
    expect(()=>t.service.environment(a,'claude-opus-5-5',{})).toThrow('modèle')
  })
  it('compacts before the API context fills, with a model-specific window and unchanged output budget',async()=>{
    const t=fixture(),a=await t.create()
    const base={CLAUDE_CODE_AUTO_COMPACT_WINDOW:'200000',CLAUDE_CODE_MAX_OUTPUT_TOKENS:'32000'}
    const large=t.service.environment(a,a.defaultModel!,base)
    expect(large.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('786432')
    expect(large.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('1048576')
    expect(large.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe('32000')
    a.models!.push(...abliterationModels({data:[row('abliterated-model',{context_length:262144})]}))
    expect(t.service.environment(a,'abliterated-model',base).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('196608')
    expect(base.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('200000')
  })
  it('subtracts finalized provider consumption from credited total, independently of the weekly Apex estimate',async()=>{
    const t=fixture(),normal=t.fetcher.getMockImplementation()!
    t.fetcher.mockImplementation((url,options)=>String(url).endsWith('/credits')?Promise.resolve(new Response(JSON.stringify({data:{total_credits:101,total_usage:55.65}}))):normal(url,options))
    const a=await t.create();expect(a.apiBalance?.availableUsd).toBeCloseTo(45.35,8);expect(a.apiBalance).toMatchObject({totalCreditsUsd:101,usageUsd:55.65})
    expect(abliterationBalance({data:{total_credits:5,total_usage:5}})?.availableUsd).toBe(0)
    expect(abliterationBalance({data:{total_credits:5,total_usage:6}})?.availableUsd).toBe(-1)
    for(const value of [NaN,Infinity,-1,'101'])expect(abliterationBalance({data:{total_credits:value,total_usage:5}})).toBeUndefined()
  })
  it('corrects legacy saved gross balances once, preserves their age, and leaves Experiential net balances intact',async()=>{
    const t=fixture(),a=await t.create()
    t.store.patchAccount(a.id,{apiBalance:{availableUsd:101,usageUsd:55.65,updatedAt:1234}})
    t.store.state.accounts.push({...a,id:'ex-fixture',provider:'experiential',apiBalance:{availableUsd:85,usageUsd:15,updatedAt:1234}});t.store.flush()
    const migrated=new Store(t.dir);stores.push(migrated)
    expect(migrated.account(a.id)?.apiBalance).toMatchObject({totalCreditsUsd:101,usageUsd:55.65,updatedAt:1234})
    expect(migrated.account(a.id)?.apiBalance?.availableUsd).toBeCloseTo(45.35,8)
    expect(migrated.account('ex-fixture')?.apiBalance?.availableUsd).toBe(85)
    migrated.flush();const again=new Store(t.dir);stores.push(again)
    expect(again.account(a.id)?.apiBalance?.availableUsd).toBeCloseTo(45.35,8)
  })
  it('rejects unknown/locked models and uses actual context for the smaller vision model',()=>{
    const models=abliterationModels({data:[row('claude-opus-5-5'),row('abliterated-locked',{access:{available:false,locked:true}}),row('abliterated-cold',{is_ready:false}),row(),row(),row('abliterated-model',{context_length:262144})]})
    expect(models.map(m=>m.value)).toEqual(['abliterated-model-large-flash','abliterated-model'])
    expect(modelEffort({id:'a',models} as any,models[0].value,'xhigh')).toBe('high')
    expect(accountModel({provider:'abliteration',models} as any)).toBe(models[0].value)
  })
  it('does not add an account or save a key when validation fails, and never exposes error payloads',async()=>{
    const t=fixture();t.fetcher.mockResolvedValue(new Response(`INVALID ${KEY}`,{status:401}))
    await expect(t.create()).rejects.toThrow('invalide ou révoquée')
    expect(t.store.state.accounts).toEqual([])
    expect(()=>t.vault.get('ab-11111111-1111-4111-8111-111111111111')).toThrow('Ajoute')
    t.fetcher.mockRejectedValue(Error(`TLS ${KEY}`));await expect(t.create()).rejects.toThrow('injoignable')
  })
  it('keeps the previous key when replacement fails and refreshes accessible models after success',async()=>{
    const t=fixture(),a=await t.create();t.fetcher.mockResolvedValueOnce(new Response('private',{status:401}))
    await expect(t.service.setKey(a.id,OTHER)).rejects.toThrow('invalide')
    expect(t.vault.get(a.id)).toBe(KEY)
    await t.service.setKey(a.id,OTHER);expect(t.vault.get(a.id)).toBe(OTHER)
  })
  it('blocks new runtime creation during a key change and cannot resurrect a removed account',async()=>{
    const t=fixture(),a=await t.create();let finish!:(value:Response)=>void
    t.fetcher.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
    const pending=t.service.setKey(a.id,OTHER)
    expect(()=>t.service.environment(a,a.defaultModel!,{})).toThrow('vérification')
    t.service.remove(a.id);finish(new Response(JSON.stringify(body())))
    await expect(pending).rejects.toThrow('changé')
    expect(t.store.state.accounts).toEqual([]);expect(()=>t.vault.get(a.id)).toThrow('Ajoute')
  })
  it('marks a revoked account disconnected without misreporting a temporary outage as logout',async()=>{
    const t=fixture(),a=await t.create();t.fetcher.mockResolvedValueOnce(new Response('error',{status:503}));await t.service.check(a.id)
    expect(t.store.account(a.id)?.loggedIn).toBe(true)
    t.fetcher.mockResolvedValueOnce(new Response('error',{status:401}));await t.service.check(a.id)
    expect(t.store.account(a.id)?.loggedIn).toBe(false)
    expect(t.store.account(a.id)?.apiBalance).toBeUndefined()
  })
  it('stops offering old models when a refreshed project has no ready entitlement',async()=>{
    const t=fixture(),a=await t.create();t.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({data:[row('abliterated-locked',{access:{available:false,locked:true}})]})))
    await t.service.check(a.id)
    expect(t.store.account(a.id)?.models).toEqual([]);expect(t.store.account(a.id)?.error).toContain('Aucun modèle')
  })
  it('does not let native Claude initialization overwrite API identity, models or quota gauges',async()=>{
    const t=fixture(),a=await t.create(),accounts=new Accounts(t.store,t.changed);accounts.abliteration=t.service
    accounts.applyInit(a.id,{models:[{value:'opus'}],account:{email:'wrong@example.com',subscriptionType:'max'}})
    accounts.updateUsage(a.id,{status:'allowed',unifiedWindows:{five_hour:{utilization:.1}}})
    expect(t.store.account(a.id)).toEqual(a)
    await accounts.logout(a.id);expect(t.store.account(a.id)?.loggedIn).toBe(false);expect(()=>t.vault.get(a.id)).toThrow('Ajoute')
  })
  it('does not invent a balance if the optional credit service is unavailable',async()=>{
    const t=fixture();t.fetcher.mockImplementation(async url=>String(url).endsWith('/credits')?new Response('',{status:503}):new Response(JSON.stringify(body())))
    const a=await t.create();expect(a.loggedIn).toBe(true);expect(a.apiBalance).toBeUndefined()
  })
  it('hands a conversation from Claude to API inference and back with stable identity and preserved history',async()=>{
    const t=fixture(),api=await t.create()
    const native={id:'native',kind:'cli',configDir:null,label:'Claude',letter:'J',color:'#000',loggedIn:true} as const
    t.store.state.accounts.push(native);t.store.patchSession('stable',{provider:'claude',createdInRelais:true,accountId:native.id,cwd:t.dir,model:'claude-opus-5-5'})
    const history=[{kind:'user',id:'user',text:'Remember the protocol invariants.'}] as any
    const journal=new ConversationJournal(join(t.dir,'timeline'))
    const engine={snapshot:async()=>({id:'stable',items:history,hiddenBefore:0,pending:[],status:'idle',limit:null,draft:null}),releaseSession:vi.fn(async()=>{})}
    const catalog={summary:(id:string)=>({id,...t.store.session(id),title:'Protocol',status:'idle',archived:false,pinned:false})}
    const router=new Engines({store:t.store,accounts:{get:(id:string)=>t.store.account(id)} as any,claude:engine as any,codex:{} as any,catalog:catalog as any,journal,changed:()=>{},emit:e=>{if(e.type==='session' && e.event.type==='items')journal.append(e.sessionId,e.event.patches)}})
    await router.update('stable',{accountId:api.id})
    expect(t.store.session('stable')).toMatchObject({provider:'abliteration',accountId:api.id,model:'abliterated-model-large-flash',effort:'high'})
    const apiSegment=t.store.session('stable').claudeSessionId
    expect(apiSegment).toMatch(/^[a-f0-9-]{36}$/);expect(t.store.session('stable').handoffContext).toContain('protocol invariants')
    await router.update('stable',{accountId:native.id})
    expect(t.store.session('stable')).toMatchObject({provider:'claude',model:'opus'})
    // A label carried over from the first prompt is not a name: the agent may still name the conversation once.
    expect(t.store.isNamed('stable')).toBe(false)
    expect(t.store.session('stable').nativeSegments).toContainEqual({provider:'abliteration',accountId:api.id,nativeId:apiSegment})
    expect(journal.read('stable').some(item=>item.kind==='user' && item.text==='Remember the protocol invariants.')).toBe(true)
  })
  it('does not silently assign another paid account after the original API account is removed',async()=>{
    const t=fixture();await t.create();vi.stubEnv('RELAIS_DATA_DIR',t.dir)
    t.store.patchSession('lost',{provider:'abliteration',accountId:'removed',createdInRelais:true,cwd:t.dir})
    const catalog=new Catalog({store:t.store,accountForUuid:()=>undefined,accountExists:id=>!!t.store.account(id),defaultAccountId:()=>t.store.state.accounts[0].id,statusOf:()=> 'idle',isHeld:()=>false})
    expect(catalog.summary('lost')).toMatchObject({provider:'abliteration',accountId:null})
  })
  it('rotates a blocked API session through an idle handover without inference, keeping full history and the original account',async()=>{
    const t=fixture(),api=await t.create(),id='blocked-session'
    const codex={id:'codex-fixture',provider:'codex',kind:'cli',configDir:null,label:'Fixture',letter:'C',color:'#000',loggedIn:true,models:[{value:'gpt-fixture',label:'Fixture'}],defaultModel:'gpt-fixture'} as any
    t.store.state.accounts.push(codex)
    t.store.patchSession(id,{provider:'abliteration',createdInRelais:true,accountId:api.id,cwd:t.dir,model:api.defaultModel,effort:'high',permissionMode:'bypassPermissions'})
    const history=Array.from({length:900},(_,i)=>({kind:i%2?'text':'user',id:`item-${i}`,text:i===898?'APEX_RECOVERY_CONTEXT: inspect current state before continuing.':`Visible historical entry ${i}. ${'history '.repeat(30)}`})) as any
    const journal=new ConversationJournal(join(t.dir,'timeline'));journal.seed(id,history)
    const native={snapshot:async()=>({id,items:history.slice(-600),hiddenBefore:300,pending:[],status:'idle',limit:null,draft:null}),releaseSession:vi.fn(async()=>{}),send:vi.fn()}
    const alternate={snapshot:async()=>({id,items:[],hiddenBefore:0,pending:[],status:'idle',limit:null,draft:null}),nativeThreadId:()=>undefined,releaseSession:vi.fn(async()=>{}),send:vi.fn(),summary:()=>({id,...t.store.session(id),title:'Blocked',status:'idle',archived:false,pinned:false})}
    const catalog={summary:()=>({id,...t.store.session(id),title:'Blocked',status:'idle',archived:false,pinned:false})}
    const router=new Engines({store:t.store,accounts:{get:(key:string)=>t.store.account(key)} as any,claude:native as any,codex:alternate as any,catalog:catalog as any,journal,changed:()=>{},emit:e=>{if(e.type==='session' && e.event.type==='items')journal.append(e.sessionId,e.event.patches)}})
    await router.update(id,{accountId:codex.id,model:'gpt-fixture',effort:'high'})
    await router.update(id,{accountId:api.id,model:api.defaultModel,effort:'high'})
    const final=t.store.session(id)
    expect(final).toMatchObject({provider:'abliteration',accountId:api.id,model:api.defaultModel,effort:'high',permissionMode:'bypassPermissions'})
    expect(final.claudeSessionId).not.toBe(id)
    expect(final.nativeSegments).toContainEqual({provider:'abliteration',accountId:api.id,nativeId:id})
    expect(final.handoffContext).toContain('APEX_RECOVERY_CONTEXT')
    expect(final.handoffContext!.length).toBeLessThan(50000)
    expect(journal.read(id).filter(item=>history.some((old:any)=>old.id===item.id))).toEqual(history)
    expect(native.send).not.toHaveBeenCalled();expect(alternate.send).not.toHaveBeenCalled()
  })
})

describe('API key vault boundaries',()=>{
  it('fails closed when native encryption is unavailable',()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-no-crypto-')),vault=new ApiKeyVault(dir,{...encryption(),isEncryptionAvailable:()=>false})
    expect(()=>vault.set('ab-11111111-1111-4111-8111-111111111111',KEY)).toThrow('chiffrement')
  })
  it('refuses a symlink vault instead of reading or replacing the target',()=>{
    const t=fixture();t.vault.remove('unused');const other=join(t.dir,'other');writeFileSync(other,'preserve')
    const {unlinkSync}=require('node:fs');unlinkSync(t.vault.file);symlinkSync(other,t.vault.file)
    expect(()=>t.vault.set('ab-11111111-1111-4111-8111-111111111111',KEY)).toThrow('invalide');expect(readFileSync(other,'utf8')).toBe('preserve')
  })
})

it('prices Abliteration cache creation at normal input cost, without an Anthropic cache-write premium',()=>{
  const usage={input:1000000,cacheWrite:1000000,cacheRead:1000000,output:1000000,total:4000000,byModel:{'abliterated-model-large-flash':{input:1000000,cacheWrite:1000000,cacheRead:1000000,output:1000000,total:4000000}}}
  const result=estimateApiCost(usage)
  expect(result.total.min).toBeCloseTo(4.1);expect(result.total.max).toBeCloseTo(4.1);expect(result.unpricedTokens).toBe(0)
})

it('redacts API keys echoed by a provider error before events and never puts them in CLI arguments',()=>{
  const proc=new ClaudeProcess({bin:'fixture',cwd:'/fixture',env:{ANTHROPIC_BASE_URL:ABLITERATION_ORIGIN,ANTHROPIC_AUTH_TOKEN:KEY},sessionId:'fixture',resume:false,mode:'default'})
  const messages:any[]=[];proc.on('message',message=>messages.push(message))
  ;(proc as any).onLine(JSON.stringify({type:'assistant',error:'api_error',message:{content:[{type:'text',text:`Invalid credential ${KEY}`}]}}))
  expect(JSON.stringify(messages)).not.toContain(KEY);expect(JSON.stringify(messages)).toContain('redacted')
  expect(buildArgs(proc.spec).join(' ')).not.toContain(KEY)
})

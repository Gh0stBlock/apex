import {randomBytes,createCipheriv,createDecipheriv} from 'node:crypto'
import {mkdtempSync,readFileSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'
import {ApiKeyVault,type ApiKeyStorage} from '../src/main/apiKeyVault'
import {ExperientialAccounts} from '../src/main/experientialAccounts'
import {Store} from '../src/main/store'
import {Accounts} from '../src/main/accounts'
import {EXPERIENTIAL_ORIGIN,experientialModels,experientialBalance,experientialLimits,experientialContext} from '../src/shared/experiential'
import {ClaudeProcess,buildArgs} from '../src/main/claudeProcess'
import {Engines} from '../src/main/engines'
import {ConversationJournal} from '../src/main/journal'
import {claudePoolExhausted,codexFallbackAccount} from '../src/shared/failover'
import {recoveryRecords} from '../src/shared/recovery'
import {EXP_KEY,EXP_OTHER,EXP_MODEL,experientialCatalog,experientialGrants} from './experientialFixture'

function encryption():ApiKeyStorage {
  const secret=randomBytes(32)
  return {isEncryptionAvailable:()=>true,encryptString:value=>{const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',secret,iv),bytes=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),bytes])},decryptString:value=>{const cipher=createDecipheriv('aes-256-gcm',secret,value.subarray(0,12));cipher.setAuthTag(value.subarray(12,28));return cipher.update(value.subarray(28),undefined,'utf8')+cipher.final('utf8')}}
}
const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0))store.flush();vi.restoreAllMocks()})
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'apex-experiential-')),store=new Store(dir),vault=new ApiKeyVault(dir,encryption(),'experiential');stores.push(store)
  const fetcher=vi.fn<typeof fetch>().mockImplementation(async url=>{
    const path=new URL(String(url)).pathname
    const value=path==='/v1/models'?experientialGrants():path==='/api/models'?experientialCatalog():path.endsWith('/credits')?{data:{total_credits:100,total_usage:15}}:path.endsWith('/key')?{data:{hash:'11111111-1111-4111-8111-111111111111',limit:5,limit_remaining:2.5,usage:2.5}}:{requests_per_minute:10,tokens_per_minute:250000}
    return new Response(JSON.stringify(value))
  })
  const changed=vi.fn(),profiles=vi.fn(),service=new ExperientialAccounts({store,vault,changed,ensureProfile:profiles,fetch:fetcher})
  const create=(key=EXP_KEY)=>service.create({label:'Experiential fixture',letter:'E',color:'#000',apiKey:key})
  return {dir,store,vault,fetcher,service,create,changed}
}

it('connects with read-only calls, encrypts the key and separates remaining wallet credits from the daily key cap',async()=>{
  const t=fixture(),a=await t.create();t.store.flush()
  expect(a).toMatchObject({provider:'experiential',defaultModel:`${EXP_MODEL}:free`,apiBalance:{availableUsd:85,usageUsd:15},apiKeyLimits:{dailyLimitUsd:5,dailyRemainingUsd:2.5,requestsPerMinute:10,tokensPerMinute:250000}})
  expect(t.fetcher.mock.calls.every(([url,options])=>String(url).startsWith(EXPERIENTIAL_ORIGIN) && !options?.method && options?.redirect==='error')).toBe(true)
  expect(t.vault.get(a.id)).toBe(EXP_KEY);expect(readFileSync(t.vault.file,'utf8')).not.toContain(EXP_KEY);expect(readFileSync(t.store.file,'utf8')).not.toContain(EXP_KEY)
  t.store.patchSession('probe',{title:'After key'});t.store.flush();expect(readFileSync(t.store.journalFile,'utf8')).not.toContain(EXP_KEY)
  expect(statSync(t.vault.file).mode&0o777).toBe(0o600);expect(JSON.stringify(a)).not.toContain(EXP_KEY)
})
it('rejects malformed keys before any network call and does not expose a provider error body',async()=>{
  const t=fixture();await expect(t.create('bad')).rejects.toThrow('xpl_');expect(t.fetcher).not.toHaveBeenCalled()
  t.fetcher.mockResolvedValue(new Response(`private ${EXP_KEY}`,{status:401}))
  await expect(t.create()).rejects.toThrow('invalide ou révoquée');expect(t.store.state.accounts).toEqual([])
})
it('isolates provider vaults and maps all child models to the exact free-only slug with safe input context',async()=>{
  const t=fixture(),a=await t.create(),b=await t.create(EXP_OTHER),base={ANTHROPIC_AUTH_TOKEN:'oauth',ANTHROPIC_API_KEY:'old',CLAUDE_CODE_OAUTH_TOKEN:'oauth',CLAUDE_CODE_USE_VERTEX:'1'}
  const env=t.service.environment(a,a.defaultModel!,base)
  expect(env).toMatchObject({ANTHROPIC_BASE_URL:EXPERIENTIAL_ORIGIN,CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR:'3',ANTHROPIC_DEFAULT_OPUS_MODEL:`${EXP_MODEL}:free`,ANTHROPIC_DEFAULT_HAIKU_MODEL:`${EXP_MODEL}:free`,ANTHROPIC_DEFAULT_FABLE_MODEL:`${EXP_MODEL}:free`,CLAUDE_CODE_SUBAGENT_MODEL:`${EXP_MODEL}:free`,CLAUDE_CODE_SUBAGENT_MODEL_FORCE:'1',CLAUDE_CODE_MAX_CONTEXT_TOKENS:'900000'})
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();expect(t.service.credential(a.id)).toBe(EXP_KEY)
  expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined()
  expect(t.service.credential(b.id)).toBe(EXP_OTHER);expect(base.ANTHROPIC_API_KEY).toBe('old')
  expect(()=>new ApiKeyVault(t.dir,encryption()).set(a.id,EXP_KEY)).toThrow('invalide')
})
it('offers only granted text/tool models with a verified input budget, preserving separate free and standard choices',()=>{
  const catalog=experientialCatalog();catalog.models.push({...catalog.models[0],model:{...catalog.models[0].model,slug:'not-granted'}})
  const models=experientialModels(experientialGrants(),catalog)
  expect(models.map(m=>m.value)).toEqual([`${EXP_MODEL}:free`,'glm-5.3-flash-uncensored',EXP_MODEL])
  expect(models[0].efforts).toEqual(['low','high']);expect(experientialContext(models[0])).toBe(900000)
  for(const patch of [{supported_params:{tools:false}},{max_input_tokens:undefined},{input_modalities:['image']},{context_window:Infinity}]) {
    const c=experientialCatalog();Object.assign(c.models[0].model,patch)
    expect(experientialModels(experientialGrants(),c).some(m=>m.value.startsWith(EXP_MODEL))).toBe(false)
  }
})
it('never turns a missing or invalid balance or cap into a fictitious zero or unlimited allowance',()=>{
  expect(experientialBalance({data:{total_credits:100,total_usage:15}})?.availableUsd).toBe(85)
  expect(experientialBalance({data:{total_credits:NaN,total_usage:15}})).toBeUndefined()
  expect(experientialLimits({data:{limit:0,limit_remaining:0}})).toMatchObject({dailyLimitUsd:0,dailyRemainingUsd:0})
  expect(experientialLimits({data:{limit:null,limit_remaining:null}})).toMatchObject({dailyLimitUsd:null,dailyRemainingUsd:null})
  expect(experientialLimits({data:{limit:'unlimited'}})?.dailyLimitUsd).toBeUndefined()
})
it('keeps inference connected if optional wallet reads are forbidden, with honest missing credit metadata',async()=>{
  const t=fixture(),normal=t.fetcher.getMockImplementation()!
  t.fetcher.mockImplementation((url,options)=>String(url).endsWith('/credits')?Promise.resolve(new Response('',{status:403})):normal(url,options))
  const a=await t.create();expect(a.loggedIn).toBe(true);expect(a.apiBalance).toBeUndefined();expect(a.apiKeyLimits?.dailyRemainingUsd).toBe(2.5)
})
it('coalesces checks, revalidates grants and refuses to keep an old free choice after access is removed',async()=>{
  const t=fixture(),a=await t.create()
  t.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({data:[]})))
  const first=t.service.check(a.id),second=t.service.check(a.id);expect(first).toBe(second);await first
  expect(t.store.account(a.id)?.models).toEqual([]);expect(()=>t.service.environment(t.store.account(a.id)!,a.defaultModel!,{})).toThrow('indisponible')
})
it('does not replace a free-only default with a paid route when its promotion disappears',async()=>{
  const t=fixture(),a=await t.create(),normal=t.fetcher.getMockImplementation()!,time=Date.now()
  vi.spyOn(Date,'now').mockReturnValue(time+301000)
  t.fetcher.mockImplementation((url,options)=>new URL(String(url)).pathname==='/api/models'?Promise.resolve(new Response(JSON.stringify({...experientialCatalog(),promotions:[]}))):normal(url,options))
  await t.service.check(a.id)
  expect(t.store.account(a.id)?.defaultModel).toBe(`${EXP_MODEL}:free`)
  expect(t.store.account(a.id)?.error).toContain('Choisis explicitement')
  expect(t.store.account(a.id)?.models?.some(m=>m.value===`${EXP_MODEL}:free`)).toBe(false)
})
it('retains the old key after a failed rotation and blocks runtime creation while a new key is checked',async()=>{
  const t=fixture(),a=await t.create();t.fetcher.mockResolvedValueOnce(new Response('',{status:401}))
  await expect(t.service.setKey(a.id,EXP_OTHER)).rejects.toThrow('invalide');expect(t.vault.get(a.id)).toBe(EXP_KEY)
  let finish!:(value:Response)=>void;t.fetcher.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  const pending=t.service.setKey(a.id,EXP_OTHER);expect(()=>t.service.environment(a,a.defaultModel!,{})).toThrow('vérification')
  t.service.remove(a.id);finish(new Response(JSON.stringify(experientialGrants())))
  await expect(pending).rejects.toThrow('changé');expect(t.store.account(a.id)).toBeUndefined();expect(()=>t.vault.get(a.id)).toThrow('Ajoute')
})
it('disconnects revoked or locally missing credentials while preserving a temporary network outage as such',async()=>{
  const t=fixture(),a=await t.create();t.fetcher.mockResolvedValueOnce(new Response('',{status:503}));await t.service.check(a.id);expect(t.store.account(a.id)?.loggedIn).toBe(true)
  t.fetcher.mockResolvedValueOnce(new Response('',{status:401}));await t.service.check(a.id);expect(t.store.account(a.id)?.loggedIn).toBe(false)
  const b=await t.create();t.vault.remove(b.id);await t.service.check(b.id);expect(t.store.account(b.id)?.loggedIn).toBe(false)
})
it('does not overwrite API grants, credits or identity with native subscription metadata or select it for automatic fallback',async()=>{
  const t=fixture(),a=await t.create(),accounts=new Accounts(t.store,t.changed);accounts.experiential=t.service
  accounts.applyInit(a.id,{models:[{value:'opus'}],account:{email:'wrong',subscriptionType:'max'}});accounts.updateUsage(a.id,{status:'allowed'})
  expect(t.store.account(a.id)).toEqual(a);expect(accounts.alternative('native')).toBeUndefined();expect(codexFallbackAccount([a],a.id)).toBeUndefined();expect(claudePoolExhausted([a],new Set())).toBe(false)
  await accounts.logout(a.id);expect(t.store.account(a.id)?.loggedIn).toBe(false)
})
it('hands an existing native conversation into Experiential with stable visible history and an independent engine segment',async()=>{
  const t=fixture(),a=await t.create();t.store.state.accounts.push({id:'native',kind:'cli',configDir:null,label:'Claude',letter:'J',color:'#000',loggedIn:true})
  t.store.patchSession('stable',{provider:'claude',createdInRelais:true,accountId:'native',cwd:t.dir,model:'claude-opus-5-5'})
  const history=[{kind:'user',id:'user',text:'Fixture context only'}] as any,journal=new ConversationJournal(join(t.dir,'timeline'))
  const native={snapshot:async()=>({id:'stable',items:history,pending:[],status:'idle'}),releaseSession:vi.fn(async()=>{})}
  const router=new Engines({store:t.store,accounts:{get:(id:string)=>t.store.account(id)} as any,claude:native as any,codex:{} as any,catalog:{summary:(id:string)=>({id,...t.store.session(id),title:'Fixture',status:'idle'})} as any,journal,changed:()=>{},emit:()=>{}})
  await router.update('stable',{accountId:a.id})
  expect(t.store.session('stable')).toMatchObject({provider:'experiential',accountId:a.id,model:`${EXP_MODEL}:free`});expect(t.store.session('stable').handoffContext).toContain('Fixture context only')
  expect(t.store.session('stable').claudeSessionId).toMatch(/^[a-f\d-]{36}$/)
})
it('redacts the process API key from provider errors and keeps it out of CLI arguments',()=>{
  const proc=new ClaudeProcess({bin:'fixture',cwd:'/fixture',env:{ANTHROPIC_BASE_URL:EXPERIENTIAL_ORIGIN},apiKey:EXP_KEY,sessionId:'fixture',resume:false,mode:'default'}),messages:any[]=[]
  proc.on('message',m=>messages.push(m));(proc as any).onLine(JSON.stringify({type:'assistant',error:'api_error',message:{content:[{type:'text',text:`Error ${EXP_KEY}`}]}}))
  expect(JSON.stringify(messages)).not.toContain(EXP_KEY);expect(buildArgs(proc.spec).join(' ')).not.toContain(EXP_KEY)
})
it('preserves API-provider interruption recovery records across a restart',()=>{
  const records=recoveryRecords({s:{id:'s',title:'Fixture',provider:'experiential',accountId:'ex-fixture',nativeId:'native',phase:'working',at:Date.now()}})
  expect(records.s?.provider).toBe('experiential')
})

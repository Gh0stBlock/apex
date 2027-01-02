import {describe,expect,it} from 'vitest'
import {API_PRICING_DATE,API_PRICING_SOURCES,apiPrice,estimateApiCost} from '../src/shared/apiCost'
import {antigravityTokens,codexTokens,sumTokens,tokenWithModel,zeroTokens,type TokenUsage} from '../src/shared/tokenUsage'

const counts=(input=0,output=0,cacheRead=0,cacheWrite=0):TokenUsage=>({input,output,cacheRead,cacheWrite,total:input+output+cacheRead+cacheWrite})
describe('Counterfactual API token costs',()=>{
  it('prices Claude input, output, reads and cache writes independently at the verified Opus 5.5 rates',()=>{
    const quote=estimateApiCost(tokenWithModel(counts(1e6,1e6,1e6,1e6),'claude-opus-5-5'))
    expect(quote.parts).toEqual({input:{min:4,max:4},output:{min:20,max:20},cacheRead:{min:.2,max:.2},cacheWrite:{min:5,max:8}})
    expect(quote.total.min).toBeCloseTo(29.2);expect(quote.total.max).toBeCloseTo(32.2)
    expect(quote.simulation).toBe(false);expect(quote.partial).toBe(false)
  })
  it('prices a cache-heavy real-shaped turn rather than charging every processed token as output',()=>{
    const quote=estimateApiCost(tokenWithModel(counts(62,22901,2447254,102930),'claude-opus-5-5'))
    expect(quote.total.min).toBeCloseTo(1.4623688,8)
    expect(quote.total.max).toBeCloseTo(1.7711588,8)
    expect(quote.models[0].cacheDurationUnknown).toBe(true)
  })
  it('uses each native model and never reprices subagents or old turns as the currently selected model',()=>{
    const usage=sumTokens([tokenWithModel(counts(0,1e6),'claude-opus-5-5'),tokenWithModel(counts(0,1e6),'claude-haiku-4-5')])!
    const quote=estimateApiCost(usage,'claude-sonnet-5-5')
    expect(quote.total).toEqual({min:25,max:25})
    expect(quote.models.map(model=>model.model)).toEqual(['claude-opus-5-5','claude-haiku-4-5'])
    expect(quote.simulation).toBe(false)
  })
  it('does not charge Codex cached input or reasoning output twice',()=>{
    const usage=codexTokens({inputTokens:1000,cachedInputTokens:800,outputTokens:200,reasoningOutputTokens:150})!
    const quote=estimateApiCost(tokenWithModel(usage,'gpt-6.1-sol'))
    expect(quote.total.min).toBeCloseTo(.00248,8)
    expect(quote.total.max).toBeCloseTo(.00248,8)
  })
  it('bounds long-context uncertainty without treating an entire cumulative turn as one long request',()=>{
    const quote=estimateApiCost(tokenWithModel(counts(300000,10000),'gpt-6.1-sol'))
    expect(quote.models[0].longContextUnknown).toBe(true)
    expect(quote.total.min).toBeCloseTo(.7)
    expect(quote.total.max).toBeCloseTo(1.35)
    expect(estimateApiCost(tokenWithModel(counts(100000,1000,172000),'gpt-6.1-sol')).models[0].longContextUnknown).toBe(false)
    expect(estimateApiCost(tokenWithModel(counts(100000,1000),'claude-haiku-5-5')).total.min).toBeCloseTo(.0105)
    const haiku=estimateApiCost(tokenWithModel(counts(100001,1000),'claude-haiku-5-5'))
    expect(haiku.total.max).toBeCloseTo(.0525005)
    expect(haiku.models[0].longContextUnknown).toBe(true)
  })
  it('excludes unknown models, unattributed tokens and unsupported cache rates from a clearly partial subtotal',()=>{
    const usage=sumTokens([tokenWithModel(counts(0,1e6),'claude-opus-5-5'),tokenWithModel(counts(1000),'new-unknown-model'),counts(100)])!
    const quote=estimateApiCost(usage)
    expect(quote.total).toEqual({min:20,max:20});expect(quote.unpricedTokens).toBe(1100);expect(quote.partial).toBe(true)
    const unsupported=estimateApiCost(tokenWithModel(counts(0,1e6,1000),'gpt-5.5-pro'))
    expect(unsupported.total.min).toBe(180);expect(unsupported.unpricedTokens).toBe(1000)
  })
  it('labels legacy model-free counts as simulations and never guesses an unversioned alias',()=>{
    const legacy=counts(50000,15000)
    const simulation=estimateApiCost(legacy,'claude-opus-5-5')
    expect(simulation.simulation).toBe(true);expect(simulation.total).toEqual({min:.5,max:.5})
    expect(estimateApiCost(legacy).unpricedTokens).toBe(65000)
    expect(apiPrice('opus')).toBeUndefined();expect(apiPrice('claude-opus-99')).toBeUndefined()
    expect(apiPrice('claude-opus-5-5[1m]')?.rates.input).toBe(4)
    expect(apiPrice('gpt-6.1-sol-2026-10-01')?.rates.input).toBe(2)
  })
  it('rejects invalid or inconsistent counters rather than displaying a plausible dollar amount',()=>{
    for(const value of [-1,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])expect(estimateApiCost({...counts(),input:value}).invalid).toBe(true)
    expect(estimateApiCost({...counts(1),total:99}).invalid).toBe(true)
    expect(estimateApiCost({...counts(1),byModel:{'claude-opus-5-5':counts(1000)}}).invalid).toBe(true)
    expect(estimateApiCost(zeroTokens(),'claude-opus-5-5').total).toEqual({min:0,max:0})
  })
  it('preserves a partial-count qualifier and refuses an unverified legacy long-context rate',()=>{
    expect(estimateApiCost({...tokenWithModel(counts(100,200),'claude-opus-5-5'),partial:true}).partial).toBe(true)
    const quote=estimateApiCost(tokenWithModel(counts(300000,200),'claude-sonnet-4-5'))
    expect(quote.unpricedTokens).toBe(300200);expect(quote.partial).toBe(true)
    const sonnet4=estimateApiCost(tokenWithModel(counts(300000,200),'claude-sonnet-4'))
    expect(sonnet4.unpricedTokens).toBe(300200);expect(sonnet4.partial).toBe(true)
  })
  it('prices official Google Gemini models, Antigravity effort suffixes and long-context bounds without guessing previews',()=>{
    expect(API_PRICING_DATE).toBe('2027-01-02')
    expect(API_PRICING_SOURCES.google).toBe('https://aistudio.google.com/docs/pricing')
    const ag=antigravityTokens({inputTokens:1000000,outputTokens:400000,cachedReadTokens:200000,thoughtTokens:100000,totalTokens:1500000},'gemini-4-neon')!
    const neon=estimateApiCost(ag)
    // fresh input 800k @ $3 = $2.40, cacheRead 200k @ $0.15 = $0.03, output+thought 500k @ $15 = $7.50
    expect(neon.total.min).toBeCloseTo(9.93,8);expect(neon.total.max).toBeCloseTo(9.93,8)
    expect(neon.models[0].price.provider).toBe('google');expect(neon.partial).toBe(false);expect(neon.simulation).toBe(false)
    expect(apiPrice('gemini-4-carbon-high')?.rates).toMatchObject({input:4,output:20,cacheRead:.2,cacheWrite:4})
    expect(apiPrice('gemini-4-neon-extra-high')?.rates).toMatchObject({input:3,output:15,cacheRead:.15})
    expect(apiPrice('gemini-helium')?.rates).toMatchObject({input:1.5,output:7.5,cacheRead:.075})
    expect(apiPrice('models/gemini-4-hydrogen')?.rates).toMatchObject({input:1.5,output:7.5,cacheRead:.075})
    expect(apiPrice('gemini-4-argon')?.rates).toMatchObject({input:4,output:20,cacheRead:.2})
    expect(apiPrice('gemini-3.8-flash')?.rates).toMatchObject({input:.75,output:3.75,cacheRead:.075})
    expect(apiPrice('gemini-3.5-flash-lite')?.rates).toMatchObject({input:.3,output:2.5,cacheRead:.03})
    expect(apiPrice('gemini-2.5-flash-lite')?.rates).toMatchObject({input:.1,output:.4,cacheRead:.01})
    const proLong=estimateApiCost(tokenWithModel(counts(250000,100000),'gemini-3.1-pro-preview'))
    expect(proLong.models[0].longContextUnknown).toBe(true)
    expect(proLong.total.min).toBeCloseTo(1.7,8);expect(proLong.total.max).toBeCloseTo(2.8,8)
    for(const unpriced of ['gemini-pro','gemini-flash','gemini-4-neon-preview','gemini-5-preview']) {
      expect(apiPrice(unpriced)).toBeUndefined()
    }
  })
  it('prices current OpenAI/Codex, Claude Mythos 5.2 and Abliteration v2 models accurately',()=>{
    const astra=estimateApiCost(tokenWithModel(counts(1e6,1e6,1e6,1e6),'gpt-6.3-astra'))
    expect(astra.parts).toEqual({input:{min:8,max:16},output:{min:40,max:60},cacheRead:{min:.4,max:.8},cacheWrite:{min:10,max:40}})
    expect(astra.models[0].cacheDurationUnknown).toBe(true);expect(astra.models[0].longContextUnknown).toBe(true)
    expect(apiPrice('gpt-6.2-astra')?.rates).toMatchObject({input:8,output:40,cacheRead:.4,cacheWrite:10,cacheWriteLong:20})
    expect(apiPrice('gpt-6.2-sol')?.rates).toMatchObject({input:2,output:10,cacheRead:.1,cacheWrite:2.5,cacheWriteLong:5})
    expect(apiPrice('gpt-6.1-terra')?.rates).toMatchObject({input:1,output:5,cacheRead:.05,cacheWrite:1.25,cacheWriteLong:2.5})
    expect(apiPrice('gpt-5.6-sol')?.rates).toMatchObject({input:5,output:30,cacheRead:.5,cacheWrite:6.25})
    expect(apiPrice('gpt-5.2-codex')?.rates).toMatchObject({input:1.75,output:14,cacheRead:.175})
    expect(apiPrice('gpt-5.1-codex-mini')?.rates).toMatchObject({input:.25,output:2,cacheRead:.025})
    expect(apiPrice('codex-mini-latest')?.rates).toMatchObject({input:1.5,output:6,cacheRead:.375})
    expect(apiPrice('claude-opus-5-6')?.rates).toMatchObject({input:4,output:20,cacheRead:.2,cacheWrite:5,cacheWriteLong:8})
    expect(apiPrice('claude-sonnet-5-6')?.rates).toMatchObject({input:2,output:10,cacheRead:.1,cacheWrite:2.5,cacheWriteLong:4})
    expect(apiPrice('claude-mythos-5-2')?.rates).toMatchObject({input:8,output:40,cacheRead:.2,cacheWrite:10,cacheWriteLong:16})
    expect(apiPrice('abliterated-model-large-flash-v2')?.rates).toMatchObject({input:1,output:2,cacheRead:.1,cacheWrite:1})
  })
  it('prices xAI Grok models and bounds 200k long-context uncertainty without guessing unknown previews',()=>{
    expect(API_PRICING_SOURCES.xai).toBe('https://docs.x.ai/docs/models')
    expect(apiPrice('grok-4.6')?.rates).toMatchObject({input:2,output:6,cacheRead:.5})
    expect(apiPrice('grok-4.5')?.rates).toMatchObject({input:2,output:6,cacheRead:.3})
    expect(apiPrice('grok-4')?.rates).toMatchObject({input:3,output:15})
    expect(apiPrice('grok-code-fast-1')?.rates).toMatchObject({input:1,output:2,cacheRead:.2})
    const shortTurn=estimateApiCost(tokenWithModel(counts(100000,50000,50000),'grok-4.6'))
    // 100k input @ $2 = $0.20, 50k output @ $6 = $0.30, 50k cacheRead @ $0.50 = $0.025 -> $0.525
    expect(shortTurn.total.min).toBeCloseTo(.525,8);expect(shortTurn.total.max).toBeCloseTo(.525,8)
    expect(shortTurn.models[0].longContextUnknown).toBe(false)
    expect(shortTurn.models[0].price.provider).toBe('xai')
    const longTurn=estimateApiCost(tokenWithModel(counts(250000,100000),'grok-4.6'))
    expect(longTurn.models[0].longContextUnknown).toBe(true)
    expect(longTurn.total.min).toBeCloseTo(1.1,8);expect(longTurn.total.max).toBeCloseTo(2.2,8)
    expect(apiPrice('grok-99-unknown')).toBeUndefined()
  })
})

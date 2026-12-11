import {describe,expect,it} from 'vitest'
import {apiPrice,estimateApiCost} from '../src/shared/apiCost'
import {codexTokens,sumTokens,tokenWithModel,zeroTokens,type TokenUsage} from '../src/shared/tokenUsage'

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
  })
})

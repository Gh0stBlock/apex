import {describe,expect,it} from 'vitest'
import {Accounts} from '../src/main/accounts'
import {nativeFastMode,fastModeAvailable,supportsFastMode} from '../src/shared/fastMode'
import type {Account} from '../src/shared/types'

const account:Account={id:'a',label:'A',letter:'A',color:'#000',kind:'cli',configDir:null,loggedIn:true,fastMode:{available:true,checkedAt:1},models:[{value:'default',resolvedModel:'claude-opus-5-5[1m]',label:'Opus',supportsFastMode:true},{value:'opus[1m]',resolvedModel:'claude-opus-5-5[1m]',label:'Opus',supportsFastMode:true},{value:'sonnet',label:'Sonnet'}]}

describe('Native fast mode availability',()=>{
  it('matches native aliases and explicit model ids, never guesses from a label',()=>{
    for(const model of ['default','opus','opus[1m]','claude-opus-5-5']) expect(fastModeAvailable(account,model)).toBe(true)
    for(const model of ['sonnet','haiku','claude-opus-4-7','unverified-opus']) expect(supportsFastMode(account,model)).toBe(false)
    expect(fastModeAvailable({...account,loggedIn:false},'opus')).toBe(false)
    expect(fastModeAvailable({...account,provider:'codex'},'opus')).toBe(false)
    expect(fastModeAvailable({...account,fastMode:undefined},'opus')).toBe(false)
    expect(fastModeAvailable({...account,fastMode:{available:false,reason:'extra_usage_disabled',checkedAt:1}},'opus')).toBe(false)
  })
  it('only trusts known state values and preserves cooldown/rejection metadata',()=>{
    expect(nativeFastMode({fast_mode_state:'cooldown'})).toEqual({state:'cooldown'})
    expect(nativeFastMode({fast_mode_state:'off',fast_mode_disabled_reason:'extra_usage_disabled'})).toEqual({state:'off',reason:'extra_usage_disabled'})
    for(const value of [{},{fast_mode_state:true},{fast_mode_state:'available'}]) expect(nativeFastMode(value)).toBeUndefined()
  })
  it('maps official model capabilities and does not mistake a session-off opt-in gate for account unavailability',()=>{
    const saved:Account={...account,models:[]}
    const store={state:{accounts:[saved]},patchAccount:(_id:string,patch:any)=>Object.assign(saved,patch),account:()=>saved}
    const accounts=new Accounts(store as any,()=>undefined)
    accounts.applyInit('a',{models:[{value:'default',resolvedModel:'claude-opus-5-5[1m]',displayName:'Opus',supportsFastMode:true}],fast_mode_state:'off',fast_mode_disabled_reason:'sdk_opt_in_required'})
    expect(saved.fastMode?.available).toBe(true)
    expect(fastModeAvailable(saved,'claude-opus-5-5')).toBe(true)
    accounts.applyInit('a',{fast_mode_state:'off',fast_mode_disabled_reason:'extra_usage_disabled'},true)
    expect(saved.fastMode).toMatchObject({available:false,reason:'extra_usage_disabled'})
    accounts.applyInit('a',{fast_mode_state:'on'},true)
    expect(saved.fastMode?.available).toBe(true)
    expect(saved.fastMode?.reason).toBeUndefined()
  })
})

import {describe,expect,it} from 'vitest'
import {claudePoolExhausted,codexFallbackAccount} from '../src/shared/failover'
import type {Account} from '../src/shared/types'

const account=(id:string,patch:Partial<Account>={}):Account=>({id,label:id,letter:id[0],color:'#000',kind:'cli',configDir:null,loggedIn:true,...patch})
const limited={status:'rejected',resetsAt:9999999999,updatedAt:1}
describe('Claude-first automatic fallback policy',()=>{
  it('does not declare exhaustion while an untried connected Claude account can still work',()=>{
    const accounts=[account('a'),account('b'),account('chatgpt',{provider:'codex'})]
    expect(claudePoolExhausted(accounts,new Set(['a']))).toBe(false)
    expect(claudePoolExhausted(accounts,new Set(['a','b']))).toBe(true)
    expect(claudePoolExhausted([],new Set())).toBe(false)
  })
  it('accepts a verified cached limit or actual failed request, ignoring disconnected profiles',()=>{
    const accounts=[account('a'),account('b',{usage:limited}),account('offline',{loggedIn:false})]
    expect(claudePoolExhausted(accounts,new Set(['a']))).toBe(true)
    expect(claudePoolExhausted(accounts,new Set())).toBe(false)
  })
  it('chooses only available signed-in ChatGPT profiles with known models, respecting the eligible default',()=>{
    const models=[{value:'gpt-test',label:'GPT'}]
    const c1=account('c1',{provider:'codex',models}),c2=account('c2',{provider:'codex',models})
    expect(codexFallbackAccount([account('claude'),c1,c2],'c2')?.id).toBe('c2')
    expect(codexFallbackAccount([{...c1,usage:limited},{...c2,loggedIn:false}])).toBeUndefined()
    expect(codexFallbackAccount([account('unknown',{provider:'codex'})])).toBeUndefined()
  })
})

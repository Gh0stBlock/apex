import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {Store} from '../src/main/store'
import {Accounts} from '../src/main/accounts'
import {ACCOUNT_COLORS,isAccountColor,sameAccountColor} from '../src/shared/accountColors'
import type {Account} from '../src/shared/types'

it('offers twenty distinct colours and keeps the original six first, in order',()=>{
  expect(ACCOUNT_COLORS).toHaveLength(20)
  expect(new Set(ACCOUNT_COLORS.map(color=>color.toLowerCase())).size).toBe(20)
  expect(ACCOUNT_COLORS.slice(0,6)).toEqual(['#D97757','#6A9BCC','#788C5D','#B38FD1','#C9A227','#5FA8A0'])
  expect(ACCOUNT_COLORS.every(isAccountColor)).toBe(true)
})

it('stores a palette colour and refuses anything that is not #RRGGBB',()=>{
  const store=new Store(mkdtempSync(join(tmpdir(),'apex-colors-')))
  store.state.accounts=[{id:'a',provider:'claude',label:'A',letter:'A',color:'#D97757',kind:'profile',configDir:null,loggedIn:true} as Account]
  const accounts=new Accounts(store,()=>undefined)
  accounts.update('a',{color:'#3F6FD8'});expect(store.account('a')?.color).toBe('#3F6FD8')
  for(const color of ['red','#fff','url(x)','#3F6FD8;opacity:0',''])expect(()=>accounts.update('a',{color})).toThrow()
  expect(store.account('a')?.color).toBe('#3F6FD8')
  expect(sameAccountColor('#3f6fd8','#3F6FD8')).toBe(true);expect(sameAccountColor(undefined,'#3F6FD8')).toBe(false)
})

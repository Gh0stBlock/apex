import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {BrowserSessions} from '../src/main/browserSessions'
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
function path(){const dir=mkdtempSync(join(tmpdir(),'apex-browser-state-'));dirs.push(dir);return join(dir,'tabs.json')}
it('persists URLs/selection without native tab ids and removes closed conversations',()=>{
  const file=path(),first=new BrowserSessions(file)
  first.set('one',{urls:['https://example.com/a','https://example.com/b'],active:1})
  expect(new BrowserSessions(file).get('one')).toEqual({urls:['https://example.com/a','https://example.com/b'],active:1})
  first.set('one',{urls:[],active:0});expect(JSON.parse(readFileSync(file,'utf8'))).toEqual({})
})
it('bounds retained conversations and tolerates corrupt state without affecting web sessions',()=>{
  const file=path();writeFileSync(file,'not JSON');const state=new BrowserSessions(file)
  for(let i=0;i<103;i++)state.set(`c${i}`,{urls:['https://example.com/'],active:0})
  const restored=new BrowserSessions(file);expect(restored.get('c0')).toBeUndefined();expect(restored.get('c102')?.urls).toEqual(['https://example.com/'])
})

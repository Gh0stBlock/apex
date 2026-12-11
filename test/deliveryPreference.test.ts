import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {Store,DEFAULT_PREFS} from '../src/main/store'
import {DEFAULT_MODULES,withModuleEnabled} from '../src/shared/modules'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
const directory=()=>{const dir=mkdtempSync(join(tmpdir(),'apex-delivery-choice-'));dirs.push(dir);return dir}
const saved=(dir:string,prefs:Record<string,unknown>)=>writeFileSync(join(dir,'state.json'),JSON.stringify({version:1,prefsVersion:2,prefs,accounts:[{id:'fixture'}],sessions:{}}))
const onDisk=(dir:string)=>JSON.parse(readFileSync(join(dir,'state.json'),'utf8')).prefs
it('starts new/incomplete setups without Delivery and preserves the module for completed legacy setups',()=>{
  const fresh=new Store(directory()).state.prefs
  expect(fresh.modules?.delivery).toBe(false);expect(fresh).not.toHaveProperty('deliveryEnabled')
  for(const completed of [true,false]){
    const dir=directory();saved(dir,{...DEFAULT_PREFS,setupCompleted:completed})
    const store=new Store(dir);expect(store.state.prefs.modules?.delivery).toBe(completed)
    store.patchPrefs(withModuleEnabled(store.state.prefs,'delivery',false));store.flush()
    expect(new Store(dir).state.prefs.modules?.delivery).toBe(false)
  }
})
it('migrates the legacy deliveryEnabled choice into modules.delivery once and never writes it back',()=>{
  const cases:[string,Record<string,unknown>,boolean][]=[
    ['only deliveryEnabled on',{deliveryEnabled:true},true],
    ['only deliveryEnabled off',{deliveryEnabled:false},false],
    ['only modules.delivery on',{modules:{...DEFAULT_MODULES,delivery:true}},true],
    ['only modules.delivery off',{modules:{...DEFAULT_MODULES,delivery:false}},false],
    ['both disagreeing, modules on',{deliveryEnabled:false,modules:{...DEFAULT_MODULES,delivery:true}},true],
    ['both disagreeing, modules off',{deliveryEnabled:true,modules:{...DEFAULT_MODULES,delivery:false}},false],
    ['modules saved without delivery',{deliveryEnabled:true,modules:{jarvis:true}},true],
    ['neither, completed setup',{},true],
    ['invalid legacy value',{deliveryEnabled:'yes'},false]
  ]
  for(const [label,prefs,expected] of cases){
    const dir=directory();saved(dir,{setupCompleted:true,language:'en',...prefs})
    const store=new Store(dir)
    expect(store.state.prefs.modules?.delivery,label).toBe(expected);expect(store.state.prefs,label).not.toHaveProperty('deliveryEnabled')
    store.patchPrefs({language:'fr'});store.flush()
    expect(onDisk(dir),label).not.toHaveProperty('deliveryEnabled');expect(onDisk(dir).modules.delivery,label).toBe(expected)
    expect(new Store(dir).state.prefs.modules?.delivery,label).toBe(expected)
  }
  const incomplete=directory();saved(incomplete,{setupCompleted:false})
  expect(new Store(incomplete).state.prefs.modules?.delivery).toBe(false)
})

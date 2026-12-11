import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {Store,systemLanguage} from '../src/main/store'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
const directory=()=>{const dir=mkdtempSync(join(tmpdir(),'apex-fresh-defaults-'));dirs.push(dir);return dir}

it('starts a new installation with approvals, the account default model, high effort and setup pending',()=>{
  const store=new Store(directory())
  expect(store.state.prefs).toMatchObject({setupCompleted:false,defaultMode:'default',defaultModel:'default',defaultEffort:'high',autoSwitch:false,guardConnectors:true})
  expect(store.state.prefs.modules?.delivery).toBe(false);expect(store.state.prefs).not.toHaveProperty('deliveryEnabled')
})
it('adopts the Mac language once for a new profile and never overrides a saved language',()=>{
  expect(systemLanguage(['fr-FR','en-US'])).toBe('fr');expect(systemLanguage(['fr'])).toBe('fr')
  expect(systemLanguage(['en-GB','fr-FR'])).toBe('en');expect(systemLanguage(['de-DE'])).toBe('en');expect(systemLanguage([])).toBe('en')
  const dir=directory(),fresh=new Store(dir)
  fresh.adoptSystemLanguage(['en-US']);expect(fresh.state.prefs.language).toBe('en')
  fresh.adoptSystemLanguage(['fr-FR']);expect(fresh.state.prefs.language).toBe('en')
  fresh.flush();const reopened=new Store(dir);reopened.adoptSystemLanguage(['fr-FR']);expect(reopened.state.prefs.language).toBe('en')
})
it('keeps every explicitly saved choice of an existing profile, including No approvals and Opus at xhigh',()=>{
  const dir=directory()
  writeFileSync(join(dir,'state.json'),JSON.stringify({version:1,prefsVersion:2,accounts:[],sessions:{},prefs:{setupCompleted:true,language:'fr',defaultMode:'bypassPermissions',defaultModel:'claude-opus-5-5',defaultEffort:'xhigh'}}))
  const store=new Store(dir);store.adoptSystemLanguage(['en-US'])
  expect(store.state.prefs).toMatchObject({language:'fr',defaultMode:'bypassPermissions',defaultModel:'claude-opus-5-5',defaultEffort:'xhigh'})
})

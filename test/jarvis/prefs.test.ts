// Store prefs: old profiles without `jarvis` load off with defaults; invalid saved values are sanitized.
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {Store} from '../../src/main/store'
import {DEFAULT_JARVIS_PREFS} from '../../src/shared/jarvis/types'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
const fresh=()=>{const dir=mkdtempSync(join(tmpdir(),'apex-jarvis-prefs-'));dirs.push(dir);return dir}

it('an old profile has no jarvis prefs (Jarvis off)',()=>{
  const dir=fresh()
  writeFileSync(join(dir,'state.json'),JSON.stringify({version:1,prefsVersion:99,accounts:[],sessions:{},prefs:{defaultModel:'opus',defaultEffort:'high',defaultMode:'default',recentCwds:[],autoSwitch:false,guardConnectors:true}}))
  const store=new Store(dir)
  expect(store.state.prefs.jarvis).toBeUndefined()
  expect(store.state.prefs.jarvis ?? DEFAULT_JARVIS_PREFS).toMatchObject({enabled:false})
})
it('saved jarvis prefs are validated on load and survive a restart',()=>{
  const dir=fresh()
  writeFileSync(join(dir,'state.json'),JSON.stringify({version:1,prefsVersion:99,accounts:[],sessions:{},prefs:{defaultModel:'opus',defaultEffort:'high',defaultMode:'default',recentCwds:[],autoSwitch:false,guardConnectors:true,jarvis:{enabled:true,followUpSeconds:500,ack:'shout',engine:'apple',extra:1}}}))
  const store=new Store(dir)
  expect(store.state.prefs.jarvis).toEqual({...DEFAULT_JARVIS_PREFS,enabled:true,followUpSeconds:20,engine:'apple'})
  store.patchPrefs({jarvis:{...store.state.prefs.jarvis!,enabled:false}});store.flush()
  expect(new Store(dir).state.prefs.jarvis?.enabled).toBe(false)
})

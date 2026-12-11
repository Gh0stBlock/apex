import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {expect,it,vi} from 'vitest'
import {LocalUpdates} from '../src/main/updates'

/** Actual staged-bundle preflight. The quit callback is a spy: no running app is touched, no helper is launched. */
it.skipIf(!process.env.APEX_STAGED_UPDATES)('accepts the staged signed update through the real checksum/identity/path verifier',async()=>{
  if(process.env.APEX_REQUIRE_ELECTRON)expect(process.versions.electron,'This preflight must run inside Electron, where fs patches ASAR files').toBeDefined()
  const dir=process.env.APEX_STAGED_UPDATES!,manifest=JSON.parse(readFileSync(join(dir,'latest.json'),'utf8'))
  for(const busy of [0,3]) {
    const quit=vi.fn(),confirm=vi.fn(async(_version:string,_busy:number)=>true)
    const updates=new LocalUpdates({dir,currentVersion:process.env.APEX_CURRENT_VERSION ?? '0.5.8',canInstall:true,busy:()=>busy,...(busy?{confirm}:{}),quit,changed:()=>{}})
    const view=await updates.check()
    expect(view.error).toBeUndefined();expect(view.availableVersion).toBe(manifest.version)
    await updates.install(manifest.version)
    if(busy)expect(confirm).toHaveBeenCalledExactlyOnceWith(manifest.version,busy)
    expect(quit).toHaveBeenCalledTimes(1);expect(updates.hasPendingInstall()).toBe(true);expect(updates.view().phase).toBe('restart')
    updates.cancel();expect(updates.view().installing).toBe(false);expect(updates.hasPendingInstall()).toBe(false);expect(updates.view().phase).toBeUndefined()
  }
  console.log(`Staged Apex ${manifest.version} accepted in ${process.versions.electron?`Electron ${process.versions.electron}`:`Node ${process.versions.node}`} with idle and confirmed-busy adapters: real signature, checksum, version, bundle identity and private paths. Consent/quit are spies; no application quit, pause or install performed.`)
},60000)

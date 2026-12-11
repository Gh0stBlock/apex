import {chmodSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it,vi} from 'vitest'

const roots:string[]=[]
afterEach(()=>{vi.unstubAllEnvs();vi.resetModules();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true})})
function executable(file:string):void {mkdirSync(join(file,'..'),{recursive:true});writeFileSync(file,'#!/bin/sh\necho fixture\n');chmodSync(file,0o700)}
/** A Mac with the native install at `native` and Apex's prepared engines at `managed`. */
async function claudeBinFor(native:string|null,managed:string[]):Promise<{bin:string|null;home:string;data:string}> {
  const home=mkdtempSync(join(tmpdir(),'apex-engine-home-')),data=join(home,'data');roots.push(home)
  if(native){const target=join(home,'.local','share','claude','versions',native);executable(target);mkdirSync(join(home,'.local','bin'),{recursive:true});symlinkSync(target,join(home,'.local','bin','claude'))}
  for(const version of managed)executable(join(data,'engines','claude',version,process.arch,'claude'))
  vi.stubEnv('HOME',home);vi.stubEnv('RELAIS_DATA_DIR',data);vi.stubEnv('SHELL','/usr/bin/false')
  vi.resetModules()
  const env=await import('../src/main/env')
  return {bin:await env.claudeBin(),home,data}
}

it('runs conversations on the newer of the Mac install and the engine Apex prepared',async()=>{
  const updated=await claudeBinFor('2.1.281',['2.1.281','2.1.311'])
  expect(updated.bin).toBe(join(updated.data,'engines','claude','2.1.311',process.arch,'claude'))
  const nativeNewer=await claudeBinFor('2.1.330',['2.1.311'])
  expect(nativeNewer.bin).toBe(join(nativeNewer.home,'.local','bin','claude'))
  const nativeOnly=await claudeBinFor('2.1.281',[])
  expect(nativeOnly.bin).toBe(join(nativeOnly.home,'.local','bin','claude'))
  const managedOnly=await claudeBinFor(null,['2.1.311'])
  expect(managedOnly.bin).toBe(join(managedOnly.data,'engines','claude','2.1.311',process.arch,'claude'))
})

import {execFile} from 'node:child_process'
import {availableParallelism} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import {expect,test} from 'vitest'
import {LoadRig,type Ended,type Line,type RigOptions} from './loadManagerFixture'

/** Most cores the commands used together on this Mac, from what they wrote themselves. */
export function peak(lines:Line[],cost:(line:Line)=>number=()=>2):number {
  const steps=lines.filter(line=>line.where==='mac').flatMap(line=>line.ev==='start'?[[line.at,cost(line)]]:line.ev==='end'?[[line.at,-cost(line)]]:[])
  let now=0,most=0
  for(const [,change] of steps.sort((a,b)=>a[0]-b[0] || a[1]-b[1])){now+=change;most=Math.max(most,now)}
  return most
}
export const LOST_FOR_GOOD='[apex] The machine was lost while this ran. It may have finished there. Files on this Mac were not changed. Not run again: run it again only if twice is harmless.\n'
export const clean=(ended:Ended,code=0)=>expect(ended).toMatchObject({code,signal:null,err:''})
/** Machines with eight places, on a project the user allowed. With equal room the first one is taken first. */
export const away=(runs:Record<string,string[]>={m1:['ok']}):RigOptions=>({allowed:true,machines:{machines:Object.keys(runs).map(id=>({id,state:'ready' as const,places:8})),runs:runs as never}})
export const HERE={APEX_PLACE:'mac'}

/** Each case starts a queue and real commands: a small machine (CI) runs fewer at once. */
export const LIVE={testTimeout:120_000,maxConcurrency:availableParallelism()<8?2:5}
export function live(name:string,options:RigOptions,run:(it:LoadRig)=>Promise<void>):void {
  test.concurrent(name,async()=>{
    const it=new LoadRig(options)
    try {
      await it.apex()
      // macOS checks a new script at its first run, one script at a time on the whole Mac: done before any delay counts.
      await promisify(execFile)(join(it.dir,'bin','node'),['--version'])
      if(options.queue===false)await it.queueKill()
      await run(it)
    } catch(error) {
      if(error instanceof Error)error.message+=`\n${it.story()}`
      throw error
    } finally {await it.close()}
  })
}

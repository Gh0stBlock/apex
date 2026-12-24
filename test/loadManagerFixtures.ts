import {chmodSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type {LoadMachine,LoadView} from '../src/shared/loadManager'
import type {Connector,ConnectorInfo} from '../src/main/loadManager/connector'
import {Dispatcher,signalAlive,signalStop,type DispatcherOptions,type DispatcherReadings,type DispatcherState} from '../src/main/loadManager/dispatcher'
import {readProcesses} from '../src/main/loadManager/macReading'

export const GB=1e9
export const until=async(check:()=>unknown,ms=8000,what='condition'):Promise<void>=>{
  const end=Date.now()+ms
  while(!check()){if(Date.now()>end)throw Error(`Timed out: ${what}`);await new Promise(resolve=>setTimeout(resolve,20))}
}
export const program=(file:string,text:string):string=>{writeFileSync(file,text);chmodSync(file,0o755);return file}
export function folder():{dir:string;project:string;tools:string;clean():void} {
  // Short on purpose: macOS cuts the path of a socket at 104 characters.
  const base=realpathSync(mkdtempSync(process.platform==='darwin'?'/tmp/apex-lm-':join(tmpdir(),'apex-lm-')))
  const made={dir:join(base,'q'),project:join(base,'project'),tools:join(base,'tools')}
  for(const path of Object.values(made))mkdirSync(path,{recursive:true})
  return {...made,clean:()=>rmSync(base,{recursive:true,force:true})}
}
/** A Mac with 10 cores and nothing else running, unless told otherwise. The list of processes is the real one. */
export function readings(over:Partial<DispatcherReadings>={}):DispatcherReadings {
  return {
    processes:readProcesses,memory:async()=>({memory:'normal',freeMemory:60}),disk:async()=>100*GB,cores:()=>({busy:1}),
    project:async()=>({folder:'/p',origin:'o',name:'project'}),root:async cwd=>cwd,alive:signalAlive,stop:signalStop,...over
  }
}
export const ALLOWED={allowedProjects:[{folder:'/p',origin:'o'}]}
export const state=(over:Partial<DispatcherState>={}):DispatcherState=>({settings:{},owners:[],heat:'nominal',active:1,...over})
export async function queue(dir:string,over:Partial<DispatcherOptions>={},from:DispatcherState=state()):Promise<{dispatcher:Dispatcher;views:LoadView[];view():LoadView}> {
  const views:LoadView[]=[],dispatcher=new Dispatcher({dir,readings:readings(),connector:()=>{throw Error('no connector')},view:view=>views.push(view),cores:10,tick:100,settle:0,...over})
  await dispatcher.start(from)
  return {dispatcher,views,view:()=>dispatcher.view()}
}
export const machine=(over:Partial<LoadMachine>={}):LoadMachine=>({id:'m1',name:'m1',state:'ready',places:8,free:8,...over})
/**
 * A connector that plays the far side here. `plan` holds one word for each run, in order: `ok` runs the command and
 * reports it, `full` refuses, `folder` can never take it, `lost` dies after the start without a report.
 */
export function fakeConnector(dir:string,info:()=>Promise<ConnectorInfo>|ConnectorInfo,plan:string[]):Connector {
  const words=join(dir,'plan')
  writeFileSync(words,`${plan.join('\n')}\n`)
  const file=program(join(dir,'connector'),`#!/bin/sh
result=
while [ "$1" != -- ]; do [ "$1" = --result ] && result=$2; [ "$1" = --machine ] && machine=$2; shift; done
shift
word=$(head -1 '${words}'); tail -n +2 '${words}' > '${words}.new' && mv '${words}.new' '${words}'
echo "$machine $word $*" >> '${dir}/runs'
case "$word" in
  full) printf '{"started": false, "finished": false, "exit": null}' > "$result"; exit 75 ;;
  folder) printf '{"started": false, "finished": false, "exit": null}' > "$result"; exit 2 ;;
  lost) printf '{"started": true, "finished": false, "exit": null}' > "$result"; exit 143 ;;
  silent) exit 255 ;;
esac
trap 'printf "{\\"started\\": true, \\"finished\\": false}" > "$result"; kill $child; exit 143' TERM
"$@" <&0 & child=$!; wait $child; code=$?
printf '{"started": true, "finished": true, "exit": %d}' $code > "$result"; exit $code
`)
  return {program:file,info:async()=>info()}
}

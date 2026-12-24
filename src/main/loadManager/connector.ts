import {execFile} from 'node:child_process'
import type {LoadMachine} from '../../shared/loadManager'

export interface ConnectorInfo {name:string;unit?:string;left:number|null;machines:LoadMachine[]}
/** A program that reaches the user's own machines: `info` in JSON, `run` for one command. */
export interface Connector {
  /** What the wrapper starts. */
  readonly program:string
  info():Promise<ConnectorInfo>
}
const record=(value:unknown):Record<string,unknown>|null=>value && typeof value==='object' && !Array.isArray(value)?value as Record<string,unknown>:null
const text=(value:unknown,limit=80):string|undefined=>typeof value==='string' && value.trim() && !/[\u0000-\u001f\u007f]/.test(value)?value.slice(0,limit):undefined
const amount=(value:unknown):number|undefined=>typeof value==='number' && Number.isFinite(value) && value>=0?value:undefined
/** An answer that is not understood is an error, never an empty list of machines. */
export function connectorInfo(output:string):ConnectorInfo {
  let parsed:Record<string,unknown>|null=null
  try{parsed=record(JSON.parse(output))}catch{/* Refused below. */}
  if(!parsed || !Array.isArray(parsed.machines))throw Error('The connector gave no readable answer.')
  const machines:LoadMachine[]=[]
  for(const item of parsed.machines.slice(0,64)) {
    const machine=record(item),id=text(machine?.id),state=machine?.state
    if(!machine || !id || !/^[\w.-]+$/.test(id) || machines.some(other=>other.id===id))continue
    if(state!=='ready' && state!=='starting' && state!=='silent' && state!=='gone')continue
    const places=Math.min(1024,Math.floor(amount(machine.places) ?? 0)),perHour=amount(machine.perHour)
    machines.push({id,name:text(machine.name) ?? id,state,places,free:state==='ready'?Math.min(places,Math.floor(amount(machine.free) ?? 0)):0,...(perHour===undefined?{}:{perHour})})
  }
  const unit=text(parsed.unit,20)
  return {name:text(parsed.name) ?? 'connector',...(unit?{unit}:{}),left:amount(parsed.left) ?? null,machines}
}
export function programConnector(program:string,env:NodeJS.ProcessEnv,timeout=10_000):Connector {
  return {program,info:()=>new Promise((resolve,reject)=>{
    execFile(program,['info'],{timeout,killSignal:'SIGKILL',maxBuffer:256*1024,env},(error,stdout)=>{
      if(error)return reject(Error(error.killed?'The connector did not answer in time.':error.code==='ENOENT'||(error.code as unknown)==='EACCES'?'The connector program cannot be started.':'The connector failed.'))
      try{resolve(connectorInfo(stdout))}catch(failure){reject(failure)}
    })
  })}
}

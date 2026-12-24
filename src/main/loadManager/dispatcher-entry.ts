// Entry of the Electron utility process that holds the queue of heavy commands. A crash here never stops a command:
// the main process starts it again and it reads back what already runs.
import {execFile} from 'node:child_process'
import type {LoadView} from '../../shared/loadManager'
import {programConnector} from './connector'
import {Dispatcher,signalAlive,signalStop,type DispatcherState} from './dispatcher'
import {CoreMeter,fastCores,readFreeDisk,readMemory,readProcesses} from './macReading'
import {loadProject} from './project'

export interface DispatcherStart {kind:'start';dir:string;path:string;usual:string[];state:DispatcherState}
export type ToDispatcher=DispatcherStart|{kind:'state';state:DispatcherState}|{kind:'ping';nonce:number}|{kind:'folder';nonce:number;job:string}|{kind:'stop'}
export type FromDispatcher={kind:'ready'}|{kind:'failed';error:string}|{kind:'view';view:LoadView}|{kind:'pong';nonce:number;listening:boolean}|{kind:'folder';nonce:number;folder:string|null}
export interface DispatcherPort {post(message:FromDispatcher):void;exit(code:number):void}

const root=(cwd:string):Promise<string|null>=>new Promise(resolve=>execFile('/usr/bin/git',['-C',cwd,'rev-parse','--show-toplevel'],{timeout:4000},(error,stdout)=>resolve(error?null:stdout.trim() || null)))
/** Answers the main process. The port is an argument so that tests run it in a plain process. */
export function serveDispatcher(port:DispatcherPort):(message:ToDispatcher)=>void {
  let dispatcher:Dispatcher|null=null
  return message=>{
    if(message.kind==='start' && !dispatcher) {
      const meter=new CoreMeter()
      let fast=0
      void fastCores().then(count=>{fast=count})
      const env={...process.env,PATH:message.path}
      const current=dispatcher=new Dispatcher({
        dir:message.dir,usual:new Set(message.usual),view:view=>port.post({kind:'view',view}),
        connector:program=>programConnector(program,env),
        readings:{processes:readProcesses,memory:readMemory,disk:readFreeDisk,cores:now=>meter.sample(now,fast),project:loadProject,root,alive:signalAlive,stop:signalStop}
      })
      current.start(message.state).then(()=>port.post({kind:'ready'}),error=>port.post({kind:'failed',error:String(error?.message ?? error).slice(0,200)}))
    } else if(message.kind==='state')dispatcher?.set(message.state)
    else if(message.kind==='ping')port.post({kind:'pong',nonce:message.nonce,listening:!dispatcher || dispatcher.listening})
    else if(message.kind==='folder')port.post({kind:'folder',nonce:message.nonce,folder:dispatcher?.folder(message.job) ?? null})
    else if(message.kind==='stop'){dispatcher?.stop();port.exit(0)}
  }
}
interface ParentPort {postMessage(message:unknown):void;on(event:'message',listener:(event:{data:unknown})=>void):void}
const parent=(process as unknown as {parentPort?:ParentPort}).parentPort
if(parent) {
  const receive=serveDispatcher({post:message=>parent.postMessage(message),exit:code=>process.exit(code)})
  parent.on('message',event=>receive(event.data as ToDispatcher))
  // Apex was killed: a queue without it would keep the socket and hide the one of the next Apex.
  const main=process.ppid
  setInterval(()=>{if(process.ppid!==main)process.exit(0)},2000).unref()
}

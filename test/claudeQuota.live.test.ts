import {readFileSync,writeFileSync,mkdtempSync,rmSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {expect,it} from 'vitest'
import {ClaudeProcess} from '../src/main/claudeProcess'
import {childEnv,claudeBin} from '../src/main/env'
import type {Account} from '../src/shared/types'

it.skipIf(process.env.APEX_READ_CLAUDE_QUOTAS!=='1')('reads current subscription quota windows through the official native client without a model turn',async()=>{
  const bin=await claudeBin();if(!bin)throw Error('Official Claude client unavailable.')
  const data=JSON.parse(readFileSync(resolve('data/state.json'),'utf8')),accounts=(data.accounts as Account[]).filter(account=>(!account.provider || account.provider==='claude') && account.loggedIn)
  const root=mkdtempSync(join(tmpdir(),'apex-quota-read-')),results:any[]=[]
  try{for(const account of accounts){
    const proc=new ClaudeProcess({bin,cwd:root,env:{...await childEnv(account.configDir),BROWSER:'/usr/bin/true'},sessionId:randomUUID(),resume:false,noPersist:true,mode:'plan',settings:{disableAllHooks:true,fastMode:false}})
    try{
      proc.start();const init=await proc.request('initialize',{},20000),identity=init.account as {email?:string}|undefined
      if(account.email && identity?.email?.toLowerCase()!==account.email.toLowerCase())throw Error('Native account identity could not be confirmed.')
      const response=await proc.request('get_usage',{skip_behaviors:true},25000),limits=response.rate_limits as Record<string,any>|undefined
      expect(limits && typeof limits==='object').toBe(true)
      const window=(key:string)=>!Object.hasOwn(limits!,key)?{present:false}:limits![key]===null?{present:true,value:null}:{present:true,value:{utilization:typeof limits![key]?.utilization==='number'?limits![key].utilization:null,resets_at:typeof limits![key]?.resets_at==='string'?limits![key].resets_at:null}}
      results.push({label:account.label,checkedAt:new Date().toISOString(),fiveHour:window('five_hour'),sevenDay:window('seven_day')})
    }finally{await proc.stop(500)}
  }
  writeFileSync(resolve('audit/2026-10-16/sidebar-footer-0.5.43/native-usage.json'),JSON.stringify({modelTurns:0,activeStateEdited:false,results},null,2))
  console.log(JSON.stringify({modelTurns:0,results},null,2))
  }finally{rmSync(root,{recursive:true,force:true})}
},160000)

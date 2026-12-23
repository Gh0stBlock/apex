// The user's own launchd jobs, read-only, so the routines panel lists everything that starts by itself on this Mac.
import {execFile} from 'node:child_process'
import {readdir} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {promisify} from 'node:util'
import type {ServiceView} from '../shared/localRoutines'

const run=promisify(execFile)
interface Calendar {Hour?:number;Minute?:number;Weekday?:number}
interface Job {Label?:unknown;Program?:unknown;ProgramArguments?:unknown;KeepAlive?:unknown;StartInterval?:unknown;StartCalendarInterval?:Calendar|Calendar[]}
const two=(value=0)=>String(value).padStart(2,'0')

export function launchdSchedule(job:Job,english:boolean):string {
  if(job.KeepAlive)return english?'Always on':'Toujours actif'
  const parts:string[]=[]
  if(typeof job.StartInterval==='number') {
    const seconds=job.StartInterval,[count,unit]=seconds<60?[seconds,'s']:seconds<3600?[Math.round(seconds/60),'min']:[Math.round(seconds/360)/10,'h']
    parts.push(english?`Every ${count} ${unit}`:`Toutes les ${count} ${unit}`)
  }
  const calendar=job.StartCalendarInterval===undefined?[]:[job.StartCalendarInterval].flat()
  if(calendar.length && calendar.every(item=>item.Hour===undefined))parts.push(calendar.length===1?(english?`Every hour at :${two(calendar[0].Minute)}`:`Toutes les heures à :${two(calendar[0].Minute)}`):english?`${calendar.length} times an hour`:`${calendar.length} fois par heure`)
  else if(calendar.length) {
    const day=(value:number)=>new Intl.DateTimeFormat(english?'en-GB':'fr-FR',{weekday:'short'}).format(new Date(2026,0,4+value%7))
    parts.push(calendar.map(item=>`${item.Weekday===undefined?'':`${day(item.Weekday)} `}${item.Hour===undefined?'*':two(item.Hour)}:${two(item.Minute)}`).join(', '))
  }
  return parts.join(' + ') || (english?'At login':'À l’ouverture de session')
}

/** Label, schedule and state only: a job file can hold secrets in its environment, which never leave this function. */
export async function launchdJobs(english:boolean,home=homedir()):Promise<ServiceView[]> {
  const folder=join(home,'Library','LaunchAgents')
  const files=(await readdir(folder).catch(():string[]=>[])).filter(name=>name.endsWith('.plist')).slice(0,200)
  if(!files.length)return []
  const list=await run('/bin/launchctl',['list'],{timeout:5000}).then(({stdout})=>stdout,()=>undefined)
  const states=new Map((list ?? '').split('\n').map(line=>line.split('\t')).filter(row=>row.length===3).map(([pid,code,label])=>[label,{pid,code}]))
  const jobs=await Promise.all(files.map(async(file):Promise<ServiceView|undefined>=>{
    let job:Job
    try {job=JSON.parse((await run('/usr/bin/plutil',['-convert','json','-o','-',join(folder,file)],{timeout:5000})).stdout) as Job} catch {return undefined}
    const command=[job.Program,...(Array.isArray(job.ProgramArguments)?job.ProgramArguments:[])].filter((item):item is string=>typeof item==='string')
    // Updaters of other apps are not the user's own jobs.
    if(typeof job.Label!=='string' || !command.some(item=>item.includes(`${home}/`) && !item.includes(`${home}/Library/`)))return undefined
    const state=states.get(job.Label),failed=!!state && state.pid==='-' && state.code!=='0'
    return {label:job.Label,when:launchdSchedule(job,english),health:!list?'new':!state?'off':state.pid!=='-'?'running':failed?'bad':'ok',...(failed?{note:english?`Last exit code ${state.code}`:`Dernier code de sortie : ${state.code}`}:{})}
  }))
  return jobs.filter((job):job is ServiceView=>!!job).sort((a,b)=>a.label.localeCompare(b.label))
}

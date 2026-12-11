import {createReadStream,mkdtempSync,readFileSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {expect,it,vi} from 'vitest'
import {Store,type SessionRecord} from '../src/main/store'
import {Coordination} from '../src/main/coordination'
import {Orchestration} from '../src/main/orchestration'
import {isTempCwd} from '../src/main/catalog'
import {indexTranscript,type TranscriptInfo} from '../src/main/transcripts'
import type {SessionSummary} from '../src/shared/types'
import {coordinationTree} from '../src/shared/coordination'

/** Find a historical append boundary without copying payloads or rewriting the original JSONL. */
async function historicalSize(path:string,cutoff:number):Promise<number|undefined> {
  if(statSync(path).mtimeMs<=cutoff)return undefined
  const input=createReadStream(path,{encoding:'utf8'}),lines=createInterface({input,crlfDelay:Infinity})
  let offset=0
  try {
    for await(const line of lines) {
      let entry:any;try{entry=JSON.parse(line)}catch{offset+=Buffer.byteLength(line)+1;continue}
      if(typeof entry.timestamp==='string' && Date.parse(entry.timestamp)>cutoff)return offset
      offset+=Buffer.byteLength(line)+1
    }
  } finally {lines.close();input.destroy()}
  return undefined
}

/** Opt-in historical replay. Reads real files, but grouping writes go only into a separate fixture Store.
 * Everything specific to a replay comes from the environment, so no real ids or titles live in the repository:
 * APEX_REPLAY_ORGANIZER (organizer conversation id), APEX_REPLAY_EXPECTED (comma-separated worker ids found by
 * hand), APEX_REPLAY_QUERIES ("|"-separated feature queries), optional APEX_REPLAY_SELECT (the query whose top
 * results are grouped, default the first) and APEX_REPLAY_ABSENT (an id that must not be eligible). */
const replay={organizer:process.env.APEX_REPLAY_ORGANIZER ?? '',expected:(process.env.APEX_REPLAY_EXPECTED ?? '').split(',').map(id=>id.trim()).filter(Boolean),
  queries:(process.env.APEX_REPLAY_QUERIES ?? '').split('|').map(query=>query.trim()).filter(Boolean),absent:process.env.APEX_REPLAY_ABSENT}
it.skipIf(!process.env.APEX_ORCHESTRATION_STATE || !process.env.APEX_TRANSCRIPT_INDEX || !replay.organizer || !replay.expected.length || !replay.queries.length)('replays a historical feature organizer without changing the real app or dispatching work',async()=>{
  const realState=process.env.APEX_ORCHESTRATION_STATE!,realIndex=process.env.APEX_TRANSCRIPT_INDEX!
  const before=readFileSync(realState),indexBefore=readFileSync(realIndex)
  const raw=JSON.parse(before.toString()) as {sessions:Record<string,SessionRecord>}
  const transcripts=JSON.parse(indexBefore.toString()) as TranscriptInfo[]
  const native=new Map(transcripts.map(entry=>[entry.id,entry]))
  const organizer=replay.organizer
  // Ground truth: the workers the organizer actually grouped, identified by hand from its reports.
  const expected=replay.expected
  // The organizer's original user prompt arrives a few seconds after creation. No later PR evidence.
  const cutoff=raw.sessions[organizer]?.createdAt!+4000
  expect(Number.isFinite(cutoff)).toBe(true)
  const store=new Store(mkdtempSync(join(tmpdir(),'apex-orchestration-replay-')))
  const base:SessionSummary[]=[],briefs=new Map<string,string>()
  const ids=new Set([...Object.keys(raw.sessions),...native.keys()])
  for(const [id,rec] of Object.entries(raw.sessions)) {
    for(const segment of rec.nativeSegments ?? [])if(segment.provider==='claude')ids.delete(segment.nativeId)
    if(rec.claudeSessionId && rec.claudeSessionId!==id)ids.delete(rec.claudeSessionId)
  }
  for(const id of ids) {
    const rec=raw.sessions[id] ?? {},entry=native.get(rec.claudeSessionId ?? id)
    const createdAt=rec.createdAt ?? entry?.createdAt
    if(rec.deleted || (!rec.createdInRelais && !entry) || !createdAt || createdAt>cutoff!)continue
    const cwd=rec.cwd ?? entry?.cwd ?? ''
    const title=rec.title ?? entry?.customTitle ?? rec.autoTitle ?? entry?.aiTitle ?? rec.firstPrompt ?? entry?.firstPrompt ?? 'Untitled'
    const summary:SessionSummary={id,title,cwd,createdAt,accountId:rec.accountId ?? 'replay',provider:rec.provider ?? 'claude',pinned:rec.pinned ?? false,archived:rec.archived ?? isTempCwd(cwd),source:rec.createdInRelais?'relais':'cli',hasTranscript:!!entry,status:'idle',heldElsewhere:false,lastActivityAt:createdAt,projectId:rec.projectId}
    base.push(summary)
    let recent=''
    if(entry && !summary.archived) {
      const frozen=await indexTranscript(entry.path,entry.id,await historicalSize(entry.path,cutoff))
      recent=frozen.searchText ?? ''
    }
    briefs.set(id,[rec.firstPrompt ?? '',recent].join('\n'))
    // Copy only navigation metadata. No accounts, credentials, provider context or original history writes.
    store.state.sessions[id]={createdInRelais:true,accountId:summary.accountId!,title:summary.title,cwd:summary.cwd,pinned:summary.pinned,archived:summary.archived,projectId:summary.projectId,coordinatorId:rec.coordinatorId,coordinatorDismissed:rec.coordinatorDismissed}
  }
  store.state.accounts=[...new Set(base.map(summary=>summary.accountId!))].map(id=>({id,label:'Replay',letter:'R',color:'#777',kind:'cli' as const,configDir:null,loggedIn:true}))
  let coordination!:Coordination
  const summaries=()=>{
    const list=base.map(summary=>({...summary,pinned:store.session(summary.id).pinned ?? summary.pinned}))
    const links=coordination.links(list)
    return list.map(summary=>({...summary,coordinatorId:links.get(summary.id)}))
  }
  coordination=new Coordination({store,origins:{owner:()=>undefined,refresh:async()=>false},summaries,exists:id=>base.some(summary=>summary.id===id),changed:()=>{}})
  const start=vi.fn(async()=>{throw new Error('A replay must never dispatch a worker')})
  const snapshot=vi.fn(async()=>{throw new Error('No native thread hydration during discovery')})
  const service=new Orchestration({store,summaries,searchText:id=>briefs.get(id) ?? '',start,snapshot,place:(id,parent)=>coordination.place(id,parent),changed:()=>{}})
  const found=new Set<string>()
  let selected:string[]=[]
  const queries=replay.queries
  for(const query of queries) {
    const results=service.search(organizer,query).conversations
    for(const result of results)found.add(result.id)
    // Pick the top results of the task terms named in the original request, rather than using the ground-truth ids as input.
    if(query===(process.env.APEX_REPLAY_SELECT ?? replay.queries[0]))selected=results.slice(0,expected.length).map(row=>row.id)
    console.log(JSON.stringify({query,returned:results.length,top:results.slice(0,5).map(row=>({id:row.id.slice(0,8),title:row.title,score:row.score}))}))
  }
  const missing=expected.filter(id=>!found.has(id))
  console.log(JSON.stringify({organizer,asOf:new Date(cutoff).toISOString(),eligibleConversations:base.length,expected:expected.map(id=>({id:id.slice(0,8),title:base.find(row=>row.id===id)?.title})),missing:missing.map(id=>id.slice(0,8))}))
  expect(missing,'The real feature worker must be discoverable before its PR exists').toEqual([])
  expect(selected.slice().sort(),'The strongest results of the actual task terms must be the historical workers').toEqual(expected.slice().sort())
  const grouped=service.group(organizer,selected)
  expect(grouped.results.every(row=>row.state==='grouped' || row.state==='already_grouped')).toBe(true)
  expect(coordinationTree(summaries()).children.get(organizer)?.map(row=>row.id).sort()).toEqual(expected.slice().sort())
  if(replay.absent)expect(summaries().find(row=>row.id===replay.absent)).toBeUndefined()
  expect(start).not.toHaveBeenCalled();expect(snapshot).not.toHaveBeenCalled()
  store.flush()
  expect(store.file).not.toBe(realState)
  const restored=new Store(store.dir)
  const restoredRows=base.map(row=>({...row,coordinatorId:restored.session(row.id).coordinatorId,pinned:restored.session(row.id).pinned ?? row.pinned}))
  expect(coordinationTree(restoredRows).children.get(organizer)?.map(row=>row.id).sort()).toEqual(expected.slice().sort())
  expect(restored.state.prefs.expandedOrganizers).toContain(organizer)
  console.log(JSON.stringify({group:coordinationTree(restoredRows).children.get(organizer)?.map(row=>row.title),dispatches:start.mock.calls.length,liveStateChangedConcurrently:!readFileSync(realState).equals(before)}))
},120000)

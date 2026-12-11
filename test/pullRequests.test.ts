import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {PullRequests, verifiedPullRequest} from '../src/main/pullRequests'
import {MAX_SNAPSHOT_BATCH, snapshotsById} from '../src/main/snapshotBatch'
import {MAX_PR_REFERENCES, itemReferenceTexts, pullRequestIndicator, pullRequestRef, pullRequestUrls, transcriptReferenceTexts} from '../src/shared/pullRequests'

const url='https://github.com/example-org/web-app/pull/243'
const ref=pullRequestRef(url)!
const reply=(overrides:Record<string,unknown>={})=>({html_url:url,number:243,state:'closed',draft:false,merged_at:'2026-10-16T12:00:00Z',base:{ref:'dev'},head:{ref:'feature/banner'},...overrides})
const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true})})

describe('Verified PR indicators',()=>{
  it('normalizes canonical links, deduplicates them and never guesses shorthand or foreign hosts',()=>{
    expect(pullRequestRef(url+'/files#diff-a')).toEqual(ref)
    expect(pullRequestUrls(`Review (${url}). Again: [PR](${url}/files). #244 is not linked.`)).toEqual([url])
    expect(pullRequestUrls(`**${url}**`)).toEqual([url])
    for(const value of ['http://github.com/o/r/pull/1','https://github.com.evil.test/o/r/pull/1','https://user@github.com/o/r/pull/1','https://github.com/o/../pull/1','https://github.com/o/r/pull/0',url+'.patch',url+'/unknown',url+'abc']) expect(pullRequestRef(value),value).toBeUndefined()
    expect(pullRequestUrls(`${url}abc ${url}.patch ${url}/unknown`)).toEqual([])
    expect(pullRequestUrls(Array.from({length:20},(_,i)=>`https://github.com/o/r/pull/${i+1}`).join('\n'))).toHaveLength(MAX_PR_REFERENCES)
  })
  it('extracts visible references from Claude, Codex and journal formats, excluding reasoning and inputs',()=>{
    expect(transcriptReferenceTexts({type:'assistant',message:{content:[{type:'text',text:url},{type:'thinking',thinking:url},{type:'tool_use',input:{url}}]}})).toEqual([url])
    expect(transcriptReferenceTexts({type:'user',message:{content:[{type:'tool_result',content:[{type:'text',text:url}]}]}})).toEqual([url])
    expect(transcriptReferenceTexts({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:url}]}})).toEqual([url])
    expect(transcriptReferenceTexts({type:'response_item',payload:{type:'message',role:'developer',content:[{type:'input_text',text:url}]}})).toEqual([])
    expect(transcriptReferenceTexts([{kind:'text',id:'a',text:url},{kind:'thinking',text:url}])).toEqual([url])
    expect(itemReferenceTexts([{kind:'tool',id:'a',name:'Bash',input:{command:url},result:url,done:true}])).toEqual([url])
  })
  it('distinguishes merged-to-dev, closed-unmerged, draft and open from provider data',()=>{
    expect(verifiedPullRequest(ref,reply(),100)).toMatchObject({state:'merged',base:'dev',head:'feature/banner',checkedAt:100})
    expect(verifiedPullRequest(ref,reply({merged_at:null}),100).state).toBe('closed')
    expect(verifiedPullRequest(ref,reply({state:'open',merged_at:null,draft:true}),100).state).toBe('draft')
    expect(verifiedPullRequest(ref,reply({state:'open',merged_at:null}),100).state).toBe('open')
    for(const value of [reply({html_url:url+'0'}),reply({number:244}),reply({merged_at:undefined}),reply({state:'open'}),reply({base:{ref:'dev\nspoof'}})]) expect(()=>verifiedPullRequest(ref,value,100)).toThrow()
  })
  it('shows mixed or unknown rather than treating one merged PR as a completed conversation',()=>{
    const merged=verifiedPullRequest(ref,reply(),100), open={...merged,number:244,state:'open' as const}
    expect(pullRequestIndicator({pullRequests:[merged,open],unavailable:0})).toBe('mixed')
    expect(pullRequestIndicator({pullRequests:[merged],unavailable:1})).toBe('unknown')
    expect(pullRequestIndicator({pullRequests:[{...merged,stale:true}],unavailable:0})).toBe('unknown')
    expect(pullRequestIndicator({pullRequests:[merged],unavailable:0})).toBe('merged')
  })
  it('batches group reads by repository and shares confirmed merges across groups',async()=>{
    const readBatch=vi.fn(async(refs:(typeof ref)[])=>new Map(refs.map(r=>[r.number,reply({number:r.number,html_url:r.url})])))
    const service=new PullRequests({source:()=>undefined,readBatch})
    const urls=Array.from({length:20},(_,i)=>'https://github.com/team/repo/pull/'+(i+1))
    const [first,second]=await Promise.all([service.groupStates(urls),service.groupStates(urls)])
    expect(first).toEqual(second)
    expect(first.filter(pr=>'state' in pr && pr.state==='merged')).toHaveLength(20)
    await service.groupStates(urls)
    expect(readBatch).toHaveBeenCalledTimes(1)
  })
  it('coalesces simultaneous checks across conversations and refreshes after a minute',async()=>{
    let now=100, data=reply()
    const read=vi.fn(async()=>data)
    const service=new PullRequests({source:()=>({paths:[],texts:[url]}),read,now:()=>now})
    const result=await Promise.all([service.get('a'),service.get('b'),service.get('a')])
    expect(read).toHaveBeenCalledTimes(1)
    expect(result[0].pullRequests[0].state).toBe('merged')
    data=reply({merged_at:null});now+=60001
    expect((await service.get('a')).pullRequests[0].state).toBe('closed')
    expect(read).toHaveBeenCalledTimes(2)
  })
  it('never presents a failed verification as a fresh merged state, and recovers',async()=>{
    let now=100, fail=false
    const read=vi.fn(async()=>{if(fail)throw Error('offline');return reply()})
    const service=new PullRequests({source:()=>({paths:[],texts:[url]}),read,now:()=>now})
    await service.get('a');fail=true;now+=60001
    const stale=await service.get('a')
    expect(stale.pullRequests[0]).toMatchObject({stale:true,checkedAt:100})
    expect(pullRequestIndicator(stale)).toBe('unknown')
    await service.get('a');expect(read).toHaveBeenCalledTimes(2)
    fail=false;now+=60001
    expect((await service.get('a')).pullRequests[0].stale).toBeUndefined()
    const missing=new PullRequests({source:()=>({paths:[],texts:[url]}),read:async()=>{throw Error('404')}})
    expect(await missing.get('a')).toEqual({pullRequests:[],unavailable:1})
  })
  it('bounds GitHub concurrency and only sends verified repo/number identities to its reader',async()=>{
    let active=0,peak=0
    const read=vi.fn(async(pr:typeof ref)=>{
      active++;peak=Math.max(peak,active)
      await new Promise(resolve=>setTimeout(resolve,5));active--
      return reply({html_url:pr.url,number:pr.number})
    })
    const service=new PullRequests({source:()=>({paths:[],texts:Array.from({length:8},(_,i)=>`https://github.com/o/r/pull/${i+1}`)}),read})
    expect((await service.get('a')).pullRequests).toHaveLength(8)
    expect(peak).toBe(3)
    expect(read.mock.calls.every(([pr])=>pr.repository==='o/r')).toBe(true)
  })
  it('reads bounded native/journal data, notices local changes and incorporates live output',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-prs-'));dirs.push(dir)
    const path=join(dir,'transcript.jsonl')
    writeFileSync(path,JSON.stringify({type:'assistant',message:{content:[{type:'text',text:url}]}})+'\n')
    const read=vi.fn(async(pr:typeof ref)=>reply({html_url:pr.url,number:pr.number}))
    const service=new PullRequests({source:(id)=>id==='missing'?undefined:{paths:[path],texts:[]},read})
    expect((await service.get('a')).pullRequests[0].number).toBe(243)
    const other='https://github.com/example-org/web-app/pull/244'
    writeFileSync(path,JSON.stringify([{kind:'text',id:'b',text:other}])+'\n')
    expect((await service.get('a')).pullRequests[0].number).toBe(244)
    service.observe('a',[url])
    expect((await service.get('a')).pullRequests.map(pr=>pr.number)).toEqual([243,244])
    service.forget('a')
    expect((await service.get('a')).pullRequests).toHaveLength(1)
    await expect(service.get('missing')).rejects.toThrow('Conversation introuvable')
  })
  it('ignores PR-like URLs buried in the unread middle of a large transcript',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-pr-bounds-'));dirs.push(dir)
    const path=join(dir,'large.jsonl')
    const padding=(n:number)=>JSON.stringify({type:'assistant',message:{content:'x'.repeat(n)}})+'\n'
    writeFileSync(path,padding(70_000)+JSON.stringify({type:'assistant',message:{content:url}})+'\n'+padding(300_000))
    const read=vi.fn()
    const service=new PullRequests({source:()=>({paths:[path],texts:[]}),read})
    expect(await service.get('a')).toEqual({pullRequests:[],unavailable:0})
    expect(read).not.toHaveBeenCalled()
  })
})

describe('Batched sidebar badge reads',()=>{
  it('answers every requested id once, isolates a failed read as null and rejects malformed batches',async()=>{
    const read=vi.fn(async(id:string)=>{if(id==='gone')throw new Error('Conversation introuvable');return {id}})
    expect(await snapshotsById([],read)).toEqual([])
    expect(await snapshotsById(['a','gone','a','b'],read)).toEqual([['a',{id:'a'}],['gone',null],['b',{id:'b'}]])
    expect(read).toHaveBeenCalledTimes(3)
    for(const bad of [undefined,'a',[1],[''],['x'.repeat(257)],Array.from({length:MAX_SNAPSHOT_BATCH+1},(_,i)=>`id-${i}`)])await expect(snapshotsById(bad,read)).rejects.toThrow('Conversations invalides')
    expect(read).toHaveBeenCalledTimes(3)
  })
})

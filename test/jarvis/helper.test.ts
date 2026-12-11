// apex-voice process owner: framing with split chunks, oversize and malformed lines, validation,
// reply timeouts, restart backoff, crash limit, EPIPE safety, kill on stop (spec 6.3, 13).
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import type {ChildProcessWithoutNullStreams} from 'node:child_process'
import {describe,expect,it,vi} from 'vitest'
import {VoiceHelper,helperEnv} from '../../src/main/jarvis/helper'
import type {HelperEvent} from '../../src/shared/jarvis/protocol'

function harness() {
  let now=0
  const timers:{fn:()=>void;at:number;id:number}[]=[];let next=1
  const fake={setTimeout:(fn:()=>void,ms:number)=>{const id=next++;timers.push({fn,at:now+ms,id});return id},clearTimeout:(id:unknown)=>{const i=timers.findIndex(t=>t.id===id);if(i>=0)timers.splice(i,1)},now:()=>now}
  const advance=(ms:number)=>{const end=now+ms;for(;;){const due=timers.filter(t=>t.at<=end).sort((a,b)=>a.at-b.at)[0];if(!due)break;now=due.at;timers.splice(timers.indexOf(due),1);due.fn()};now=end}
  const children:(EventEmitter&{stdout:PassThrough;stdin:PassThrough;stderr:PassThrough;kill:ReturnType<typeof vi.fn>;exitCode:number|null;signalCode:string|null;written:string[]})[]=[]
  const spawn=vi.fn((_file:string,_args:string[],_options:{env:NodeJS.ProcessEnv})=>{
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough(),stderr:new PassThrough(),kill:vi.fn(),exitCode:null,signalCode:null,written:[] as string[]})
    child.stdin.on('data',chunk=>child.written.push(String(chunk)))
    children.push(child)
    return child as unknown as ChildProcessWithoutNullStreams
  })
  const events:HelperEvent[]=[]
  const crashed=vi.fn()
  const helper=new VoiceHelper(()=>'/Apex.app/Contents/MacOS/apex-voice',{event:e=>events.push(e),crashed},spawn,fake)
  return {helper,spawn,children,events,crashed,advance}
}
const start={type:'start' as const,engine:'parakeet' as const,locale:'fr-FR' as const,pauseDuringCalls:true,modelsDir:'/m'}

describe('Jarvis voice helper process',()=>{
  it('spawns --serve with a minimal environment and sends start',async()=>{
    const h=harness()
    h.helper.start(start)
    expect(h.spawn.mock.calls[0][1]).toEqual(['--serve'])
    const env=h.spawn.mock.calls[0][2].env
    expect(Object.keys(env).sort()).toEqual(['HOME','LANG','PATH','TMPDIR'])
    for(const key of ['HF_TOKEN','https_proxy','REGISTRY_URL','MODEL_REGISTRY_URL'])expect(env).not.toHaveProperty(key)
    expect(helperEnv()).not.toHaveProperty('HF_TOKEN')
    await new Promise(resolve=>setImmediate(resolve))
    expect(JSON.parse(h.children[0].written.join('').trim())).toEqual(start)
  })
  it('frames split chunks, ignores malformed, unknown and oversized lines',()=>{
    const h=harness();h.helper.start(start)
    const out=h.children[0].stdout
    out.write('{"type":"listening",');out.write('"on":true}\n{"type":"nope"}\nnot json\n')
    out.write('{"type":"utterance","id":"1","text":"x","startedAt":2,"endedAt":1,"echo":false}\n')
    out.write('a'.repeat(70_000))
    out.write('\n{"type":"micBusy","busy":true,"apps":["FaceTime"]}\n')
    expect(h.events).toEqual([{type:'listening',on:true},{type:'micBusy',busy:true,apps:['FaceTime']}])
  })
  it('restarts after 1, 5 and 30 s, then gives up after more than 3 crashes in 2 minutes',()=>{
    const h=harness();h.helper.start(start)
    for(let crash=0;crash<3;crash++) {
      h.children.at(-1)!.emit('exit',1,null)
      expect(h.crashed).toHaveBeenLastCalledWith(true)
      const before=h.children.length
      h.advance([1000,5000,30000][crash]-1);expect(h.children.length).toBe(before)
      h.advance(1);expect(h.children.length).toBe(before+1)
    }
    h.children.at(-1)!.emit('exit',1,null)
    expect(h.crashed).toHaveBeenLastCalledWith(false)
    h.advance(60_000)
    expect(h.children).toHaveLength(4)
  })
  it('never restarts after stop and kills the process (microphone released)',()=>{
    const h=harness();h.helper.start(start)
    const child=h.children[0]
    h.helper.stop()
    expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    child.emit('exit',null,'SIGTERM')
    h.advance(60_000)
    expect(h.children).toHaveLength(1)
    expect(h.crashed).not.toHaveBeenCalled()
  })
  it('an EPIPE on stdin never throws into the main process',()=>{
    const h=harness();h.helper.start(start)
    expect(()=>h.children[0].stdin.emit('error',Object.assign(new Error('write EPIPE'),{code:'EPIPE'}))).not.toThrow()
    expect(()=>h.children[0].stdout.emit('error',new Error('x'))).not.toThrow()
  })
  it('a summary resolves with its reply, or null after 4 s, or null when the helper stops',async()=>{
    const h=harness();h.helper.start(start)
    const reply=h.helper.request({type:'summarize',id:'s1',text:'x'},4000)
    h.children[0].stdout.write('{"type":"summary","id":"s1","text":"Tout est vert."}\n')
    expect(await reply).toEqual({type:'summary',id:'s1',text:'Tout est vert.'})
    const late=h.helper.request({type:'summarize',id:'s2',text:'x'},4000)
    h.advance(4001)
    expect(await late).toBeNull()
    const cut=h.helper.request({type:'summarize',id:'s3',text:'x'},4000)
    h.helper.stop()
    expect(await cut).toBeNull()
  })
  it('stderr is drained and never surfaces as an event',()=>{
    const h=harness();h.helper.start(start)
    h.children[0].stderr.write('diagnostic\n')
    expect(h.events).toEqual([])
  })
})

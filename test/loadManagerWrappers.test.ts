// The real wrappers and the real client, against a real socket. They only exist on macOS.
import {spawn,type ChildProcess} from 'node:child_process'
import {existsSync,readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {getPriority} from 'node:os'
import {join} from 'node:path'
import {afterEach,beforeEach,describe,expect,it} from 'vitest'
import type {Dispatcher} from '../src/main/loadManager/dispatcher'
import {loadSocket,writeWrappers} from '../src/main/loadManager/wrappers'
import {ALLOWED,fakeConnector,folder,machine,program,queue,readings,state,until} from './loadManagerFixtures'

type Run={child:ChildProcess;out:string;err:string;code:number|null;signal:string|null;done:Promise<number|null>}
/** This Mac may lower the tests themselves while they run: read it each time. */
const low=(more=10):number=>Math.min(20,getPriority()+more)
let place:ReturnType<typeof folder>,open:Dispatcher[]=[],runs:Run[]=[]
const real=():string=>`${place.tools}:/usr/bin:/bin`
/** `forge test`, whose real program is a small script of the test. */
function run(tool:string,args:string[],env:Record<string,string>={},cwd=place.project):Run {
  const child=spawn(join(place.dir,'bin',tool),args,{cwd,env:{PATH:`${place.dir}/bin:${real()}`,HOME:'/var/empty',...env},stdio:['pipe','pipe','pipe']})
  const made:Run={child,out:'',err:'',code:null,signal:null,done:Promise.resolve(null)}
  child.stdout!.on('data',data=>made.out+=data);child.stderr!.on('data',data=>made.err+=data)
  made.done=new Promise(resolve=>child.on('close',(code,signal)=>{made.code=code;made.signal=signal;resolve(code)}))
  runs.push(made)
  return made
}
const start=async(...args:Parameters<typeof queue>):ReturnType<typeof queue>=>{const made=await queue(...args);open.push(made.dispatcher);return made}
const log=():string[]=>existsSync(join(place.dir,'runs'))?readFileSync(join(place.dir,'runs'),'utf8').trim().split('\n'):[]

describe.skipIf(process.platform!=='darwin')('wrappers',()=>{
  beforeEach(()=>{
    place=folder()
    program(join(place.tools,'forge'),`#!/bin/sh
printf '%s|' "$@"; echo "threads=$FOUNDRY_THREADS job=\${APEX_JOB:+yes} nice=$(echo $(ps -o nice= -p $$))"
case "$*" in *--wait*) while [ ! -e '${place.project}/go' ]; do sleep 0.05; done ;; esac
case "$*" in *--read*) cat ;; esac
case "$*" in *--nested*) forge build ;; esac
case "$*" in *--fail*) exit 7 ;; esac
`)
    writeWrappers(place.dir,real())
  })
  afterEach(async()=>{
    for(const made of runs)made.child.kill('SIGKILL')
    for(const dispatcher of open)dispatcher.stop()
    open=[];runs=[];place.clean()
  })

  it('writes a wrapper only for the tools the user has, and removes the others',()=>{
    expect(writeWrappers(place.dir,place.tools)).toEqual(['forge'])
    expect(readdirSync(join(place.dir,'bin')).sort()).toEqual(['apex-remote','forge'])
    program(join(place.tools,'cargo'),'#!/bin/sh\n')
    expect(writeWrappers(place.dir,`${place.dir}/bin:${place.tools}`)).toEqual(['forge','cargo'])
    expect(readdirSync(join(place.dir,'bin')).sort()).toEqual(['apex-remote','cargo','forge'])
  })

  it('keeps arguments, input, output and exit code, and gives the number of cores and the low priority',async()=>{
    const {view}=await start(place.dir)
    const made=run('forge',['test','--read','--fail','two words','','50%','a\nb','é"$x`'])
    made.child.stdin!.end('from stdin')
    expect(await made.done).toBe(7)
    expect(made.out).toBe(`test|--read|--fail|two words||50%|a\nb|é"$x\`|threads=4 job=yes nice=${low()}\nfrom stdin`)
    expect(made.err).toBe('')
    // Its result belongs to its conversation: the queue only knows that it ended.
    await until(()=>view().finished.length===1)
    expect(view().finished[0]).toMatchObject({end:'unseen',exit:null,place:'mac',kind:'solidity',project:'project'})
  })

  it('starts at once what is not heavy, what is already in a job, and everything when off',async()=>{
    await start(place.dir,{readings:readings({cores:()=>({busy:10})})})
    const light=run('forge',['--version']),inside=run('forge',['build'],{APEX_JOB:'x'})
    expect(await light.done).toBe(0);expect(await inside.done).toBe(0)
    writeFileSync(join(place.dir,'off'),'')
    const off=run('forge',['build'])
    expect(await off.done).toBe(0);expect(off.out).toContain(`job= nice=${low(0)}`)
  })

  it('says once why it waits, then starts by itself when there is room',async()=>{
    let busy=10
    await start(place.dir,{readings:readings({cores:()=>({busy})})})
    const made=run('forge',['build'],{APEX_LOAD_TELL_AFTER:'1'})
    await until(()=>made.err)
    expect(made.err).toBe('[apex] Waiting for room (other programs are using this Mac). It starts by itself, do not start it again.\n')
    expect(made.out).toBe('');busy=0
    expect(await made.done).toBe(0)
    expect(made.err.match(/Waiting/g)).toHaveLength(1)
  })

  it('failure review 2: the socket closes before the command runs, and its end is seen by its process',async()=>{
    const {view}=await start(place.dir),made=run('forge',['build','--wait'])
    await until(()=>made.out.includes('threads='))
    await new Promise(resolve=>setTimeout(resolve,400))
    expect(view().jobs).toMatchObject([{state:'running',place:'mac'}])
    made.child.kill('SIGKILL');await made.done
    await until(()=>view().finished.length===1)
    expect(view().jobs).toEqual([])
  })

  it('failure review 4: a heavy command started by another one never waits for its parent',async()=>{
    // One core for our commands: the child would wait for ever if it asked for its own place.
    await start(place.dir,{cores:2,readings:readings({cores:()=>({busy:0})})})
    program(join(place.tools,'forge'),`#!/bin/sh
echo "$1"; [ "$1" != build ] || { unset APEX_JOB; exec '${place.dir}/bin/forge' test; }
`)
    program(join(place.tools,'cargo'),`#!/bin/sh
unset APEX_JOB; PATH='${place.dir}/bin':$PATH; forge build; echo "after $?"
`)
    writeWrappers(place.dir,real())
    const made=run('cargo',['build'])
    expect(await made.done).toBe(0)
    expect(made.out).toBe('build\ntest\nafter 0\n')
  })

  it('failure review 1: a queue that restarts reads the running commands back, and the waiting ones keep their place',async()=>{
    const first=await start(place.dir,{cores:5})
    const running=run('forge',['build','--wait'])
    await until(()=>first.view().jobs.some(job=>job.state==='running'))
    const waiting=run('forge',['build','--wait','second'])
    await until(()=>first.view().jobs.length===2)
    const before=first.view().jobs
    first.dispatcher.stop()
    const second=await start(place.dir,{cores:5})
    expect(second.view().jobs).toMatchObject([{id:before[0].id,state:'running',place:'mac',places:before[0].places}])
    await until(()=>second.view().jobs.length===2)
    expect(second.view().jobs[1]).toMatchObject({id:before[1].id,state:'waiting',since:before[1].since})
    writeFileSync(join(place.project,'go'),'')
    expect(await running.done).toBe(0);expect(await waiting.done).toBe(0)
  })

  it('failure review 3: with nobody to answer, commands run one at a time at the size their project gives, and the queue counts them later',async()=>{
    const env={APEX_LOAD_ALONE_AFTER:'1'}
    const first=run('forge',['build','--wait'],env)
    await until(()=>first.out.includes('nice='))
    const second=run('forge',['build'],env)
    // Nobody read the configuration of the project: a number of threads could win over it.
    expect(first.out).toContain(`threads= job=yes nice=${low()}`)
    await new Promise(resolve=>setTimeout(resolve,2500))
    expect(second.out).toBe('')
    const {view}=await start(place.dir,{cores:3})
    expect(view().jobs).toMatchObject([{state:'running',place:'mac',kind:'solidity'}])
    writeFileSync(join(place.project,'go'),'')
    expect(await first.done).toBe(0);expect(await second.done).toBe(0)
  },15_000)

  it('a queue that accepts and says nothing counts as absent',async()=>{
    const mute=createServer(()=>undefined)
    await new Promise<void>(resolve=>mute.listen(loadSocket(place.dir),resolve))
    const made=run('forge',['build'],{APEX_LOAD_ALONE_AFTER:'1'})
    expect(await made.done).toBe(0)
    mute.close()
  })

  it('runs at once in a sandbox that forbids the socket, and never waits for a lock it cannot take',async()=>{
    await start(place.dir,{readings:readings({cores:()=>({busy:10})})})
    const profile=`(version 1)(allow default)(deny network*)(deny file-write* (subpath "${place.dir}"))`
    const child=spawn('/usr/bin/sandbox-exec',['-p',profile,join(place.dir,'bin','forge'),'build'],{cwd:place.project,env:{PATH:`${place.dir}/bin:${real()}`}})
    let out='';child.stdout.on('data',data=>out+=data)
    expect(await new Promise(resolve=>child.on('close',resolve))).toBe(0)
    expect(out).toContain('build|threads= job=yes')
  })

  it('a waiting command leaves the line when it is killed, and gets its place back when it is asked again',async()=>{
    let busy=10
    const {view}=await start(place.dir,{readings:readings({cores:()=>({busy})})})
    const first=run('forge',['build'],{APEX_CONVERSATION:'c1'})
    await until(()=>view().jobs.length===1)
    const {since}=view().jobs[0]
    first.child.kill('SIGKILL')
    await until(()=>view().jobs.length===0)
    const other=run('forge',['build'],{APEX_CONVERSATION:'c2'})
    await until(()=>view().jobs.length===1)
    const again=run('forge',['build'],{APEX_CONVERSATION:'c1'})
    await until(()=>view().jobs.length===2)
    expect(view().jobs[0]).toMatchObject({conversationId:'c1',since})
    busy=0;await Promise.all([other.done,again.done])
  })

  describe('on a machine',()=>{
    const settings={settings:{...ALLOWED,connector:'fake'}}
    const remote=(plan:string[],machines=[machine()],busy=10):ReturnType<typeof queue>=>start(place.dir,{connector:()=>fakeConnector(place.dir,()=>({name:'fake',left:null,machines}),plan),readings:readings({cores:()=>({busy})})},state(settings))

    it('returns the output and the exit code of the far side',async()=>{
      const {view}=await remote(['ok']),made=run('forge',['test','--fail','--read'])
      made.child.stdin!.end('typed')
      expect(await made.done).toBe(7)
      expect(made.out).toContain('test|--fail|--read|threads=4');expect(made.out).toContain('typed')
      await until(()=>view().finished.length===1)
      expect(view().finished[0]).toMatchObject({end:'seen',exit:7,place:'machine:m1'})
      expect(readdirSync(place.dir).filter(name=>name.endsWith('.result'))).toEqual([])
    })

    it('a full machine gives it back to the queue, another one takes it',async()=>{
      await remote(['full','ok'],[machine(),machine({id:'m2',name:'m2',free:4})])
      const made=run('forge',['build'])
      expect(await made.done).toBe(0)
      expect(log()).toEqual(['m1 full forge build','m2 ok forge build'])
    },15_000)

    it('a folder a machine cannot take stays on this Mac',async()=>{
      const {view}=await remote(['folder'],[machine()],0),made=run('forge',['build'])
      expect(await made.done).toBe(0);expect(log()).toHaveLength(1)
      await until(()=>view().finished.length===1);expect(view().finished[0].place).toBe('mac')
    })

    it('lost after the start: once more when it is safe, and says so',async()=>{
      await remote(['lost','ok'],[machine(),machine({id:'m2',name:'m2',free:4})])
      const made=run('forge',['build'])
      expect(await made.done).toBe(0)
      expect(made.err).toContain('It runs once more, elsewhere.');expect(log()).toEqual(['m1 lost forge build','m2 ok forge build'])
    },15_000)

    it('lost after the start: never run again when twice is not safe, and never shown as a result',async()=>{
      const {view}=await remote(['silent']),made=run('apex-remote',['--','forge','script','x'])
      expect(await made.done).toBe(76)
      expect(made.err).toContain('Not run again: run it again only if twice is harmless.')
      await until(()=>view().finished.length===1)
      expect(view().finished[0]).toMatchObject({end:'unknown',exit:null,kind:'remote'})
    })

    it('passes a stop on to the far side',async()=>{
      await remote(['ok'])
      const made=run('forge',['build','--wait'])
      await until(()=>made.out)
      made.child.kill('SIGTERM')
      expect(await made.done).toBe(143)
    })

    it('the end reaches a queue that restarted meanwhile',async()=>{
      const first=await remote(['ok']),made=run('forge',['build','--wait'])
      await until(()=>made.out)
      first.dispatcher.stop()
      const second=await remote([])
      expect(second.view().jobs).toMatchObject([{state:'running',place:'machine:m1'}])
      writeFileSync(join(place.project,'go'),'')
      expect(await made.done).toBe(0)
      await until(()=>second.view().finished.length===1)
      expect(second.view().finished[0]).toMatchObject({end:'seen',exit:0})
    })

    it('failure review 6: a project not allowed, a key in the arguments or the variables, or a file outside, stay here',async()=>{
      const {view}=await remote(['ok','ok','ok','ok'],[machine()],0)
      const key=run('forge',['test','--private-key','0x1']),outside=run('forge',['test','--root','/etc']),wanted=run('forge',['build'],{APEX_PLACE:'mac'}),named=run('forge',['build','--sizes'],{DEPLOY_KEY:'x'})
      await Promise.all([key.done,outside.done,wanted.done,named.done])
      await until(()=>view().finished.length===4)
      expect(view().finished.map(job=>job.place)).toEqual(['mac','mac','mac','mac']);expect(log()).toEqual([])
    })
  })
})

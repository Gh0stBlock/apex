import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,readdirSync,readFileSync,statSync,symlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {afterAll,describe,expect,test,vi} from 'vitest'
import {alive,LoadRig,pause,removeBundle,until,type Ended,type Line,type RigOptions} from './loadManagerFixture'
import {writeWrappers} from '../src/main/loadManager/wrappers'

// Written from the specification of the Load Manager, not from its code: real wrappers, the real queue in its own
// process, real signals. Only the Mac it reads, the heavy tools and the machines are fake.
vi.setConfig({testTimeout:120_000,maxConcurrency:6})
afterAll(removeBundle)

/** Most cores the commands used together on this Mac, from what they wrote themselves. */
function peak(lines:Line[],cost:(line:Line)=>number=()=>2):number {
  const steps=lines.filter(line=>line.where==='mac').flatMap(line=>line.ev==='start'?[[line.at,cost(line)]]:line.ev==='end'?[[line.at,-cost(line)]]:[])
  let now=0,most=0
  for(const [,change] of steps.sort((a,b)=>a[0]-b[0] || a[1]-b[1])){now+=change;most=Math.max(most,now)}
  return most
}
const LOST_FOR_GOOD='[apex] The machine was lost while this ran. It may have finished there. Files on this Mac were not changed. Not run again: run it again only if twice is harmless.\n'
const clean=(ended:Ended,code=0)=>expect(ended).toMatchObject({code,signal:null,err:''})
/** Machines with eight places, on a project the user allowed. With equal room the first one is taken first. */
const away=(runs:Record<string,string[]>={m1:['ok']}):RigOptions=>({allowed:true,machines:{machines:Object.keys(runs).map(id=>({id,state:'ready' as const,places:8})),runs:runs as never}})
const HERE={APEX_PLACE:'mac'}

function live(name:string,options:RigOptions,run:(it:LoadRig)=>Promise<void>):void {
  test.concurrent(name,async()=>{
    const it=new LoadRig(options)
    try {
      await it.apex()
      if(options.queue===false)await it.queueKill()
      await run(it)
    } catch(error) {
      if(error instanceof Error)error.message+=`\n${it.story()}`
      throw error
    } finally {await it.close()}
  })
}

describe('a command gives the same result as without Apex',()=>{
  live('exit code, both outputs, arguments, folder and input',{},async it=>{
    const folder=join(it.project,'a sub folder é')
    mkdirSync(folder)
    const odd=['','a b','*','"q"',"it's",'$HOME','`id`','line\nbreak\n','%0A','é漢','\\','--x=1 2','-n','\ttab']
    expect(await it.tsc('a',{exit:7,out:'one\ntwo without end',err:'warning\n',ms:50},{args:odd,cwd:folder}).done).toMatchObject({code:7,signal:null,out:'one\ntwo without end',err:'warning\n'})
    const [line]=it.starts('a')
    expect(line.argv.slice(2)).toEqual(odd)
    expect(line.cwd).toBe(folder)
    const big='x'.repeat(3_000_000),piped=await it.tsc('b',{echo:true},{input:big}).done
    expect([piped.code,piped.out.length,piped.out===big,piped.err]).toEqual([0,3_000_000,true,''])
  })
  live('nothing else in its environment, no socket of ours, and no wrapper left in its PATH',{},async it=>{
    const more={SECRET_LOOKING_TOKEN:'t',WITH_LINES:'a\nb',EMPTY:''},given=it.env(more)
    clean(await it.tsc('a',{},{env:more}).done)
    const [line]=it.starts('a')
    const changed=[...new Set([...Object.keys(given),...Object.keys(line.env)])].filter(name=>line.env[name]!==given[name] && !['_','SHLVL','PWD','OLDPWD','__CF_USER_TEXT_ENCODING'].includes(name))
    expect(changed.sort()).toEqual(['APEX_JOB','PATH'])
    expect(line.env.PATH).toBe(given.PATH.split(':').slice(1).join(':'))
    expect(line.sockets).toEqual([])
  })
  live('a signal reaches the command itself, and the engine sees that signal',{},async it=>{
    await Promise.all((['SIGTERM','SIGINT','SIGHUP','SIGKILL'] as const).map(async signal=>{
      const run=it.tsc(signal,{ms:30_000})
      await until('the command starts',()=>it.starts(signal)[0])
      expect(it.starts(signal)[0].pid).toBe(run.pid)
      run.child.kill(signal)
      expect(await run.done).toMatchObject({code:null,signal})
    }))
    clean(await it.tsc('after').done)
  })
  live('a real suite that runs its files one at a time still does, whoever says it',{},async it=>{
    // Four files that share one resource, as a test database.
    const suite=(name:string,config:string):string=>{
      const folder=join(it.root,name)
      mkdirSync(folder);symlinkSync(resolve(__dirname,'../node_modules'),join(folder,'node_modules'))
      writeFileSync(join(folder,'package.json'),'{"type":"module"}');writeFileSync(join(folder,'vitest.config.mjs'),`export default {test:{include:['*.spec.mjs'],${config}}}`)
      for(const file of ['a','b','c','d'])writeFileSync(join(folder,`${file}.spec.mjs`),`import {test} from 'vitest'\nimport {mkdirSync,rmdirSync} from 'node:fs'\ntest('uses the only database',async()=>{mkdirSync('database');try{await new Promise(done=>setTimeout(done,500))}finally{rmdirSync('database')}})\n`)
      return folder
    }
    for(const [name,config,args] of [['files','fileParallelism:false',[]],['workers','maxWorkers:1',[]],['option','',['--maxWorkers=1%']]] as [string,string,string[]][]) {
      const cwd=suite(name,config),ended=await it.start(['node',join(cwd,'node_modules/vitest/vitest.mjs'),'run',...args],{cwd}).done
      expect(ended.code,`${name}: ${ended.out}${ended.err}`).toBe(0)
    }
    await until('all three went through the queue',()=>it.view().finished.length===3)
  })
  live('variables of the user reach light and heavy commands unchanged, whatever their name',{},async it=>{
    const mine=Object.fromEntries(['folder','bin','old','real','tool','job','limit','line','names','child','socket','args','fd','lock','name','text','code','kind'].map(name=>[name,`mine-${name}`])),names=Object.keys(mine)
    const light=await it.start(['node','-e',`console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(names)}.map(name=>[name,process.env[name]]))))`],{env:mine}).done
    expect(JSON.parse(light.out)).toEqual(mine)
    clean(await it.tsc('heavy',{},{env:mine}).done)
    expect(Object.fromEntries(names.map(name=>[name,it.starts('heavy')[0].env[name]]))).toEqual(mine)
  })
  live('the scripts of two Apex in one PATH find the real program',{},async it=>{
    const other=join(it.root,'other')
    writeWrappers(other,it.env().PATH)
    expect(await it.start(['node','-e','console.log("ok")'],{env:{PATH:`${it.dir}/bin:${other}/bin:${it.env().PATH}`}}).done).toMatchObject({code:0,out:'ok\n'})
  })
  live('light commands start at once, with or without a queue',{queue:false},async it=>{
    writeFileSync(join(it.project,'hello.js'),'console.log("hello",process.env.APEX_JOB)')
    expect(await it.start(['node','hello.js']).done).toMatchObject({code:0,out:'hello undefined\n',err:''})
    expect(await it.start(['node','-e','process.exit(3)']).done).toMatchObject({code:3,out:'',err:''})
  })
})

describe('the queue of this Mac',()=>{
  live('twenty commands in the same second never pass together',{},async it=>{
    for(const one of await Promise.all(Array.from({length:20},(_,i)=>it.tsc(`t${i}`,{ms:400}).done)))clean(one)
    expect(it.starts()).toHaveLength(20)
    // Ten cores, two always free, two for each: four together, and the room is really used.
    expect(peak(it.log())).toBe(8)
  })
  live('what others use is not given: one at a time, and a test suite starts smaller',{busy:5},async it=>{
    for(const one of await Promise.all(['a','b','c'].map(name=>it.tsc(name,{ms:300}).done)))clean(one)
    expect(peak(it.log())).toBe(2)
    it.mac({busy:3})
    await until('the reading follows',()=>Math.abs((it.view().mac.busy ?? 0)-3)<0.01)
    clean(await it.vitest('suite').done)
    expect(it.starts('suite')[0].env).toMatchObject({VITEST_MAX_THREADS:'5',VITEST_MAX_FORKS:'5'})
  })
  live('a full Mac starts nothing new, says so once, and goes on by itself',{busy:10,tellAfter:1},async it=>{
    const run=it.tsc('a',{out:'done'})
    await until('the wrapper says that it waits',()=>run.err().includes('\n'))
    await pause(1500)
    expect(it.starts()).toEqual([])
    it.mac({busy:0})
    const ended=await run.done
    expect(ended).toMatchObject({code:0,out:'done'})
    expect(ended.err).toMatch(/^\[apex\] Waiting for room \([^\n]+\)\. It starts by itself, do not start it again\.\n$/)
  })
  live('first come, first served',{},async it=>{
    const runs=[it.vitest('big',{ms:2500})],names=['a','b','c','d','e']
    await until('the first one starts',()=>it.starts('big')[0])
    for(const [i,name] of names.entries()) {
      runs.push(it.tsc(name,{ms:300}))
      await until('it is in the line',()=>it.view().jobs.length>i+1 || it.starts(name)[0])
    }
    for(const run of runs)clean(await run.done)
    expect(it.starts().map(line=>line.name)).toEqual(['big',...names])
  })
  live('a command that waits for its own heavy command never blocks, even when it hides its environment',{busy:6},async it=>{
    clean(await it.tsc('outer',{nested:it.argv('tsc','inner',{ms:50})}).done)
    clean(await it.tsc('outer2',{bare:true,nested:it.argv('tsc','inner2',{ms:50,exit:4})}).done,4)
    expect(it.starts().map(line=>line.name)).toEqual(['outer','inner','outer2','inner2'])
  })
  live('a waiting command that is stopped leaves the line, a process left behind holds nothing',{busy:4},async it=>{
    const holder=it.vitest('holder',{ms:4000})
    await until('the first one starts',()=>it.starts('holder')[0])
    const stopped=([['SIGTERM',143],['SIGINT',130],['SIGKILL',137]] as const).map(([signal,code])=>({signal,code,run:it.vitest(signal)}))
    const last=it.vitest('last',{leaves:true})
    await until('all of them wait',()=>it.waiting()===4)
    for(const {signal,code,run} of stopped) {
      run.child.kill(signal)
      const ended=await run.done
      expect(ended.signal===signal || ended.code===code,`${signal} gave ${ended.code} ${ended.signal}`).toBe(true)
    }
    await until('one is left in the line',()=>it.waiting()===1)
    clean(await holder.done);clean(await last.done)
    expect(it.starts().map(line=>line.name)).toEqual(['holder','last'])
    await until('nothing holds a place',()=>it.view().jobs.length===0)
    clean(await it.vitest('after').done)
  })
})

describe('what survives what',()=>{
  live('queue killed: running commands go on and still count, waiting ones keep their place',away(),async it=>{
    const running=it.vitest('running',{ms:16_000,exit:5},HERE),names=['a','b','c','d','e'],waiting=[]
    await until('the first one starts',()=>it.starts('running')[0])
    const far=it.tsc('far',{ms:3500,exit:6})
    await until('the remote one starts',()=>it.starts('far')[0]?.where==='m1')
    for(const [i,name] of names.entries()) {
      waiting.push(it.tsc(name,{ms:300},{env:HERE}))
      await until('it is in the line',()=>it.view().jobs.length>i+2 || it.starts(name)[0])
    }
    await until('a second one starts beside it',()=>it.starts('a')[0])
    await it.queueKill()
    // The remote command ends while nobody listens: its result must not depend on it.
    expect(await far.done).toMatchObject({code:6,signal:null,err:''})
    await it.queueUp()
    await until('the running command is known again',()=>it.view().jobs.some(job=>job.state==='running' && job.kind==='tests'))
    for(const run of waiting)clean(await run.done)
    clean(await running.done,5)
    expect(it.starts().filter(line=>names.includes(line.name)).map(line=>line.name)).toEqual(names)
    expect(it.starts()).toHaveLength(7)
    expect(peak(it.log(),line=>line.name==='running'?6:2)).toBeLessThanOrEqual(8)
  })
  live('a queue that restarts hears the end of a command that ran on a machine',away(),async it=>{
    const far=it.tsc('far',{ms:4000,exit:6})
    await until('it starts there',()=>it.starts('far')[0])
    await it.queueKill();await it.queueUp()
    expect(it.view().jobs).toMatchObject([{state:'running',place:'machine:m1'}])
    clean(await far.done,6)
    await until('its end',()=>it.view().finished[0])
    expect(it.view()).toMatchObject({jobs:[],finished:[{place:'machine:m1',end:'seen',exit:6}]})
  })
  live('no queue any more: one at a time, at the size the project gives, and the next queue counts the one that runs',{busy:10,aloneAfter:2},async it=>{
    const waiting=['a','b','c'].map(name=>it.vitest(name,{ms:700}))
    await until('all of them wait',()=>it.waiting()===3)
    await it.queueKill()
    for(const run of waiting)clean(await run.done)
    const late=it.vitest('late',{ms:5000})
    await until('one more starts',()=>it.starts('late')[0])
    expect(peak(it.log(),()=>1)).toBe(1)
    // Nobody read the configuration of the project: nothing is added that could win over it.
    for(const line of it.starts())expect(Object.keys(line.env).filter(name=>/^(?:VITEST|RUST|FOUNDRY)_/.test(name))).toEqual([])
    it.mac({busy:2})
    await it.queueUp()
    clean(await it.vitest('next').done);clean(await late.done)
    expect(Number(it.starts('next')[0].env.VITEST_MAX_THREADS)).toBeLessThanOrEqual(4)
  })
  live('a queue that hangs is the same as no queue',{busy:10,aloneAfter:2},async it=>{
    const run=it.tsc('a',{exit:3})
    await until('it waits',()=>it.waiting()===1)
    it.queueSignal('SIGSTOP')
    try{clean(await run.done,3);clean(await it.tsc('b').done)}finally{it.queueSignal('SIGCONT')}
  })
  live('a queue that hangs is replaced, and nobody loses its place',{busy:10,pulse:300},async it=>{
    const runs=[]
    for(const name of ['a','b','c']){runs.push(it.tsc(name));await until('it waits',()=>it.waiting()===runs.length)}
    const before=it.view().jobs.map(job=>job.id),old=it.queuePid
    it.queueSignal('SIGSTOP')
    await until('another one takes its place',()=>it.queuePid!==old && it.view().status==='on' && it.waiting()===3)
    expect(it.view().jobs.map(job=>job.id)).toEqual(before)
    expect(alive(old)).toBe(false)
    it.mac({busy:0})
    for(const run of runs)clean(await run.done)
  })
  for(const [engine,conversation] of [['its engine','conversation-1'],['the engine of several conversations','']]) {
    live(`Apex and ${engine} killed: what waited never runs`,{busy:2,aloneAfter:2},async it=>{
      const parent=it.engine(conversation,it.argv('vitest','one',{ms:60_000}),it.argv('vitest','two',{ms:60_000}))
      await until('one runs and one waits',()=>it.starts().length===1 && it.waiting()===1)
      const other=it.starts()[0].name==='one'?'two':'one'
      parent.kill('SIGKILL');await it.queueKill()
      await pause(6000)
      expect(it.starts(other)).toEqual([])
    })
    live(`Apex and ${engine} killed: what still runs is stopped at the next start, with its children`,{},async it=>{
      const parent=it.engine(conversation,it.argv('vitest','runs',{nested:['sleep','60']}))
      const job=(await until('it runs',()=>it.starts('runs')[0])).pid,child=await until('its child',()=>it.childOf(job))
      parent.kill('SIGKILL');await it.queueKill()
      await it.apex()
      await until('the leftovers stop',()=>!alive(job) && !alive(child))
      clean(await it.tsc('after').done)
    })
  }
  live('machine lost before the start: the next one takes it, and nothing is said',away({m1:['lost-before'],m2:['ok']}),async it=>{
    expect(await it.tsc('a',{ms:100,out:'x',exit:2}).done).toMatchObject({code:2,out:'x',err:''})
    expect(it.runs().map(call=>call.args[call.args.indexOf('--machine')+1])).toEqual(['m1','m2'])
    expect(it.starts().map(line=>line.where)).toEqual(['m2'])
  })
  for(const ending of ['lost-143','lost-255','no-answer'])live(`${ending} after the start is never a result: a harmless command runs once more, elsewhere, and says so`,away({m1:[ending],m2:['ok']}),async it=>{
    const ended=await it.tsc('a',{ms:1500,exit:1}).done
    expect(it.starts().map(line=>line.where)).toEqual(['m1','m2'])
    expect(ended.code).toBe(1)
    expect(ended.err).toMatch(/^\[apex\] [^\n]*lost[^\n]*\n$/)
  })
  live('lost twice: exit 76 and one clear sentence, never a third run',away({m1:['lost-143'],m2:['lost-255'],m3:['ok']}),async it=>{
    const ended=await it.tsc('a',{ms:1500}).done
    expect(it.starts().map(line=>line.where)).toEqual(['m1','m2'])
    expect(ended.code).toBe(76)
    expect(ended.err.endsWith(LOST_FOR_GOOD)).toBe(true)
    await until('the view says that the end is unknown',()=>it.view().finished[0])
    expect(it.view().finished).toMatchObject([{end:'unknown',exit:null}])
  })
  live('a command that writes is not run again: exit 76 and the same sentence',away({m1:['lost-143'],m2:['ok']}),async it=>{
    expect(await it.lintFix('a',{ms:1500}).done).toMatchObject({code:76,err:LOST_FOR_GOOD})
    expect(it.starts().map(line=>line.where)).toEqual(['m1'])
  })
  live('a silent machine gets nothing new and is never stopped',{allowed:true,machines:{machines:[{id:'m1',state:'silent',places:8}]}},async it=>{
    clean(await it.tsc('a').done)
    expect(it.starts()[0].where).toBe('mac')
    expect(it.calls().filter(call=>call.verb!=='info')).toEqual([])
  })
})

describe('a command detached from its conversation, whose engine Apex stops because it is idle',()=>{
  /** `nohup <command> > out.log 2>&1 &`, then the turn ends, and five minutes later the engine: here a few seconds. */
  async function detached(it:LoadRig,name:string,ms:number,ready:()=>unknown):Promise<void> {
    const engine=it.engine('conversation-1',['sh','-c',`nohup ${it.argv('vitest',name,{ms}).map(arg=>`'${arg}'`).join(' ')} > out.log 2>&1 & sleep 2`])
    await until('the queue knows it',ready)
    await pause(8500)
    await it.idleStop(engine)
  }
  for(const [what,change] of [['the queue is replaced',async it=>{await it.queueKill();await it.queueUp()}],['the module is switched off, then on',async it=>{await it.switchOff();await it.apex()}]] as [string,(it:LoadRig)=>Promise<void>][])
    live(`${what}: it goes on`,{},async it=>{
      await detached(it,'long',60_000,()=>it.starts('long')[0])
      const [{pid}]=it.starts('long')
      expect(alive(pid)).toBe(true)
      await change(it);await pause(2500)
      expect(alive(pid)).toBe(true)
    })
  live('it was still waiting: it runs later',{busy:10},async it=>{
    await detached(it,'later',50,()=>it.waiting()===1)
    await pause(2500)
    expect(it.waiting()).toBe(1)
    it.mac({busy:0})
    await until('it runs to its end',()=>it.log('later').find(line=>line.ev==='end'))
  })
})

describe('what leaves this Mac',()=>{
  live('an allowed project: same arguments, folder, exit code, and a signal that reaches the far command',away(),async it=>{
    const odd=['a b','','é','x\ny']
    clean(await it.tsc('a',{exit:3},{args:odd}).done,3)
    const [line]=it.starts('a')
    expect(line.where).toBe('m1');expect(line.argv.slice(2)).toEqual(odd);expect(line.cwd).toBe(it.project);expect(line.env.CI).toBeUndefined()
    const run=it.tsc('b',{ms:30_000}),far=await until('it starts there',()=>it.starts('b')[0])
    run.child.kill('SIGTERM')
    const ended=await run.done
    expect(ended.code===143 || ended.signal==='SIGTERM',`${ended.code} ${ended.signal}`).toBe(true)
    expect(ended.err).not.toMatch(/lost/)
    await until('the far command stops',()=>!alive(far.pid))
    expect(it.runs()).toHaveLength(2)
  })
  live('everything else stays: project not allowed, secret in an argument or a variable, asked to stay, tool from elsewhere',{...away(),allowed:false},async it=>{
    clean(await it.tsc('unknown').done)
    it.allow()
    clean(await it.tsc('argument',{},{args:[`--token=${'a'.repeat(40)}`]}).done)
    clean(await it.tsc('variable',{},{env:{DEPLOY_PRIVATE_KEY:'x'}}).done)
    clean(await it.tsc('asked',{},{env:HERE}).done)
    const elsewhere=join(it.root,'npx/node_modules/typescript/bin')
    mkdirSync(elsewhere,{recursive:true})
    writeFileSync(join(elsewhere,'tsc'),'process.stdout.write(process.env.FAKE_MACHINE||"mac")')
    expect(await it.start(['node',join(elsewhere,'tsc')]).done).toMatchObject({code:0,out:'mac',err:''})
    expect(it.starts().map(line=>line.where)).toEqual(['mac','mac','mac','mac'])
    expect(it.runs()).toEqual([])
    clean(await it.tsc('plain').done)
    expect(it.starts('plain')[0].where).toBe('m1')
  })
  live('a key in an address or inside `sh -c`, an API key of an engine, and a command aimed at another repository stay',away(),async it=>{
    const key='0123456789abcdef'.repeat(2),where='echo "${FAKE_MACHINE:-mac}"'
    expect((await it.start(['apex-remote','--','sh','-c',where,`https://rpc.invalid/v3/${key}`]).done).out).toBe('mac\n')
    expect((await it.start(['apex-remote','--','sh','-c',`PRIVATE_KEY=0x${key}${key} true && ${where}`]).done).out).toBe('mac\n')
    clean(await it.vitest('engine',{},{GEMINI_API_KEY:'x'}).done)
    clean(await it.tsc('hook',{},{env:{GIT_DIR:join(it.root,'other/.git')}}).done)
    expect(it.starts().map(line=>line.where)).toEqual(['mac','mac'])
    expect(it.runs()).toEqual([])
    clean(await it.vitest('plain',{},{CLAUDE_CODE_MESSAGING_TOKEN:'set by the engine'}).done)
    expect(it.starts('plain')[0].where).toBe('m1')
  })
  live('"Allow" on a row asks about the project of that command, not the one its conversation was opened in',{...away(),busy:10},async it=>{
    const other=join(it.root,'other'),bin=join(other,'node_modules/typescript/bin'),asked:string[]=[],host=await it.host(asked)
    mkdirSync(bin,{recursive:true});writeFileSync(join(bin,'tsc'),'process.stdout.write(process.env.FAKE_MACHINE||"mac")')
    execFileSync('git',['init','-q',other])
    const run=it.start(['node','node_modules/typescript/bin/tsc'],{cwd:other})
    const row=await until('its row can be allowed',()=>it.view().jobs.find(job=>job.reason==='project-not-allowed'))
    expect(row).toMatchObject({project:'other',conversationId:'conversation-1'});expect(JSON.stringify(it.view())).not.toContain(it.root)
    expect(await host.allowProject(row.id)).toBe(true)
    expect(asked).toEqual([other])
    const ended=await run.done
    clean(ended);expect(ended.out).toBe('m1')
    await expect(host.allowProject(row.id)).rejects.toThrow('n’est plus dans la file')
    expect(asked).toEqual([other])
  })
  live('an interruption stops a command on a machine, even through a connector that ignores it',away(),async it=>{
    writeFileSync(join(it.tools,'connector.cjs'),`#!/bin/sh\n[ "$1" = info ] && { echo '{"name":"plain","machines":[{"id":"m1","state":"ready","places":8,"free":8}]}'; exit 0; }\necho $$ > ${it.root}/far\nexec sleep 60\n`)
    const run=it.tsc('far'),pid=await until('it left',()=>existsSync(join(it.root,'far')) && Number(readFileSync(join(it.root,'far'),'utf8')))
    run.child.kill('SIGINT')
    expect(await run.done).toMatchObject({code:130})
    expect(alive(pid)).toBe(false)
  })
  live('a worktree of an allowed project may leave, a folder that only claims to belong to it stays',away(),async it=>{
    const tree=join(it.root,'tree'),claims=join(it.root,'claims'),where=async(folder:string)=>{
      const bin=join(folder,'node_modules/typescript/bin')
      mkdirSync(bin,{recursive:true});writeFileSync(join(bin,'tsc'),'process.stdout.write(process.env.FAKE_MACHINE||"mac")')
      const ended=await it.start(['node','node_modules/typescript/bin/tsc'],{cwd:folder}).done
      clean(ended);return ended.out
    }
    it.git('worktree','add','-q',tree)
    mkdirSync(claims);writeFileSync(join(claims,'.git'),`gitdir: ${it.project}/.git\n`)
    expect([await where(tree),await where(claims)]).toEqual(['m1','mac'])
  })
})

describe('the module is switched off while engines run',()=>{
  live('arguments never reach the disk, with no queue as with the module off',{busy:10,aloneAfter:2},async it=>{
    const secret='--token=invented-token-42',onDisk=()=>readdirSync(it.dir).filter(name=>statSync(join(it.dir,name)).isFile() && readFileSync(join(it.dir,name),'utf8').includes(secret))
    const one=it.vitest('one',{ms:3000}),args={args:[secret]}
    await until('it waits',()=>it.waiting()===1)
    await it.queueKill()
    clean(await one.done)
    const two=it.tsc('two',{ms:1500},args)
    await until('it runs without a queue',()=>it.starts('two')[0])
    expect(existsSync(join(it.dir,'alone'))).toBe(true);expect(onDisk()).toEqual([])
    await it.queueUp()
    const three=it.tsc('three',{},args)
    clean(await two.done)
    await until('it waits',()=>it.waiting()===1)
    await it.switchOff()
    clean(await three.done)
    expect(onDisk()).toEqual([]);expect(existsSync(join(it.dir,'alone'))).toBe(false)
  })
  live('two long commands that wait start together, not one after the other',{busy:10},async it=>{
    const runs=['a','b'].map(name=>it.vitest(name,{ms:9000}))
    await until('both wait',()=>it.waiting()===2)
    const off=Date.now()
    await it.switchOff()
    for(const run of runs)clean(await run.done)
    for(const {at} of it.starts())expect(at-off).toBeLessThan(6000)
  })
  live('what runs goes on, what waits starts now, what comes later runs directly',{busy:4},async it=>{
    const running=it.vitest('running',{ms:4000,exit:9})
    await until('it starts',()=>it.starts('running')[0])
    const waiting=['a','b'].map(name=>it.vitest(name,{out:name}))
    await until('both wait',()=>it.waiting()===2)
    const off=Date.now()
    await it.switchOff()
    expect(existsSync(join(it.dir,'off'))).toBe(true)
    for(const [i,run] of waiting.entries())expect(await run.done).toMatchObject({code:0,out:['a','b'][i],err:''})
    for(const name of ['a','b'])expect(it.starts(name)[0].at-off).toBeLessThan(5000)
    clean(await running.done,9)
    clean(await it.tsc('later',{exit:2}).done,2)
    expect(it.starts('later')[0].env.APEX_JOB).toBeUndefined()
  })
})

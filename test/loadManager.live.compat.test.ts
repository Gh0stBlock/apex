import {mkdirSync,symlinkSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {afterAll,describe,expect,vi} from 'vitest'
import {removeBundle,until} from './loadManagerFixture'
import {clean,live} from './loadManagerLiveHelper'
import {writeWrappers} from '../src/main/loadManager/wrappers'

vi.setConfig({testTimeout:120_000,maxConcurrency:8})
afterAll(removeBundle)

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

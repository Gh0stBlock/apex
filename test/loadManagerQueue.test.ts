import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {expect,it} from 'vitest'
import {admit,type AdmissionInput,type MacReading,type QueueJob,type QueueMachine} from '../src/main/loadManager/admission'
import {loadCommand,loadLimit,outsideProject,secretArgument,secretVariables} from '../src/main/loadManager/kinds'
import {ownLimit} from '../src/main/loadManager/ownLimit'

const words=(line:string)=>line.split(' ').filter(Boolean)
const kind=(line:string)=>{const [tool,...args]=words(line);return loadCommand(tool,args)}
it('recognises the heavy tools at the level node really starts them',()=>{
  const cases:[string,string,number,number][]=[
    ['node node_modules/typescript/bin/tsc --noEmit','typecheck',2,2],['node /repo/node_modules/.bin/tsc -b','typecheck',2,2],
    ['node --max-old-space-size=8192 -r ts-node/register node_modules/.bin/tsc','typecheck',2,2],
    ['node node_modules/eslint/bin/eslint.js .','lint',2,2],
    ['node node_modules/vitest/vitest.mjs run','tests',6,2],['node node_modules/.bin/vitest','tests',6,2],['node node_modules/.bin/vitest run src/a.test.ts --config vitest.config.ts','tests',2,2],
    ['node node_modules/.bin/vitest run a.test.ts b.test.ts c.test.ts d.test.ts','tests',6,2],['node node_modules/.bin/vitest related src/a.ts','tests',6,2],
    ['node node_modules/.bin/vitest run --maxWorkers=1','tests',1,1],['node node_modules/.bin/vitest run --maxWorkers 3','tests',3,2],['node node_modules/.bin/vitest run --maxWorkers=50%','tests',6,2],
    ['node node_modules/jest/bin/jest.js -w 4','tests',4,2],['node node_modules/.bin/jest --runInBand','tests',1,1],
    ['forge test -vvv','solidity',4,1],['forge build','solidity',4,1],['forge test --match-test testA','solidity',2,1],['forge test --mt testA','solidity',2,1],['forge test -j 1','solidity',1,1],['forge test -j1','solidity',1,1],
    ['node node_modules/next/dist/bin/next build --webpack','web-build',3,3],['node node_modules/.bin/vite build','web-build',3,3],
    ['node node_modules/@playwright/test/cli.js test e2e/a.spec.ts','browser-tests',6,2],
    ['cargo +nightly build --release','other-build',6,2],['cargo test -- --help','other-build',6,2],['go test -v ./...','other-build',6,2],['xcodebuild -scheme Apex build','other-build',6,2],
    ['apex-remote python3 bench.py','remote',1,1]
  ]
  for(const [line,name,places,smallest] of cases)expect([line,kind(line)?.kind,kind(line)?.places,kind(line)?.smallest]).toEqual([line,name,places,smallest])
})
it('lets everything else start at once: watchers, dev servers, versions, package managers, unknown tools',()=>{
  for(const line of ['node','node server.js','node -e 1 node_modules/.bin/tsc','node /usr/local/bin/npx tsc','node /usr/local/bin/pnpm test','node --test a.test.js','node --watch node_modules/.bin/tsc',
    'node node_modules/.bin/tsc --version','node node_modules/.bin/tsc -v','node node_modules/.bin/tsc -w','node node_modules/.bin/tsc --noEmit --watch','node node_modules/.bin/tsc --init','node node_modules/typescript/bin/tsserver',
    'node node_modules/.bin/eslint --stdin','node node_modules/.bin/vitest --watch','node node_modules/.bin/vitest dev','node node_modules/.bin/vitest list','node node_modules/.bin/vitest --ui',
    'node node_modules/.bin/next dev','node node_modules/.bin/next start','node node_modules/.bin/vite','node node_modules/.bin/vite preview','node node_modules/.bin/playwright install','node node_modules/.bin/playwright test --list',
    'forge','forge fmt','forge test --help','forge test --watch','forge script a.sol','cargo --version','cargo run','go version','go vet ./...','xcodebuild -version','xcodebuild -list','xcodebuild clean','apex-remote','python3 a.py'])expect([line,kind(line)]).toEqual([line,null])
})
it('knows what may leave and what is harmless twice',()=>{
  const facts=(line:string)=>{const found=kind(line)!;return [found.mayLeave,found.twice,found.small]}
  expect(facts('node node_modules/.bin/tsc')).toEqual([true,true,false])
  expect(facts('node node_modules/.bin/eslint . --fix')).toEqual([true,false,false])
  expect(facts('node node_modules/.bin/eslint src/a.ts')).toEqual([true,true,true])
  expect(facts('node node_modules/.bin/vitest run a.test.ts -u')).toEqual([true,false,true])
  expect(facts('node node_modules/.bin/next build')).toEqual([false,false,false])
  expect(facts('cargo build')).toEqual([false,false,false])
  expect(facts('apex-remote make deploy')).toEqual([true,false,false])
})
it('tells the tool its share without raising what the user asked',()=>{
  const limit=(line:string,places:number,set:string[]=[])=>{const [tool,...args]=words(line);return loadLimit(tool,args,loadCommand(tool,args)!,places,new Set(set))}
  expect(limit('node node_modules/.bin/vitest run',3).env).toEqual({VITEST_MAX_THREADS:'3',VITEST_MAX_FORKS:'3',VITEST_MIN_THREADS:'3',VITEST_MIN_FORKS:'3',VITEST_MAX_WORKERS:'3'})
  expect(limit('node node_modules/.bin/vitest run --maxWorkers=2',2)).toEqual({env:{},args:words('node_modules/.bin/vitest run --maxWorkers=2')})
  expect(limit('node node_modules/.bin/jest a',2).args).toEqual(words('node_modules/.bin/jest --maxWorkers=2 a'))
  expect(limit('node node_modules/.bin/jest -i',1).args).toEqual(words('node_modules/.bin/jest -i'))
  expect(limit('node node_modules/.bin/playwright test a.spec.ts',2).args).toEqual(words('node_modules/.bin/playwright test --workers=2 a.spec.ts'))
  expect(limit('forge test',2,['FOUNDRY_THREADS']).env).toEqual({})
  expect(limit('xcodebuild -scheme A build',4).args).toEqual(words('-jobs 4 -scheme A build'))
  expect(limit('node node_modules/.bin/tsc',2)).toEqual({env:{},args:['node_modules/.bin/tsc']})
})
it('adds nothing to a suite whose size is set by the command, by a variable or by its project',()=>{
  const limit=(line:string,set:string[]=[],own=false)=>{const [tool,...args]=words(line),{env,args:after}=loadLimit(tool,args,loadCommand(tool,args)!,4,new Set(set),()=>own);return Object.keys(env).length+after.length-args.length}
  const vitest='node node_modules/.bin/vitest run',jest='node node_modules/.bin/jest',playwright='node node_modules/.bin/playwright test'
  for(const line of [vitest,jest,playwright,'forge test','cargo test'])expect([line,limit(line)>0,limit(line,[],true)]).toEqual([line,true,0])
  for(const more of ['--maxWorkers=1%','--no-file-parallelism','--fileParallelism=false','--poolOptions.forks.singleFork','--minWorkers=1'])expect([more,limit(`${vitest} ${more}`)]).toEqual([more,0])
  // Six at least and one at most: Vitest 3 refuses to start.
  expect(limit(vitest,['VITEST_MAX_FORKS'])).toBe(0)
  for(const more of ['--maxWorkers=1%','--max-workers 1','--run-in-band'])expect([more,limit(`${jest} ${more}`)]).toEqual([more,0])
})
it('reads in the project whether it sets the size of its suites itself, and in doubt says yes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'own-limit-')),write=(name:string,text:string)=>{mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),text)}
  const vitest=(at:string,...args:string[])=>ownLimit('vitest',args,join(dir,at))
  try {
    write('.git/HEAD','');write('src/a.ts','')
    expect(vitest('src')).toBe(false)
    write('vitest.config.ts',"import {defineConfig} from 'vitest/config'\nexport default defineConfig({test:{exclude:['external-projects/**']}})")
    expect(vitest('src')).toBe(false)
    write('one/vitest.config.mts','export default {test:{fileParallelism:false}}')
    expect([vitest('one'),vitest('.','--config','one/vitest.config.mts'),vitest('.','--root=one'),vitest('.')]).toEqual([true,true,true,false])
    write('base.ts','export default {test:{poolOptions:{forks:{singleFork:true}}}}')
    write('two/vite.config.js',"import base from '../base'\nexport default base")
    write('three/vitest.config.js',"import base from './gone.js'\nexport default base")
    write('four/vitest.config.js',"export default {test:{projects:['packages/*']}}")
    expect(['two','three','four'].map(at=>vitest(at))).toEqual([true,true,true])
    expect(vitest('.','--config=missing.ts')).toBe(true)
    write('playwright.config.ts','export default {workers:process.env.CI?1:undefined}')
    write('jest/package.json','{"jest":{"maxWorkers":1}}')
    write('foundry.toml','[profile.default]\nsrc = "src"\nthreads = 1\n')
    write('.cargo/config.toml','[env]\nRUST_TEST_THREADS = "1"\n')
    expect([ownLimit('playwright',[],dir),ownLimit('jest',[],join(dir,'jest')),ownLimit('jest',[],dir),ownLimit('forge',['test'],join(dir,'src')),ownLimit('cargo',['test'],join(dir,'src'))]).toEqual([true,true,false,true,true])
  } finally{rmSync(dir,{recursive:true,force:true})}
})
it('keeps a command here when an argument or a new variable looks like a key',()=>{
  expect(secretArgument(['--private-key',`0x${'ab'.repeat(32)}`])).toBe(true)
  expect(secretArgument([`--sig=${'ab'.repeat(32)}`])).toBe(true)
  expect(secretArgument(['--fork-url','https://user:pass@rpc.test'])).toBe(true)
  expect(secretArgument(['run','src/keyboard.test.ts','--fork-url','https://rpc.test'])).toBe(false)
  expect(secretVariables(['PATH','MY_API_KEY','GH_TOKEN','APEX_LOCAL_TOOLS_TOKEN','MAX_TOKENS'],new Set(['GH_TOKEN']))).toEqual(['MY_API_KEY'])
})

const T0=1_000_000
const mac=(busy:number|null,more:Partial<MacReading>={}):MacReading=>({cores:10,busy,queued:0,measuredAt:T0,freeDiskBytes:100e9,freeMemory:50,memory:'normal',heat:'nominal',...more})
const job=(id:string,line:string,more:Partial<QueueJob>={}):QueueJob=>({...kind(line)!,id,askedAt:T0-1000,state:'waiting',...more})
const TSC='node node_modules/.bin/tsc',SUITE='node node_modules/.bin/vitest run',BUILD='node node_modules/.bin/next build'
const run=(id:string,line:string,places:number,more:Partial<QueueJob>={}):QueueJob=>job(id,line,{state:'running',place:'mac',granted:places,startedAt:T0-60_000,used:places,...more})
const machine=(id:string,free=8,more:Partial<QueueMachine>={}):QueueMachine=>({id,state:'ready',places:8,free,...more})
const decide=(input:Partial<AdmissionInput>)=>{
  const out=admit({jobs:[],mac:mac(3),machines:[],now:T0,...input})
  return {starts:out.starts.map(start=>[start.id,start.place,start.places,...(start.reason?[start.reason]:[])]),waits:Object.fromEntries([...out.waits].map(([id,wait])=>[id,wait.reason])),out}
}
it('keeps the margin: a suite starts smaller, two type checks start, a third waits',()=>{
  expect(decide({jobs:[job('a',SUITE)]}).starts).toEqual([['a','mac',5]])
  const three=decide({jobs:[job('a',TSC),job('b',TSC),job('c',TSC)]})
  expect(three.starts).toEqual([['a','mac',2],['b','mac',2]]);expect(three.waits).toEqual({c:'mac-busy'})
  expect(decide({jobs:[job('a',TSC)],mac:mac(6.4)}).waits).toEqual({a:'mac-taken'})
  expect(decide({jobs:[job('a',TSC)],mac:mac(6)}).starts).toHaveLength(1)
  expect(decide({jobs:[job('a',TSC)],mac:mac(6),settings:{margin:4}}).starts).toEqual([])
})
it('a Mac of four cores where only macOS works starts a build at once, not after ten minutes',()=>{
  expect(decide({jobs:[job('a',BUILD)],mac:mac(0.3,{cores:4})}).starts).toEqual([['a','mac',2]])
})
it('gives no more than the room to twenty requests of the same second',()=>{
  const {starts,waits}=decide({jobs:Array.from({length:20},(_,i)=>job(`j${String(i).padStart(2,'0')}`,TSC)),mac:mac(1)})
  expect(starts.map(start=>start[0])).toEqual(['j00','j01','j02']);expect(Object.keys(waits)).toHaveLength(17)
})
it('counts a job once, by the larger of its places and its real use',()=>{
  expect(decide({jobs:[run('r',SUITE,5,{used:0.5}),job('a',TSC)],mac:mac(2.5,{queued:0.5})}).waits).toEqual({a:'mac-busy'})
  expect(decide({jobs:[run('r',TSC,2),job('a',TSC)],mac:mac(4,{queued:2})}).starts).toHaveLength(1)
  expect(decide({jobs:[run('r',TSC,2,{used:5}),job('a',TSC)],mac:mac(7,{queued:5})}).waits).toEqual({a:'mac-busy'})
  // What a finished job used is still in the measure: it is ours, not somebody else's.
  expect(decide({jobs:[job('a',TSC)],mac:mac(8,{queued:6})}).starts).toHaveLength(1)
  expect(decide({jobs:[run('r',SUITE,6,{used:0,idle:true}),job('a',TSC)],mac:mac(3)}).starts).toHaveLength(1)
})
it('starts one command at a time while nothing was ever read, and never shows that as a free Mac',()=>{
  const cold=decide({jobs:[job('a',SUITE),job('b',TSC)],mac:mac(null,{measuredAt:null,freeDiskBytes:null,freeMemory:null,memory:'unknown',heat:'unknown'})})
  expect(cold.starts).toEqual([['a','mac',2]]);expect(cold.waits).toEqual({b:'mac-busy'})
})
it('waits while the fast cores are full, even when the slow ones are free',()=>{
  expect(decide({jobs:[job('a',TSC)],mac:mac(4,{fast:{busy:3.6,cores:4}})}).waits).toEqual({a:'mac-taken'})
  expect(decide({jobs:[run('r',TSC,2),job('a',TSC)],mac:mac(4,{queued:2,fast:{busy:3.6,cores:4}})}).waits).toEqual({a:'mac-busy'})
  expect(decide({jobs:[job('a',TSC)],mac:mac(4,{fast:{busy:3.5,cores:4}})}).starts).toHaveLength(1)
})
it('names what holds the cores, then lets the oldest go alone after ten minutes',()=>{
  const taken=mac(10,{cause:'photoanalysisd'}),old={askedAt:T0-600_000}
  expect(decide({jobs:[job('a',BUILD)],mac:taken}).out.waits.get('a')).toEqual({reason:'mac-taken',ahead:0,cause:'photoanalysisd'})
  const late=decide({jobs:[job('a',SUITE,old),job('b',TSC,old)],mac:taken})
  expect(late.starts).toEqual([['a','mac',2,'started-in-margin']]);expect(late.waits.b).toBe('mac-taken')
  expect(decide({jobs:[run('r',TSC,2),job('a',BUILD,old)],mac:mac(10,{queued:2})}).starts).toEqual([])
  expect(decide({jobs:[job('a',BUILD,old)],mac:mac(10,{heat:'critical'})}).waits).toEqual({a:'heat'})
})
it('slows down for memory, heat and disk only as much as needed',()=>{
  const three=[run('x',TSC,1,{used:0}),run('y',TSC,1,{used:0}),run('z',TSC,1,{used:0})],a=job('a',TSC),b=job('b',BUILD)
  expect(decide({jobs:[three[0],a],mac:mac(1,{memory:'warning',freeMemory:40})}).starts).toHaveLength(1)
  expect(decide({jobs:[...three,a],mac:mac(1,{memory:'warning',freeMemory:40})}).waits).toEqual({a:'memory'})
  expect(decide({jobs:[three[0],a],mac:mac(1,{memory:'warning',freeMemory:15})}).waits).toEqual({a:'memory'})
  expect(decide({jobs:[a],mac:mac(1,{memory:'warning',freeMemory:15})}).starts).toHaveLength(1)
  expect(decide({jobs:[a],mac:mac(1,{memory:'critical'})}).waits).toEqual({a:'memory'})
  expect(decide({jobs:[three[0],a],mac:mac(1,{heat:'fair'})}).starts).toHaveLength(1)
  expect(decide({jobs:[three[0],a],mac:mac(1,{heat:'serious'})}).waits).toEqual({a:'heat'})
  expect(decide({jobs:[a],mac:mac(1,{heat:'serious'})}).starts).toHaveLength(1)
  expect(decide({jobs:[a,b],mac:mac(1,{freeDiskBytes:9e9})})).toMatchObject({starts:[['a','mac',2]],waits:{b:'disk'}})
  expect(decide({jobs:[run('x',BUILD,3),b],mac:mac(3,{queued:3,freeDiskBytes:15e9})}).waits).toEqual({b:'disk'})
  expect(decide({jobs:[b],mac:mac(1,{freeDiskBytes:15e9})}).starts).toHaveLength(1)
})
it('serves the oldest first and lets nobody overtake on the same destination',()=>{
  const out=decide({jobs:[job('young','forge test -j 1'),job('old',BUILD,{askedAt:T0-9000})],mac:mac(6)})
  expect(out.starts).toEqual([]);expect(out.waits).toEqual({old:'mac-taken',young:'behind-others'});expect(out.out.waits.get('young')?.ahead).toBe(1)
})
it('starts at last on a Mac smaller than the command',()=>{
  expect(decide({jobs:[job('a',TSC)],mac:mac(0.2,{cores:2})}).waits).toEqual({a:'mac-taken'})
  expect(decide({jobs:[job('a',TSC)],mac:mac(0,{cores:2})}).starts).toEqual([['a','mac',1]])
})
it('sends to the machines first, then to the Mac after twenty seconds',()=>{
  const machines=[machine('m1',3),machine('m2',8)]
  expect(decide({jobs:[job('a',TSC)],machines}).starts).toEqual([['a','machine:m2',2]])
  expect(decide({jobs:[job('a',TSC,{usual:'m1'})],machines}).starts).toEqual([['a','machine:m1',2]])
  const full=[machine('m1',0),machine('m2',8)]
  expect(decide({jobs:[job('a',TSC,{usual:'m1'})],machines:full}).waits).toEqual({a:'machines-full'})
  expect(decide({jobs:[job('a',TSC,{usual:'m1',askedAt:T0-5000})],machines:full}).starts).toEqual([['a','machine:m2',2]])
  const none=[machine('m1',0)]
  expect(decide({jobs:[job('a',TSC,{askedAt:T0-19_000})],machines:none}).waits).toEqual({a:'machines-full'})
  expect(decide({jobs:[job('a',TSC,{askedAt:T0-20_000})],machines:none}).starts).toEqual([['a','mac',2]])
  expect(decide({jobs:[job('a',TSC)],machines:[machine('m1',0,{state:'silent'})]}).starts).toEqual([['a','mac',2]])
})
it('reserves one machine only for a waiting command',()=>{
  const machines=[machine('m1',7),machine('m2',2)],big=job('big',SUITE,{usual:'m2',smallest:6,askedAt:T0-3000})
  expect(decide({jobs:[big,job('small',TSC,{usual:'m2'}),job('other',TSC,{usual:'m1'})],machines})).toMatchObject({starts:[['other','machine:m1',2]],waits:{big:'machines-full',small:'behind-others'}})
  expect(decide({jobs:[job('a',SUITE),job('b',SUITE)],machines:[machine('m1',8)]}).starts).toEqual([['a','machine:m1',6],['b','machine:m1',2]])
})
it('goes back to a machine that had refused it, once the pause is over',()=>{
  const machines=[machine('m1')],sent=(until:number)=>job('a',TSC,{avoid:{m1:until}})
  expect(decide({jobs:[sent(T0+1)],machines,mac:mac(9)}).waits).toEqual({a:'mac-taken'})
  expect(decide({jobs:[sent(T0)],machines,mac:mac(9)}).starts).toEqual([['a','machine:m1',2]])
})
it('says why a command stays here',()=>{
  const machines=[machine('m1')]
  expect(decide({jobs:[job('a',TSC,{stay:'project-not-allowed'})],machines}).starts).toEqual([['a','mac',2,'project-not-allowed']])
  expect(decide({jobs:[job('a',TSC,{stay:'project-not-allowed'})],machines,mac:mac(9)}).waits).toEqual({a:'project-not-allowed'})
  expect(decide({jobs:[job('a',TSC,{stay:'has-secret'})],mac:mac(9)}).waits).toEqual({a:'mac-taken'})
  expect(decide({jobs:[job('a',BUILD)],machines}).starts).toEqual([['a','mac',3,'kind-stays-here']])
  expect(decide({jobs:[job('a',TSC,{macOnly:true})],machines}).starts).toEqual([['a','mac',2]])
})
it('keeps a small check here only while the Mac stays comfortable',()=>{
  const one=job('a',`${SUITE} a.test.ts`),machines=[machine('m1')]
  expect(decide({jobs:[one],machines,mac:mac(4)}).starts).toEqual([['a','mac',2]])
  expect(decide({jobs:[one],machines,mac:mac(5)}).starts).toEqual([['a','machine:m1',2]])
})
it('covers with the ten-minute exception a command that may leave when no machine is configured',()=>{
  const old={askedAt:T0-600_000}
  expect(decide({jobs:[job('a',TSC,old)],mac:mac(10)}).starts).toEqual([['a','mac',2,'started-in-margin']])
  expect(decide({jobs:[job('a',TSC,old)],mac:mac(10),machines:[machine('m1',0,{state:'gone'})]}).starts).toHaveLength(1)
})
it('lets the others pass a build held by the disk',()=>{
  const out=decide({jobs:[job('build',BUILD,{askedAt:T0-9000}),job('a',TSC)],mac:mac(3,{freeDiskBytes:5e9})})
  expect(out.starts).toEqual([['a','mac',2]]);expect(out.waits).toEqual({build:'disk'})
})
it('keeps here a tool or a path outside the project folder',()=>{
  const outside=(line:string,cwd='/repo/app')=>outsideProject(words(line),cwd,'/repo')
  expect(outside('/Users/x/.npm/_npx/ab/node_modules/.bin/tsc --noEmit')).toBe(true)
  expect(outside('node_modules/.bin/vitest run --outputFile=/tmp/out.json')).toBe(true)
  expect(outside('node_modules/.bin/eslint ../../other/a.ts')).toBe(true)
  expect(outside('../node_modules/.bin/tsc -p /repo/app/tsconfig.json')).toBe(false)
  expect(outside('node_modules/.bin/vitest run a..b.test.ts --reporter=dot')).toBe(false)
})

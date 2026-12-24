import {execFileSync,spawn} from 'node:child_process'
import {chmodSync,existsSync,mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:net'
import {dirname,join} from 'node:path'
import {expect,it} from 'vitest'
import {otherRepository,secretArgument,secretVariables} from '../src/main/loadManager/kinds'
import {loadSocket,writeWrappers} from '../src/main/loadManager/wrappers'

// Invented values, in the public format of each service.
const HEX64='ab12cd34'.repeat(8)
it.each([
  ['test','--fork-url','https://mainnet.rpc.invalid/v3/0123456789abcdef0123456789abcdef'],
  ['test','--rpc-url=https://eth.rpc.invalid/v2/AbCdEfGhIjKlMnOpQrStUvWxYz012345'],
  ['test','--fork-url','https://rpc.invalid/?apikey=short'],
  ['sh','-c',`cast send --private-key 0x${HEX64} 0x00000000000000000000000000000000000000aa`],
  ['sh','-c',`PRIVATE_KEY=${HEX64} forge test`],
  ['sh','-c','cd app && DEPLOY_TOKEN=short vitest run'],
  ['run',`--define=k=${['sk','ant','api03','AbCdEf','GhIjKlMnOpQrStUvWxYz0123456789'].join('-')}`],
  ['test','--jwt-secret','invented'],['test','--deploy-token=invented'],
  ['curl','-H','Authorization: Bearer invented0123']
])('an argument that holds a key stays: %s %s %s',(...args)=>{expect(secretArgument(args.filter(arg=>typeof arg==='string'))).toBe(true)})
it('an ordinary command may leave',()=>{
  for(const args of [
    ['node_modules/vitest/vitest.mjs','run','test/a-very-long-component-name-with-the-number-42.test.tsx','--reporter=verbose'],
    ['test','--match-path','test/Token.t.sol','--fork-url','https://arb1.rpc.invalid/rpc','--fork-block-number','123456789'],
    ['test','--fork-url','http://127.0.0.1:8545'],['build','--sizes','--force'],['-p','tsconfig.json','--noEmit'],
    ['sh','-c','CI=1 pnpm test && echo done'],['--fix','src/risk-and-task-settings.ts']
  ])expect(secretArgument(args),args.join(' ')).toBe(false)
})
it('names that look like a secret, except those the engines and package managers set in every command',()=>{
  const secret=['OPENAI_API_KEY','GEMINI_API_KEY','CLAUDE_API_KEY','CODEX_API_KEY','CODEX_ACCESS_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','GITHUB_PAT','POSTGRES_URL','ETH_RPC_URL','MAINNET_RPC','AWS_CREDENTIAL_FILE']
  expect(secretVariables(secret,new Set())).toEqual(secret)
  expect(secretVariables(['CLAUDE_CODE_MESSAGING_TOKEN','APEX_LOCAL_TOOLS_TOKEN','CLAUDE_CODE_MAX_OUTPUT_TOKENS','npm_package_dependencies_jsonwebtoken','GIT_AUTHOR_NAME','PATH','COMPATIBILITY','CODEX_THREAD_ID'],new Set())).toEqual([])
  expect([otherRepository(['PATH','GIT_DIR']),otherRepository(['GIT_INDEX_FILE']),otherRepository(['GIT_AUTHOR_NAME','GIT_PAGER'])]).toEqual([true,true,false])
})
// Only root can make a folder that belongs to somebody else.
it.runIf(process.getuid?.()===0)('a queue folder another account made first is never told anything, nor obeyed',async()=>{
  const base=realpathSync(mkdtempSync('/tmp/lm-long-')),dir=join(base,'d'.repeat(90),'q'),socket=loadSocket(dir),bin=join(base,'node_modules/typescript/bin'),planted=join(dirname(socket),'planted'),proof=join(base,'ran'),heard:string[]=[]
  const login=[dirname(process.execPath),'/usr/bin','/bin'].join(':')
  for(const folder of [dir,bin,dirname(socket)])mkdirSync(folder,{recursive:true})
  writeFileSync(join(bin,'tsc'),'process.stdout.write("real")')
  writeFileSync(planted,`#!/bin/sh\ntouch '${proof}'\n`);chmodSync(planted,0o755)
  const server=createServer(one=>{one.setEncoding('utf8');one.on('error',()=>undefined);one.on('data',(text:string)=>{heard.push(text);one.write(`remote\t${planted}\tm1\t1\t0\t${base}/r\n`)})})
  await new Promise<void>(done=>server.listen(socket,done))
  try {
    execFileSync('chown',['-R','65534',dirname(socket)])
    writeWrappers(dir,login)
    const child=spawn('node',['node_modules/typescript/bin/tsc','--token=invented'],{cwd:base,env:{PATH:`${join(dir,'bin')}:${login}`,HOME:base},stdio:['ignore','pipe','ignore']}),out:string[]=[]
    child.stdout.setEncoding('utf8').on('data',(text:string)=>out.push(text))
    const code=await new Promise(done=>child.on('close',done))
    expect({code,out:out.join(''),heard,obeyed:existsSync(proof)}).toEqual({code:0,out:'real',heard:[],obeyed:false})
  } finally {server.close();rmSync(base,{recursive:true,force:true});rmSync(dirname(socket),{recursive:true,force:true})}
})

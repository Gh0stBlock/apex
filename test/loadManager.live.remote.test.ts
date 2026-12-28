import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {afterAll,describe,expect,vi} from 'vitest'
import {alive,removeBundle,until} from './loadManagerFixture'
import {away,clean,HERE,live} from './loadManagerLiveHelper'

vi.setConfig({testTimeout:120_000,maxConcurrency:8})
afterAll(removeBundle)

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

import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {afterEach,expect,it} from 'vitest'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})

it('runs TypeScript configs in parallel and fails when any single config fails',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-tc-'));dirs.push(dir)
  writeFileSync(join(dir,'ok1.ts'),'export const a: number = 1\n')
  writeFileSync(join(dir,'ok2.ts'),'export const b: string = "ok"\n')
  writeFileSync(join(dir,'bad.ts'),'export const c: number = "wrong"\n')
  const makeCfg=(file:string)=>JSON.stringify({compilerOptions:{strict:true,skipLibCheck:true},files:[file]})
  const c1=join(dir,'tsconfig.ok1.json'),c2=join(dir,'tsconfig.ok2.json'),cBad=join(dir,'tsconfig.bad.json')
  writeFileSync(c1,makeCfg('ok1.ts'));writeFileSync(c2,makeCfg('ok2.ts'));writeFileSync(cBad,makeCfg('bad.ts'))
  const script=resolve(__dirname,'../scripts/typecheck.mjs')

  const ok=spawnSync(process.execPath,[script,c1,c2],{encoding:'utf8'})
  expect(ok.status,ok.stdout+ok.stderr).toBe(0)

  const fail=spawnSync(process.execPath,[script,c1,cBad,c2],{encoding:'utf8'})
  expect(fail.status).toBe(1)
  expect(fail.stderr).toContain('tsconfig.bad.json')
  expect(fail.stdout+fail.stderr).toContain('TS2322')
})

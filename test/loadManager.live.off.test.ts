import {existsSync,readdirSync,readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {afterAll,describe,expect,vi} from 'vitest'
import {removeBundle,until} from './loadManagerFixture'
import {clean,live} from './loadManagerLiveHelper'

vi.setConfig({testTimeout:120_000,maxConcurrency:6})
afterAll(removeBundle)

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

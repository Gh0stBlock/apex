import {afterEach,expect,it,vi} from 'vitest'

const fixtures=vi.hoisted(()=>({versions:new Map<string,string>(),managed:[] as {version:string;path:string}[]}))
vi.mock('node:fs',async original=>({...await original<typeof import('node:fs')>(),existsSync:(path:string)=>fixtures.versions.has(String(path))}))
vi.mock('../src/main/managedRuntimes',()=>({installedManagedRuntimes:()=>fixtures.managed,installedManagedRuntime:()=>fixtures.managed[0]?.path}))
vi.mock('node:child_process',()=>({execFile:(file:string,_args:unknown,_options:unknown,done:Function)=>done(null,fixtures.versions.get(file) ?? '__RELAIS__/usr/bin:/bin')}))
afterEach(()=>{fixtures.versions.clear();fixtures.managed=[];vi.resetModules()})

it('uses a newer prepared Codex instead of always selecting the older ChatGPT bundle',async()=>{
  const bundled='/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',managed='/engines/codex/0.166.0/arm64/codex'
  fixtures.versions.set(bundled,'codex-cli 0.163.0-alpha.10.2');fixtures.versions.set(managed,'codex-cli 0.166.0');fixtures.managed=[{version:'0.166.0',path:managed}]
  const env=await import('../src/main/env')
  expect(await env.codexBin()).toBe(managed)
  expect(await env.codexEngineVersion()).toBe('0.166.0')
  fixtures.versions.set(bundled,'codex-cli 0.170.0');env.refreshBinaryDiscovery()
  expect(await env.codexBin()).toBe(bundled)
})

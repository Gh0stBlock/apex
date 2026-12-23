import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {expect,it} from 'vitest'

const root=join(__dirname,'..'),read=(file:string)=>readFileSync(join(root,file),'utf8')

it.each(['docs/PRODUCT.md','docs/DESIGN.md','docs/THREAT-MODEL.md'])('%s stays short and only names files that exist',file=>{
  const text=read(file),paths=[...text.matchAll(/`((?:src|scripts|docs|test)\/[\w./-]+)`/g)].map(match=>match[1])
  expect(text.split('\n').length).toBeLessThanOrEqual(90)
  expect(paths.length).toBeGreaterThan(3)
  expect(paths.filter(path=>!existsSync(join(root,path)))).toEqual([])
})

it('keeps the names the threat model relies on',()=>{
  const main=read('src/main/index.ts')
  for(const name of ['credentialFiles','appSecretDirs','assertUiSender'])expect(main).toContain(`${name}`)
  expect(read('src/renderer/src/components/PermissionCard.tsx')).toContain('data-jarvis="never"')
  expect(read('src/renderer/src/jarvis/click.ts')).toContain('[data-jarvis="never"]')
})

it('refuses to open Apex windows outside a build machine',()=>{
  expect(read('scripts/smoke.cjs')).toMatch(/!process\.env\.CI\) \{\n[^}]*process\.exit\(2\)/)
})

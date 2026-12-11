import {readdirSync,readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {expect,it} from 'vitest'

// A synchronous native dialog in the main process freezes everything it serves (windows, agents, the
// iPhone link) until a person answers it. On 2026-12-04 one stayed hidden behind a Save panel while the
// screen was off and cut the iPhone off for five hours. Ask with the async variants instead.
const BLOCKING=/\b(showMessageBoxSync|showSaveDialogSync|showOpenDialogSync|showErrorBox)\s*\(/

function files(dir:string):string[] {
  return readdirSync(dir).flatMap(name=>{const path=join(dir,name);return statSync(path).isDirectory()?files(path):/\.(ts|tsx|js|cjs|mjs)$/.test(name)?[path]:[]})
}

it('never opens a blocking native dialog from the main process or the iPhone bridge',()=>{
  const offenders=[...files('src/main'),...files('iphone/mac/src')].flatMap(path=>readFileSync(path,'utf8').split('\n').map((line,i)=>BLOCKING.test(line)?`${path}:${i+1}`:'').filter(Boolean))
  expect(offenders).toEqual([])
})

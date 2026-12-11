import {mkdtempSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {expect,it} from 'vitest'
import {PullRequestOrigins} from '../src/main/pullRequestOrigins'

// Opt-in, read-only: indexes the existing native transcripts into a temporary directory. No model, network or app data write.
it.skipIf(!process.env.APEX_TRANSCRIPT_INDEX)('indexes the real transcript set and attributes PRs to the conversations that created them',async()=>{
  const transcripts=(JSON.parse(readFileSync(process.env.APEX_TRANSCRIPT_INDEX!,'utf8')) as {id:string;path:string}[]).map(({id,path})=>({id,path}))
  const origins=new PullRequestOrigins({dir:mkdtempSync(join(tmpdir(),'apex-origins-live-')),transcripts:()=>transcripts})
  let started=performance.now()
  await origins.refresh()
  const first=performance.now()-started
  started=performance.now()
  await origins.refresh()
  const second=performance.now()-started
  const expected=(process.env.APEX_EXPECTED_ORIGINS ?? '').split(',').filter(Boolean).map(pair=>pair.split('='))
  console.log(`Indexed ${transcripts.length} transcripts in ${Math.round(first)} ms; unchanged refresh ${Math.round(second)} ms.`)
  for(const [url,owner] of expected) console.log(`${url.replace('https://github.com/','')} -> ${origins.owner(url)?.slice(0,8) ?? 'unknown'} (expected ${owner})`)
  for(const [url,owner] of expected) expect(origins.owner(url)?.startsWith(owner)).toBe(true)
},300_000)

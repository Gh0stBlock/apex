// Opt-in, read-only: replays a real transcript through Apex's own history reader and checks where
// bare media names in its replies would now point. Nothing is written or sent.
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {expect,it} from 'vitest'
import {readConversation} from '../src/main/transcripts'
import {knownFileIndex,knownMediaPaths,knownMediaTarget} from '../src/shared/knownFiles'

it.skipIf(!process.env.APEX_KNOWN_FILES_TRANSCRIPT)('resolves the bare capture names of a real reply to existing files',async()=>{
  const {items}=await readConversation(process.env.APEX_KNOWN_FILES_TRANSCRIPT!)
  const known=knownFileIndex(knownMediaPaths(items))
  const names=(process.env.APEX_KNOWN_FILES_NAMES ?? '').split(',').filter(Boolean)
  const resolved=names.map(name=>{const target=knownMediaTarget(name,known);return {name,target,exists:!!target && existsSync(target.replace(/^~\//,homedir()+'/'))}})
  console.log(JSON.stringify({itemsRead:items.length,knownMediaPaths:[...known.values()].flat().length,resolved}))
  expect(resolved.every(entry=>entry.exists)).toBe(true)
},60000)

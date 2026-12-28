// Which conversations are open in another claude process right now (the official app, a terminal).
// Two processes writing the same transcript would interleave it, so Relais refuses to send there and
// offers a copy instead. Source: ~/.claude/sessions/<pid>.json, written by every running claude.

import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { claudeHome } from './env'

export interface Holder {
  pid: number
  entrypoint?: string
  name?: string
}

function processList(): Promise<Map<number, string>> {
  return new Promise((resolve,reject) => {
    execFile('/bin/ps', ['-A', '-o', 'pid=,comm='], { maxBuffer: 8 * 1024 * 1024, timeout: 5000 }, (err, stdout) => {
      if(err){reject(new Error('Impossible de vérifier les conversations ouvertes dans une autre app. Réessaie dans un instant.'));return}
      const m = new Map<number, string>()
      for (const line of String(stdout).split('\n')) {
        const match = line.match(/^\s*(\d+)\s+(.*)$/)
        if (match) m.set(Number(match[1]), match[2])
      }
      if(!m.size)reject(new Error('Liste des processus non confirmée. Aucun message envoyé.'))
      else resolve(m)
    })
  })
}

function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Only ESRCH proves the process is gone; EPERM or any unexpected error stays fail-closed.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

let cache: { at: number; ownKey: string; value: Map<string, Holder> } | null = null

export async function foreignHolders(ownPids: Set<number>, maxAgeMs = 3000): Promise<Map<string, Holder>> {
  const ownKey = [...ownPids].sort().join(',')
  if (cache && cache.ownKey === ownKey && Date.now() - cache.at < maxAgeMs) return cache.value
  const dir = join(claudeHome(), 'sessions')
  const out = new Map<string, Holder>()
  let names: string[] = []
  try {
    names = (await readdir(dir)).filter((n) => /^\d+\.json$/.test(n))
  } catch (error) {
    if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('Les sessions natives ne peuvent pas être vérifiées. Aucun message envoyé.')
  }
  const foreignNames = names.filter((n) => {
    const pid = Number(n.slice(0, -5))
    return !ownPids.has(pid) && pidAlive(pid)
  })
  if (foreignNames.length) {
    const procs = await processList()
    for (const n of foreignNames) {
      const pid = Number(n.slice(0, -5))
      const comm = procs.get(pid)
      if (!comm || !/claude/i.test(comm)) continue
      try {
        const j = JSON.parse(await readFile(join(dir, n), 'utf8'))
        if (typeof j.sessionId === 'string') out.set(j.sessionId, { pid, entrypoint: j.entrypoint, name: j.name })
      } catch (error) {
        if((error as NodeJS.ErrnoException).code!=='ENOENT')throw new Error('Une session native active ne peut pas être vérifiée. Réessaie dans un instant.')
      }
    }
  }
  cache = { at: Date.now(), ownKey, value: out }
  return out
}

import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { MAX_CODE_BYTES, sourceFileName, visibleCodeName, type CodeResult } from '../shared/codeReader'

const unavailable = { kind: 'error', reason: 'unavailable' } as const

/** Paths from the renderer are relative to the working folder resolved by the main process. */
export async function readCode(cwd: string, path: unknown, protectedPaths: string[]): Promise<CodeResult> {
  if (!isAbsolute(cwd) || typeof path !== 'string' || path.length > 4096) return unavailable
  const parts = path ? path.split('/') : []
  if (!parts.every(visibleCodeName)) return unavailable
  try {
    const root = await realpath(cwd)
    if (root.split(sep).some(part => ['.ssh', '.gnupg', '.aws', '.cache', 'keychains'].includes(part.toLowerCase()))) return unavailable
    const target = join(root, ...parts)
    if (await realpath(target) !== target) return unavailable
    const protectedRoots = await Promise.all(protectedPaths.map(p => realpath(p).catch(() => resolve(p))))
    const blocked = (candidate: string) => protectedRoots.some(p => candidate === p || candidate.startsWith(p + sep))
    if (blocked(target)) return unavailable

    const info = await lstat(target)
    if (info.isDirectory()) {
      const entries: Extract<CodeResult, {kind: 'directory'}>['entries'] = []
      let limited = false
      for await (const item of await opendir(target)) {
        if (!visibleCodeName(item.name) || blocked(join(target, item.name))) continue
        if (!item.isDirectory() && !(item.isFile() && sourceFileName(item.name))) continue
        if (entries.length === 1000) { limited = true; break }
        entries.push({ name: item.name, directory: item.isDirectory() })
      }
      if (await realpath(target) !== target) return unavailable
      entries.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name, undefined, {numeric: true}))
      return { kind: 'directory', entries, limited }
    }

    if (!info.isFile() || !sourceFileName(parts.at(-1) ?? '')) return unavailable
    if (info.size > MAX_CODE_BYTES) return {kind: 'error', reason: 'tooLarge'}
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || await realpath(target) !== target) return unavailable
      if (stat.size > MAX_CODE_BYTES) return {kind: 'error', reason: 'tooLarge'}
      const bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset)
        if (!bytesRead) return unavailable
        offset += bytesRead
      }
      const after = await file.stat()
      if (after.ctimeMs !== stat.ctimeMs || after.size !== stat.size || await realpath(target) !== target) return unavailable
      if (bytes.includes(0)) return {kind: 'error', reason: 'notText'}
      try { return {kind: 'file', text: new TextDecoder('utf-8', {fatal: true}).decode(bytes)} }
      catch { return {kind: 'error', reason: 'notText'} }
    } finally { await file.close() }
  } catch { return unavailable }
}

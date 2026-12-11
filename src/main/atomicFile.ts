// Atomic file replacement shared by every small on-disk cache and index: the content goes to a unique
// temporary file next to the target, which is then renamed over it, so a reader (or a crash) only ever
// sees the old or the new complete file, never a truncated one.
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface AtomicWriteOptions {
  /** Mode of the new file. Defaults to 0o600: Apex state is private to the user. */
  mode?: number
  /** Create the parent directory first (mode 0o700). */
  mkdir?: boolean
  /** fsync the file and its directory, so the replacement also survives a power loss. */
  durable?: boolean
}

export function writeFileAtomic(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): void {
  const { mode = 0o600, mkdir = false, durable = false } = options
  if (mkdir) mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    // 'wx' never follows or reuses an existing path, even a planted symlink.
    const fd = openSync(temporary, 'wx', mode)
    try {
      writeFileSync(fd, data)
      if (durable) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  if (durable) {
    const directory = openSync(dirname(path), 'r')
    try {
      fsyncSync(directory)
    } finally {
      closeSync(directory)
    }
  }
}

export function writeJsonAtomic(path: string, value: unknown, options?: AtomicWriteOptions): void {
  writeFileAtomic(path, JSON.stringify(value), options)
}

/** Parsed JSON content of an optional file, or undefined when it is absent or unreadable. */
export function readJsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

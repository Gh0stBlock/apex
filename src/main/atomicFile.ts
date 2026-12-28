// Atomic file replacement shared by every small on-disk cache and index: the content goes to a unique
// temporary file next to the target, which is then renamed over it, so a reader (or a crash) only ever
// sees the old or the new complete file, never a truncated one.
import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export interface AtomicWriteOptions {
  /** Mode of the new file. Defaults to 0o600: Apex state is private to the user. */
  mode?: number
  /** Create the parent directory first (mode 0o700). */
  mkdir?: boolean
  /** fsync the file and its directory, so the replacement also survives a power loss. */
  durable?: boolean
}

export interface AsyncAtomicWriteOptions extends Omit<AtomicWriteOptions, 'durable'> {
  /** Checked synchronously right before rename; returning false discards the temp file instead of replacing. */
  shouldCommit?: () => boolean
}

export interface ReadJsonOptions {
  /** Refuse symlinks and non-regular files before reading. */
  regularFile?: boolean
  /** Refuse files larger than this many bytes. */
  maxBytes?: number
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

export async function writeFileAtomicAsync(path: string, data: string | Uint8Array, options: AsyncAtomicWriteOptions = {}): Promise<boolean> {
  const { mode = 0o600, mkdir: makeDir = false, shouldCommit } = options
  if (makeDir) await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    // 'wx' never follows or reuses an existing path, even a planted symlink.
    await writeFile(temporary, data, { flag: 'wx', mode })
    if (shouldCommit && !shouldCommit()) {
      await rm(temporary, { force: true }).catch(() => undefined)
      return false
    }
    renameSync(temporary, path)
    return true
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined)
    throw error
  }
}

export function writeJsonAtomicAsync(path: string, value: unknown, options?: AsyncAtomicWriteOptions): Promise<boolean> {
  return writeFileAtomicAsync(path, JSON.stringify(value), options)
}

/** Parsed JSON content of an optional file, or undefined when it is absent or unreadable. */
export function readJsonFile(path: string, options?: ReadJsonOptions): unknown {
  try {
    if (options?.regularFile || options?.maxBytes !== undefined) {
      const info = lstatSync(path)
      if (!info.isFile() || info.isSymbolicLink() || (options.maxBytes !== undefined && info.size > options.maxBytes)) return undefined
    }
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

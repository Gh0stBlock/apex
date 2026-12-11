// Private files of the remote module (SECURITY.md sections 2 and 12): a 0700 directory and 0600
// files owned by the current user, never followed through a symlink, written atomically.

import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

function check(path: string, kind: 'dir' | 'file', mode: number): void {
  const st = lstatSync(path)
  if (st.isSymbolicLink()) throw new Error(`${path} is a symlink`)
  if (kind === 'dir' ? !st.isDirectory() : !st.isFile()) throw new Error(`${path} is not a ${kind}`)
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${path} has another owner`)
  if ((st.mode & 0o777) !== mode) throw new Error(`${path} has mode ${(st.mode & 0o777).toString(8)}, expected ${mode.toString(8)}`)
}

/** Creates the directory 0700 if missing, then checks owner, type and mode. */
export function ensurePrivateDir(dir: string): void {
  try {
    lstatSync(dir)
  } catch {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  check(dir, 'dir', 0o700)
}

/** Reads a private file, or null when it does not exist (ENOENT only). Throws when it exists but is unsafe. */
export function readPrivateFile(path: string): Buffer | null {
  try {
    lstatSync(path)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  check(dirname(path), 'dir', 0o700)
  check(path, 'file', 0o600)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Writes through a fresh 0600 temporary file (O_EXCL), fsync, then rename over the target. */
export function writePrivateFile(path: string, data: string | Uint8Array): void {
  const dir = dirname(path)
  check(dir, 'dir', 0o700)
  const tmp = join(dir, `.${randomBytes(6).toString('hex')}.tmp`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
    let off = 0
    while (off < bytes.length) off += writeSync(fd, bytes, off)
    fsyncSync(fd)
  } catch (e) {
    closeSync(fd)
    unlinkSync(tmp)
    throw e
  }
  closeSync(fd)
  renameSync(tmp, path)
}

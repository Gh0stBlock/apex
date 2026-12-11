import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'

export function fileToReveal(value: unknown, home = homedir()): string {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('Chemin de fichier invalide')
  let path = value.trim()
  if (/^file:/i.test(path)) {
    const url = new URL(path)
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost') || url.username || url.password || url.port) throw new Error('Seuls les fichiers locaux peuvent être affichés dans le Finder')
    path = fileURLToPath(url)
  }
  if (path === '~') path = home
  else if (path.startsWith('~/')) path = resolve(home, path.slice(2))
  if (!isAbsolute(path) || path.startsWith('//') || /[\u0000-\u001f\u007f]/.test(path)) throw new Error('Chemin local absolu requis')
  path = resolve(path)
  if (existsSync(path)) return path
  const withoutLine = path.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?)$/, '')
  if (withoutLine !== path && existsSync(withoutLine)) return withoutLine
  throw new Error('Fichier ou dossier introuvable')
}

type PromiseFs = Pick<typeof import('node:fs').promises, 'lstat' | 'open'>
/**
 * Opens a regular file for reading without ever blocking on a FIFO or device: lstat first, then
 * O_NOFOLLOW | O_NONBLOCK, then the opened handle must still be the same regular file.
 */
export async function openRegularFile(path: string, fs: PromiseFs, constants: typeof import('node:fs').constants): Promise<import('node:fs/promises').FileHandle> {
  const before = await fs.lstat(path)
  if (!before.isFile()) throw new Error('Choisis un fichier ordinaire.')
  const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const now = await handle.stat()
    if (!now.isFile() || now.dev !== before.dev || now.ino !== before.ino) throw new Error('Le fichier a changé pendant son ouverture.')
    return handle
  } catch (error) { await handle.close(); throw error }
}

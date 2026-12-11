import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { claudeHome } from './env'

/** Resolve an explicit composer command using the current workspace and the user's installed workflows. */
export function antigravityWorkflow(text: string, cwd: string, sharedHome = claudeHome()): string | undefined {
  const match = /^\/(spec|audit|ship|upgrade|update)(?=\s|$)/i.exec(text.trimStart())
  if (!match) return
  const name = match[1].toLowerCase() === 'update' ? 'upgrade' : match[1].toLowerCase()
  const paths: string[] = []
  let folder = cwd
  while (folder) {
    for (const config of ['.agents', '.claude']) paths.push(join(folder, config, 'skills', name, 'SKILL.md'))
    if (existsSync(join(folder, '.git')) || dirname(folder) === folder) break
    folder = dirname(folder)
  }
  paths.push(join(sharedHome, 'skills', name, 'SKILL.md'))
  for (const path of paths) {
    let fd: number
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK) }
    catch (error) {
      if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue
      throw error
    }
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.size > 256 * 1024) throw Error('Fichier de procédure illisible ou trop volumineux : ' + path)
      const buffer = Buffer.alloc(info.size)
      let offset = 0
      while (offset < buffer.length) {
        const count = readSync(fd, buffer, offset, buffer.length - offset, null)
        if (!count) break
        offset += count
      }
      const instructions = buffer.toString('utf8', 0, offset).trim()
      if (!instructions) throw Error('Procédure vide : ' + path)
      return [
        'The user invoked the following installed workflow. Resolve relative references from ' + dirname(path) + '.',
        'Follow its review stages, evidence requirements and authorization rules. Use the selected Google subscription. If a required independent agent, tool or remote environment is unavailable, identify the blocked stage. Switching accounts or using paid API credits requires a separate user request.',
        'Workflow file: ' + path, instructions
      ].join('\n\n')
    } finally { closeSync(fd) }
  }
  throw Error('Procédure /' + name + ' introuvable dans le projet ou dans les skills partagés.')
}

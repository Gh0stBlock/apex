import { pathToFileURL } from 'node:url'
import { extname, resolve, sep } from 'node:path'

/** Only the app document is trusted, not another URL that happens to share its prefix. */
export function trustedRendererUrl(value: string, rendererFile: string, devUrl?: string): boolean {
  try {
    const candidate = new URL(value)
    const expected = new URL(devUrl ?? pathToFileURL(rendererFile).href)
    if (candidate.username || candidate.password || !['apex:', 'file:', 'http:', 'https:'].includes(expected.protocol)) return false
    candidate.search = ''; candidate.hash = ''
    expected.search = ''; expected.hash = ''
    return candidate.href === expected.href
  } catch { return false }
}

export function rendererAssetPath(value: string, root: string): string {
  const url = new URL(value)
  if (url.protocol !== 'apex:' || url.hostname !== 'app' || url.username || url.password || url.port) throw new Error('Ressource invalide')
  const file = resolve(root, `.${decodeURIComponent(url.pathname)}`)
  if (!file.startsWith(resolve(root) + sep) || !['.html', '.js', '.css', '.png', '.jpg', '.jpeg', '.svg', '.ico', '.woff', '.woff2'].includes(extname(file))) throw new Error('Ressource interdite')
  return file
}

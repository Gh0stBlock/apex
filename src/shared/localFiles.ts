export const LOCAL_FILE_PREFIX = 'apex-local-file:'
type PathContext = 'code' | 'link'

/** Identify file references, not slash commands or website URLs. Resolution stays native. */
export function localFileTarget(value: unknown, cwd = '', context: PathContext = 'code'): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) return undefined
  let path = value.trim()
  if (path.startsWith(LOCAL_FILE_PREFIX)) {
    try {return localFileTarget(decodeURIComponent(path.slice(LOCAL_FILE_PREFIX.length)), cwd, 'code')} catch {return undefined}
  }
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path)
      if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost') || url.username || url.password || url.port) return undefined
      return path
    } catch {return undefined}
  }
  if (context === 'link') {
    path = path.split(/[?#]/, 1)[0]
    try {path = decodeURIComponent(path)} catch {return undefined}
  }
  if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) path = path.slice(1, -1)
  if (!path || path.startsWith('//') || /[\u0000-\u001f\u007f<>|]/.test(path) || /\s--?[A-Za-z]/.test(path)) return undefined
  if (path === '~' || path.startsWith('~/')) return path
  if (path.startsWith('/')) return path.slice(1).includes('/') || /^\/(?:Applications|Users|Volumes|Library|System|private|tmp|var|etc|opt|usr|home|mnt)$/.test(path) ? path : undefined
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || !cwd || (!cwd.startsWith('/') && !cwd.startsWith('~/'))) return undefined
  const relative = /^\.{1,2}\//.test(path) || (/^[^\s]+\.[a-z\d]{1,12}(?::\d+(?::\d+)?)?$/i.test(path) && (context === 'link' || path.includes('/')))
  return relative ? `${cwd.replace(/\/$/, '')}/${path}` : undefined
}

export interface FileReference {start: number; end: number; value: string; target: string}
export function fileReferences(text: string): FileReference[] {
  const matches: FileReference[] = []
  const pattern = /(?:file:\/\/(?:localhost)?\/|~\/|\/(?:Users|private|var|tmp|Volumes|Applications|Library|System|opt|usr|etc|home|mnt)\/)[^\s<>"'`]+/g
  for (const match of text.matchAll(pattern)) {
    const start = match.index!
    if (start > 0 && !/[\s([{:]/.test(text[start - 1])) continue
    let value = match[0].replace(/[.,;:!?]+$/, '')
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      while (value.endsWith(close) && value.split(close).length > value.split(open).length) value = value.slice(0, -1)
    }
    const target = localFileTarget(value)
    if (target) matches.push({start, end: start + value.length, value, target})
  }
  return matches
}

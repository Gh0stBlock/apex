import type {Item} from './types'

export type CodeTarget =
  | { kind: 'path'; path: string; line?: number }
  | { kind: 'snippet'; text: string; language?: string }

export type CodeResult =
  | { kind: 'directory'; entries: { name: string; directory: boolean }[]; limited: boolean }
  | { kind: 'file'; text: string }
  | { kind: 'error'; reason: 'unavailable' | 'tooLarge' | 'notText' }

export const MAX_CODE_BYTES = 512 * 1024

export function visibleCodeName(name: string): boolean {
  return !!name && (!name.startsWith('.') || ['.github', '.gitignore', '.editorconfig'].includes(name))
    && !/[\/\\\x00-\x1f\x7f]/.test(name)
    && !/^(node_modules|vendor|__pycache__|Keychains|provider-keys|auth\.json|credentials(?:\.[^.]+)?\.json)$/i.test(name)
    && !/\.vault\.json$/i.test(name)
}

export function sourceFileName(name: string): boolean {
  return visibleCodeName(name) && (/\.(?:[cm]?[jt]sx?|jsonc?|css|s[ac]ss|less|html?|xml|vue|svelte|mdx?|txt|toml|ya?ml|sql|sh|bash|zsh|fish|py|rb|go|rs|swift|[ch]|cpp|hpp|cc|cs|m|mm|java|kt|kts|lua|php|dart|scala|r|exs?|erl|fs|hs|proto|graphql|gradle|cmake|diff|patch)$/i.test(name)
    || /^(?:Dockerfile(?:\.[\w-]+)?|Makefile|Gemfile|Rakefile|Package\.swift|\.gitignore|\.editorconfig)$/i.test(name))
}

/** Only show an inline reader action for files in this conversation's working folder. */
export function codeLinkTarget(target: string, cwd: string): Extract<CodeTarget, {kind: 'path'}> | undefined {
  if (!cwd) return
  let absolute = target
  if (target.startsWith('file:')) {
    try {
      const url = new URL(target)
      if (url.host && url.host !== 'localhost') return
      absolute = decodeURIComponent(url.pathname) + url.hash
    } catch { return }
  }
  // Mac file references often use the home abbreviation shown in the conversation header.
  if (absolute.startsWith('~/') && /^\/Users\/[^/]+(?:\/|$)/.test(cwd)) {
    absolute = cwd.split('/').slice(0, 3).join('/') + absolute.slice(1)
  }
  const root = cwd.replace(/\/+$/, '') + '/'
  if (!absolute.startsWith(root)) return
  const suffix = /(?::(\d+)(?::\d+)?|#L(\d+)(?:C\d+)?)$/.exec(absolute)
  const path = absolute.slice(root.length, suffix?.index).split('/').filter(part => part !== '.')
  if (path.some(part => !visibleCodeName(part)) || !sourceFileName(path.at(-1) ?? '')) return
  return { kind: 'path', path: path.join('/'), line: suffix ? Number(suffix[1] ?? suffix[2]) : undefined }
}


/** Paths explicitly named by recent file tools, including uncommitted and newly created files. */
export function recentCodeFiles(items: readonly Item[], cwd: string): string[] {
  const paths = new Set<string>()
  function remember(value: unknown) {
    if (typeof value !== 'string' || !value || value.length > 4096 || paths.size >= 8) return
    const absolute = value.startsWith('/') || value.startsWith('~/') || value.startsWith('file:')
      ? value : cwd.replace(/\/$/, '') + '/' + value
    const target = codeLinkTarget(absolute, cwd)
    if (target) paths.add(target.path)
  }
  for (let i = items.length - 1; i >= Math.max(0, items.length - 250) && paths.size < 8; i--) {
    const item = items[i]
    if (item.kind !== 'tool' || item.isError) continue
    const input = (item.input ?? {}) as Record<string, unknown>
    if (item.name === 'CodexPatch' && Array.isArray(input.changes)) {
      for (const change of input.changes.slice(0, 32)) remember(change?.path)
    } else if (item.toolKind === 'read' || item.toolKind === 'edit' ||
      /^(Read|Edit|MultiEdit|Write|view_file|read_file|edit_file|write_file|write_to_file|(?:multi_)?replace_file_content)$/.test(item.name)) {
      remember(input.file_path ?? input.path ?? input.AbsolutePath ?? input.TargetFile ?? input.Path ?? item.location)
    }
  }
  return [...paths]
}

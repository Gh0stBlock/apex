/**
 * Collapsible sections in plain Markdown, as on GitHub:
 *   <details><summary>Title</summary>
 *
 *   Markdown content
 *
 *   </details>
 * Only these three tags are interpreted; any other raw HTML stays ignored. Unclosed sections (a reply
 * still streaming) close at the end of their container so their content stays visible.
 */
interface Node {type: string; value?: string; children?: Node[]; data?: Record<string, unknown>; position?: unknown}
interface Parser {parse(text: string): unknown}

// Bounded summary: an unclosed <summary> never makes each match rescan the rest of a long block.
const TOKEN = /<details(\s+open(?:\s*=\s*(?:"[^"]{0,64}"|'[^']{0,64}'|[^\s>]{1,64}))?)?\s*>|<\/details\s*>|<summary\s*>([\s\S]{0,2000}?)<\/summary\s*>/gi
const DETAILS_HTML = /^\s*<\/?(?:details|summary)\b/i
/** Deeper <details> tags stay plain text: hostile nesting never builds an unbounded tree. */
export const MAX_DETAILS_DEPTH = 16
const SKIP = new Set(['code', 'inlineCode', 'html', 'link', 'linkReference', 'image', 'definition', 'table'])

function stripPositions(node: Node): Node {
  delete node.position
  node.children?.forEach(stripPositions)
  return node
}

export function remarkDetails(this: Parser) {
  const parser = this
  const markdown = (text: string): Node[] => text.trim() ? (stripPositions(parser.parse(text) as Node).children ?? []) : []
  const summary = (text: string): Node => {
    const first = markdown(text.replace(/<[^>]*>/g, ''))[0]
    return {type: 'detailsSummary', data: {hName: 'summary'}, children: first?.type === 'paragraph' ? first.children ?? [] : [{type: 'text', value: text.replace(/<[^>]*>/g, '').trim()}]}
  }
  const transform = (parent: Node, depth = 0): void => {
    if (!parent.children) return
    const out: Node[] = []
    const open: Node[] = []
    let ignored = 0 // <details> tags beyond the depth cap: their </details> must not close an outer section.
    const append = (nodes: Node[]) => (open.length ? open[open.length - 1].children! : out).push(...nodes)
    const close = () => append([open.pop()!])
    for (const child of parent.children) {
      if (child.type !== 'html' || !DETAILS_HTML.test(child.value ?? '')) {
        if (!SKIP.has(child.type)) transform(child, depth + open.length)
        append([child])
        continue
      }
      const value = child.value ?? ''
      let position = 0
      for (const match of value.matchAll(TOKEN)) {
        append(markdown(value.slice(position, match.index)))
        position = match.index! + match[0].length
        const tag = match[0].toLowerCase()
        if (tag.startsWith('<details')) { if (depth + open.length >= MAX_DETAILS_DEPTH) ignored++; else open.push({type: 'details', data: {hName: 'details', hProperties: match[1] ? {open: true} : {}}, children: []}) }
        else if (tag.startsWith('</details')) { if (ignored) ignored--; else if (open.length) close() }
        else if (open.length && !open[open.length - 1].children!.some((node) => node.type === 'detailsSummary')) open[open.length - 1].children!.unshift(summary(match[2] ?? ''))
        else append(markdown((match[2] ?? '').replace(/<[^>]*>/g, ''))) // A stray or second summary stays readable as text.
      }
      append(markdown(value.slice(position)))
    }
    while (open.length) close()
    parent.children = out
  }
  return (root: Node) => transform(root)
}

import {fileReferences, LOCAL_FILE_PREFIX} from '../../../shared/localFiles'

interface MarkdownNode {type: string; value?: string; url?: string; children?: MarkdownNode[]}

/** Link prose paths without touching code blocks, existing links or image destinations. */
export function remarkLocalFiles() {
  return (root: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (['code','inlineCode','link','linkReference','image','definition','html'].includes(node.type) || !node.children) return
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text' || !child.value) {visit(child); return [child]}
        const references = fileReferences(child.value)
        if (!references.length) return [child]
        const result: MarkdownNode[] = []
        let cursor = 0
        for (const reference of references) {
          if (reference.start > cursor) result.push({type:'text',value:child.value.slice(cursor,reference.start)})
          result.push({type:'link',url:LOCAL_FILE_PREFIX + encodeURIComponent(reference.target),children:[{type:'text',value:reference.value}]})
          cursor = reference.end
        }
        if (cursor < child.value.length) result.push({type:'text',value:child.value.slice(cursor)})
        return result
      })
    }
    visit(root)
  }
}

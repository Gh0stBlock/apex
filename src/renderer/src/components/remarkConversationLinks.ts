import {conversationReferences} from '../../../shared/conversationLinks'
interface Node {type:string;value?:string;url?:string;children?:Node[]}
/** Link bare references in visible prose, never inside code, existing links, images or HTML. */
export function remarkConversationLinks() {
  return (root:Node)=>{
    const visit=(node:Node)=>{
      if(!node.children || ['code','inlineCode','link','linkReference','image','definition','html'].includes(node.type))return
      node.children=node.children.flatMap(child=>{
        if(child.type!=='text' || !child.value){visit(child);return [child]}
        const refs=conversationReferences(child.value)
        if(!refs.length)return [child]
        const nodes:Node[]=[];let position=0
        for(const ref of refs){if(ref.start>position)nodes.push({type:'text',value:child.value.slice(position,ref.start)});nodes.push({type:'link',url:ref.url,children:[{type:'text',value:ref.url}]});position=ref.end}
        if(position<child.value.length)nodes.push({type:'text',value:child.value.slice(position)})
        return nodes
      })
    }
    visit(root)
  }
}

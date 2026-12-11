import {LOCAL_FILE_PREFIX,localFileTarget} from '../../../shared/localFiles'
import {localMediaType} from '../../../shared/localMedia'
import {knownMediaTarget,type KnownFiles} from '../../../shared/knownFiles'

interface Node {type:string;value?:string;url?:string;alt?:string;children?:Node[];data?:{hProperties?:Record<string,unknown>}}

/** A single explicit directory in a block scopes the references that follow in this message/section. */
function outputDirectory(node:Node,cwd:string):string|null|undefined {
  const paths=new Set<string>()
  const text=(value:Node):string=>value.value ?? (value.children ?? []).map(text).join(' ')
  const prose=(value:Node):string=>['inlineCode','link','image'].includes(value.type)?'':value.value ?? (value.children ?? []).map(prose).join(' ')
  const blockText=text(node)
  const excluded=/\b(?:ignore|avoid|skip|exclude|excluding|not|ignorer|éviter|sauf)\b|\bne\b[^:]*\bpas\b/i.test(prose(node))
  const outputLabel=/(?:\b(?:files?|outputs?)\s*:|\b(?:files?|outputs?)\s+(?:(?:are|is)\s+)?(?:in|under|at)\b|\b(?:folder|directory)\s*:|\b(?:saved|written|generated|created)\s+(?:in|under|to)\b|\bfichiers?\s+(?:sont\s+)?dans\b|\b(?:dossier|répertoire)\s*:)/i.test(blockText)
  // A directory callout is not limited to a noun such as "files": versions, clips and exports work too.
  const directoryCallout=/:\s*$/.test(blockText) && /(?:^|\s)(?:dans|sous|in|under|inside|at|into|à)\s+/i.test(blockText)
  const introduced=!excluded && (outputLabel || directoryCallout)
  const collect=(child:Node)=>{
    if(['code','html','image','definition'].includes(child.type))return
    if(child.type==='inlineCode' || child.type==='link') {
      const value=child.type==='inlineCode'?child.value:child.url
      const displayed=child.type==='inlineCode'?child.value:text(child)
      let path=localFileTarget(value,cwd,child.type==='inlineCode'?'code':'link')
      if(!path)return
      if(/^file:/i.test(path)) {try {path=decodeURIComponent(new URL(path).pathname)}catch{return}}
      // A trailing slash is unambiguous. Without it require an output-folder introduction and no file extension.
      const leaf=path.replace(/\/$/,'').split('/').at(-1) ?? ''
      const index=displayed?blockText.lastIndexOf(displayed):-1
      const locationAtEnd=!excluded && index>=0 && /^[\s:.,;)]*$/.test(blockText.slice(index+displayed!.length)) && /(?:^|\s)(?:dans|sous|in|under|inside|at|into|à)\s*[:(]*\s*$/i.test(blockText.slice(0,index))
      const standalone=!!displayed && !blockText.replace(displayed,'').replace(/[\s:.,]/g,'')
      if((path.endsWith('/') && (introduced || locationAtEnd || standalone)) || ((introduced || locationAtEnd) && leaf && !leaf.includes('.'))) {
        const directory=path.replace(/\/+$/,'') || '/'
        paths.add(directory==='~'?'~/':directory)
      }
      return
    }
    for(const nested of child.children ?? [])collect(nested)
  }
  collect(node)
  return paths.size>1?null:paths.size===1?[...paths][0]:undefined
}

/** Add bounded previews beside local references; keep code fences and external URLs untouched. */
export function remarkMediaPreviews({cwd='',known}:{cwd?:string;known?:KnownFiles}={}) {
  return (root:Node)=>{
    const seen=new Set<string>()
    const target=(node:Node,base:string)=>{
      const value=node.type==='inlineCode'?node.value:node.url
      // An explicitly named output folder wins. Otherwise a bare media name uses the path the agent
      // actually mentioned in this conversation, rather than assuming the working folder.
      const mentioned=base===cwd?knownMediaTarget(value,known):undefined
      const path=mentioned ?? localFileTarget(value,base,node.type==='inlineCode'?'code':'link') ?? (node.type==='inlineCode' && typeof value==='string' && localMediaType(value)?localFileTarget(value,base,'link'):undefined)
      return path && localMediaType(path)?path:undefined
    }
    const scan=(node:Node,previews:Node[],base:string)=>{
      if(['code','html','definition'].includes(node.type))return
      if(['image','link','inlineCode'].includes(node.type)) {
        // Lift linked images out of the link: a preview's controls must not be nested in another link/button.
        if(node.type==='link')for(const child of node.children ?? [])if(child.type==='image') {
           const imagePath=target(child,base)
          if(imagePath && !seen.has(imagePath) && seen.size<8){seen.add(imagePath);previews.push({type:'image',url:LOCAL_FILE_PREFIX+encodeURIComponent(imagePath),alt:child.alt})}
          child.type='text';child.value=child.alt || imagePath || 'Image';delete child.url;delete child.alt
        }
        const path=target(node,base)
        if(!path)return
        if(node.type==='inlineCode')node.data={...node.data,hProperties:{...node.data?.hProperties,'data-local-file-target':path}}
        if(node.type==='link')node.url=LOCAL_FILE_PREFIX+encodeURIComponent(path)
        const known=seen.has(path) || seen.size>=8
        if(node.type==='image') {
          node.url=LOCAL_FILE_PREFIX+encodeURIComponent(path)
          if(known){node.type='link';node.children=[{type:'text',value:node.alt || path}];delete node.alt}
          else seen.add(path)
        } else if(!known) {
          seen.add(path);previews.push({type:'image',url:LOCAL_FILE_PREFIX+encodeURIComponent(path),alt:path.split('/').at(-1)})
        }
        return
      }
      for(const child of node.children ?? [])scan(child,previews,base)
    }
    const visit=(node:Node,inherited=cwd)=>{
      if(!node.children)return
      let base=inherited
      node.children=node.children.flatMap(child=>{
        if(['paragraph','heading','table'].includes(child.type)) {
          if(child.type==='heading')base=cwd
          const directory=outputDirectory(child,base)
          if(directory!==undefined)base=directory ?? cwd
          const previews:Node[]=[];scan(child,previews,base)
          return previews.length?[child,{type:'paragraph',data:{hProperties:{'data-media-gallery':true}},children:previews}]:[child]
        }
        if(['root','list','listItem','blockquote'].includes(child.type))visit(child,base)
        return [child]
      })
    }
    visit(root)
  }
}

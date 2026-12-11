export const REVEAL_MAIN_CONVERSATION='apex:reveal-main-conversation'
const validId=(id:unknown):id is string=>typeof id==='string' && id.length>0 && id.length<=180 && !/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069/\\?#]/.test(id) && id!=='.' && id!=='..'
/** Local conversation identity only. No filesystem path, account credential or navigation authority. */
export function conversationLink(id:unknown):string|undefined {
  if(!validId(id))return undefined
  try{return `apex://conversation/${encodeURIComponent(id).replace(/[!'()*.]/g,char=>`%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`}catch{return undefined}
}
export function conversationLinkId(value:unknown):string|undefined {
  if(typeof value!=='string' || value.length>2048)return undefined
  const match=/^apex:\/\/conversation\/([^\s/?#]+)$/i.exec(value)
  if(!match)return undefined
  try{const id=decodeURIComponent(match[1]);return validId(id)?id:undefined}catch{return undefined}
}
export interface ConversationReference {start:number;end:number;url:string;id:string}
/** Recognize generated bare links in prose, keeping punctuation and unrelated URLs outside the link. */
export function conversationReferences(text:string):ConversationReference[] {
  const refs:ConversationReference[]=[],pattern=/(?<![\w/:])apex:\/\/conversation\/[A-Za-z0-9%_~-]+/gi
  for(const match of text.matchAll(pattern)){
    const after=text[match.index+match[0].length]
    if(after && /[/?#\p{L}\p{N}]/u.test(after))continue
    const id=conversationLinkId(match[0]);if(!id)continue
    refs.push({start:match.index,end:match.index+match[0].length,url:match[0],id})
    if(refs.length>=100)break
  }
  return refs
}

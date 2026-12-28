/** Local title/folder matching only: no transcript reads or model calls on each keystroke. */
export const conversationSearchText=(value:string)=>value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase().trim()
// One normalized text per conversation and one split of the query: each keystroke compares thousands of titles.
const searchTexts=new WeakMap<object,{title:string;cwd:string;text:string}>()
let lastQuery={query:'',terms:[] as string[]}
export function matchesConversationSearch(session:{title:string;cwd:string},query:string):boolean {
  let known=searchTexts.get(session)
  if(!known || known.title!==session.title || known.cwd!==session.cwd) searchTexts.set(session,known={title:session.title,cwd:session.cwd,text:conversationSearchText(`${session.title}\n${session.cwd}`)})
  if(lastQuery.query!==query) lastQuery={query,terms:conversationSearchText(query).split(/\s+/).filter(Boolean)}
  const {text}=known
  return lastQuery.terms.every(term=>text.includes(term))
}
export interface ConversationSearchHit {sessionId:string;itemId?:string;kind:'user'|'text';snippet:string;anchor:string}
export interface ConversationSearchPage {hits:ConversationSearchHit[];checked:number;total:number;cursor?:string;limited:boolean}
export interface AiConversationSearchHit {sessionId:string;reason:string;archived?:boolean}
export interface AiConversationSearchResult {query:string;hits:AiConversationSearchHit[];provider?:'claude'|'antigravity'|'codex';model?:string}
export interface AiConversationSearchOptions {archived?:boolean;language?:'fr'|'en'}
export function searchSnippet(text:string,query:string):string {
  const flat=text.replace(/\s+/g,' ').trim(),term=conversationSearchText(query).split(/\s+/)[0] ?? '',index=conversationSearchText(flat).indexOf(term),start=Math.max(0,index-64)
  return `${start?'…':''}${flat.slice(start,start+240)}${flat.length>start+240?'…':''}`
}
export function searchItemMatches(item:{id:string;kind:string;text?:string},hit:Pick<ConversationSearchHit,'itemId'|'anchor'>):boolean {
  return ['user','text'].includes(item.kind) && (!!hit.itemId && item.id===hit.itemId || !!item.text && conversationSearchText(item.text).includes(conversationSearchText(hit.anchor)))
}

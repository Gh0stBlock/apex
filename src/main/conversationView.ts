import type {ConversationOpenOptions} from '../shared/history'
import type {ConversationSnapshot,SessionSummary} from '../shared/types'

interface Source {
  snapshot(id:string,options:ConversationOpenOptions):Promise<ConversationSnapshot>
  summaries():SessionSummary[]
}
interface Versions {summary:(value:SessionSummary)=>SessionSummary;sequence:(id:string)=>number|undefined}
/** Window read boundary, separate from Electron so its metadata contract can be exercised end to end. */
export async function readConversationView(source:Source,id:string,options:ConversationOpenOptions={},versions:Versions={summary:value=>value,sequence:()=>undefined}):Promise<ConversationSnapshot & {summary:SessionSummary}> {
  // List-derived placement must be identical to boot/catalog metadata, including PR-inferred groups.
  const snapshot=await source.snapshot(id,options),current=source.summaries().find(summary=>summary.id===id)
  if(!current)throw new Error('Conversation introuvable.')
  const summary=versions.summary(current)
  return {...snapshot,status:summary.status,summary,revision:summary.revision,eventSequence:versions.sequence(id) ?? snapshot.eventSequence}
}

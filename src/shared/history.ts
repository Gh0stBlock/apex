export const DEFAULT_HISTORY_ITEMS=600
export const MAX_HISTORY_ITEMS=6000
export interface ConversationOpenOptions {limit?:number;olderCursor?:string}
export interface HistoryState {limit:number;hasMore:boolean;cursor?:string;limited?:boolean}
export function historyLimit(value:unknown):number {
  return typeof value==='number' && Number.isSafeInteger(value)?Math.max(DEFAULT_HISTORY_ITEMS,Math.min(MAX_HISTORY_ITEMS,value)):DEFAULT_HISTORY_ITEMS
}

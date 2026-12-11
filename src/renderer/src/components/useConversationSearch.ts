import {useEffect,useState} from 'react'
import type {ConversationSearchHit} from '../../../shared/conversationSearch'
import {api} from '../store'
interface Results {query:string;hits:Map<string,ConversationSearchHit>;loading:boolean;checked:number;total:number;limited:boolean;error?:string}
export function useConversationSearch(query:string,archived:boolean,revision=0):Results {
  const [state,setState]=useState<Results>({query:'',hits:new Map(),loading:false,checked:0,total:0,limited:false})
  useEffect(()=>{
    let disposed=false
    setState({query,hits:new Map(),loading:!!query && typeof api.searchConversations==='function',checked:0,total:0,limited:false})
    if(typeof api.searchConversations!=='function')return
    if(!query){void api.searchConversations('').catch(()=>{});return}
    const timer=window.setTimeout(async()=>{
      let cursor:string|undefined,limited=false
      const hits=new Map<string,ConversationSearchHit>()
      try {do {
        const page=await api.searchConversations(query,{archived,cursor})
        if(disposed)return
        for(const hit of page.hits)hits.set(hit.sessionId,hit)
        limited ||=page.limited;cursor=page.cursor
        if(hits.size>=500 && cursor){limited=true;cursor=undefined}
        setState({query,hits:new Map(hits),loading:!!cursor,checked:page.checked,total:page.total,limited})
      }while(cursor && !disposed)}catch(error){if(!disposed)setState(previous=>({...previous,loading:false,error:(error as Error).message}))}
    },250)
    return()=>{disposed=true;window.clearTimeout(timer)}
  },[query,archived,revision])
  return state.query===query?state:{query,hits:new Map(),loading:!!query,checked:0,total:0,limited:false}
}

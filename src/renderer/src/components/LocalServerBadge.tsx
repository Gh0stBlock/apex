import {useEffect,useState,type RefObject} from 'react'
import {listeningLocalServers,localServerIndicator,type LocalServerSnapshot} from '../../../shared/localServers'
import {api,openLocalServer} from '../store'
import {useI18n} from '../i18n'
import {badgePoller,useActivityRefresh} from './badgePolling'

const localServerPolling=badgePoller<LocalServerSnapshot>(60_000,ids=>api.localServersBatch(ids))

export function useLocalServers(row:RefObject<HTMLElement|null>,id:string,activityAt:number,groupCount=0):LocalServerSnapshot|null {
  const [result,setResult]=useState<{id:string;snapshot:LocalServerSnapshot}|null>(null)
  useEffect(()=>{
    const element=row.current
    if(!element)return
    return localServerPolling.watch(element,id,next=>setResult(previous=>next.ok
      ? next.value.servers.length?{id,snapshot:next.value}:null
      : previous?.id===id?{id,snapshot:{...previous.snapshot,unavailable:true,servers:previous.snapshot.servers.map(server=>({...server,state:'unknown' as const}))}}:null))
  },[row,id])
  useActivityRefresh(localServerPolling,id,`${activityAt}:${groupCount}`)
  return result?.id===id?result.snapshot:null
}

function ServerIcon({state}:{state:'listening'|'stopped'|'unknown'}) {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
    <rect x="2" y="2.5" width="12" height="8" rx="1.5"/><path d="M8 10.5v3M5 13.5h6"/>
    {state==='listening'?<circle cx="11.5" cy="5" r="1" fill="currentColor" stroke="none"/>:state==='stopped'?<path d="m4 8 8-4"/>:<path d="M7 5a1 1 0 0 1 2 0c0 .8-1 .8-1 1.7M8 8h.01"/>}
  </svg>
}

export function LocalServerBadge({snapshot,onOpen}:{snapshot:LocalServerSnapshot|null;onOpen?:(port:number)=>void}) {
  const {t,language}=useI18n()
  if(!snapshot?.servers.length)return null
  const state=snapshot.unavailable?'unknown':localServerIndicator(snapshot.servers)
  const labels={listening:t('Port en écoute','Port listening'),stopped:t('Arrêté','Stopped'),unknown:t('État non vérifié','Status unverified')}
  const title=[t('Serveurs locaux de ce fil ou de son groupe','Local servers associated with this conversation or group'),...snapshot.servers.map(server=>[
    `${labels[server.state]} · localhost:${server.port} · ${server.command} · PID ${server.pid}`,
    server.conversations.map(conversation=>`${conversation.title} : ${conversation.association==='process'?t('lancement attribué à ce fil','launch attributed to this conversation'):t('adresse référencée, dossier vérifié','referenced address, verified folder')}`).join('\n')
  ].join('\n')),t('Dernière vérification','Last checked')+' : '+new Date(snapshot.checkedAt).toLocaleTimeString(language==='en'?'en-GB':'fr-FR'),...(snapshot.unavailable?[t('Observation indisponible. Les serveurs ne sont pas supposés arrêtés.','Observation unavailable. Servers are not assumed stopped.')]:[]),...(snapshot.truncated?[t('Liste partielle','Partial list')]:[]),t('Un port en écoute ne confirme pas le bon fonctionnement de l’application.','A listening port does not confirm application health.')].join('\n')
  const listening=listeningLocalServers(snapshot),count=state==='listening' && listening.length?listening.length:snapshot.servers.length
  const content=<><ServerIcon state={state}/>{count>1 && <span>{count}</span>}</>
  if(onOpen && listening.length) {
    const label=`${t(`Ouvrir localhost:${listening[0].port} dans le navigateur à droite`,`Open localhost:${listening[0].port} in the right browser`)}\n${title}`
    return <button type="button" className={`row-server row-server-link ${state}`} data-server-state={state} aria-label={label} title={label} draggable={false}
      onClick={event=>{event.stopPropagation();onOpen(listening[0].port)}} onDoubleClick={event=>event.stopPropagation()}>{content}</button>
  }
  return <span className={`row-server ${state}`} data-server-state={state} role="img" tabIndex={0} aria-label={title} title={title}>{content}</span>
}

export function LocalServerLinks({snapshot,conversationId}:{snapshot:LocalServerSnapshot|null;conversationId:string}) {
  const {t}=useI18n(),servers=listeningLocalServers(snapshot)
  if(!servers.length)return null
  return <span className="conversation-server-links no-drag" role="group" aria-label={t('Serveurs locaux en écoute','Listening local servers')}>
    {servers.map(server=><button type="button" key={server.port} className="conversation-server-link" title={t(`Ouvrir localhost:${server.port} dans le navigateur à droite`,`Open localhost:${server.port} in the right browser`)}
      aria-label={t(`Ouvrir localhost:${server.port} dans le navigateur à droite`,`Open localhost:${server.port} in the right browser`)} onClick={()=>void openLocalServer(conversationId,server.port)}>
      <ServerIcon state="listening"/><span>localhost:{server.port}</span><span aria-hidden="true">↗</span>
    </button>)}
  </span>
}

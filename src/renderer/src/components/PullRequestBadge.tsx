import {useEffect, useState, type RefObject} from 'react'
import {pullRequestIndicator, type PullRequestSnapshot, type PullRequestState} from '../../../shared/pullRequests'
import {api} from '../store'
import {useI18n} from '../i18n'
import {hourMinute} from '../time'
import {badgePoller,useActivityRefresh} from './badgePolling'

const pullRequestPolling=badgePoller<PullRequestSnapshot>(60_000,ids=>api.pullRequestsBatch(ids))

export function usePullRequests(row:RefObject<HTMLDivElement | null>,id:string,activityAt:number):PullRequestSnapshot | null {
  const [snapshot,setSnapshot]=useState<PullRequestSnapshot | null>(null)
  useEffect(()=>{
    const element=row.current
    if(!element) return
    return pullRequestPolling.watch(element,id,result=>setSnapshot(previous=>result.ok ? result.value.pullRequests.length || result.value.unavailable ? result.value : null : previous ? {...previous,pullRequests:previous.pullRequests.map(pr=>({...pr,stale:true}))} : null))
  },[row,id])
  useActivityRefresh(pullRequestPolling,id,activityAt)
  return snapshot
}

export function PullRequestBadge({snapshot}:{snapshot:PullRequestSnapshot | null}) {
  const {t,language}=useI18n()
  if(!snapshot || (!snapshot.pullRequests.length && !snapshot.unavailable)) return null
  const state=pullRequestIndicator(snapshot)
  const names:Record<PullRequestState,string>={open:t('ouverte','open'),draft:t('brouillon','draft'),closed:t('fermée','closed'),merged:t('fusionnée','merged')}
  const title=[t('PR référencées dans ce fil (liens récents)','PRs referenced in this conversation (recent links)'),...snapshot.pullRequests.map(pr=>{
    const checked=hourMinute(pr.checkedAt,language)
    return `${pr.repository} #${pr.number} · ${names[pr.state]}${pr.stale?` (${t('dernier état connu, vérification indisponible','last known state, verification unavailable')})`:''}\n${pr.head} → ${pr.base} · ${t('vérifiée à','checked at')} ${checked}`
  }),...(snapshot.unavailable?[t(`${snapshot.unavailable} PR non vérifiable sur GitHub`,`${snapshot.unavailable} PR unavailable on GitHub`)]:[]),t('Une fusion ne confirme pas un déploiement en production.','A merge does not confirm a production deployment.')].join('\n')
  const count=snapshot.pullRequests.length+snapshot.unavailable
  return <span className={`row-pr ${state}`} data-pr-state={state} title={title} aria-label={title} role="img" tabIndex={0}>
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {state==='merged' ? <><circle cx="4" cy="3" r="1.5"/><circle cx="4" cy="13" r="1.5"/><circle cx="12" cy="11" r="1.5"/><path d="M4 4.5v7M4 6c0 3 8 1 8 3.5"/></> : state==='unknown' ? <><circle cx="8" cy="8" r="5.5"/><path d="M6.5 6a1.6 1.6 0 1 1 2.2 1.5c-.7.3-.7.7-.7 1.5M8 11h.01"/></> : state==='mixed' ? <><circle cx="3" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="13" cy="8" r="1"/></> : <><circle cx="4" cy="3" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 11.5V6a3 3 0 0 0-3-3H8" strokeDasharray={state==='draft'?'2 2':undefined}/>{state==='closed'?<path d="m10 10 4 4m0-4-4 4"/>:<circle cx="12" cy="13" r="1.5"/>}</>}
    </svg>
    {count>1 && <span>{count}</span>}
  </span>
}

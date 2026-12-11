import {useEffect,useState} from 'react'
import type {GroupStatusSnapshot,GroupPullRequest} from '../../../shared/groupStatus'
import {api} from '../store'
import {useI18n} from '../i18n'

const cache=new Map<string,{signature:string;snapshot:GroupStatusSnapshot}>()
export function resetGroupStatusCache():void {cache.clear()}

export function useGroupStatus(id:string,signature:string) {
  const [result,setResult]=useState<{id:string;signature:string;snapshot?:GroupStatusSnapshot;failed?:boolean}>()
  useEffect(()=>{
    let active=true,busy=false,timer:number|undefined
    async function refresh() {
      if(document.hidden || !active || busy)return
      busy=true
      const known=cache.get(id)
      try {
        const snapshot=known?.signature===signature && Date.now()-known.snapshot.checkedAt<15_000
          ?known.snapshot:await api.groupStatus(id)
        if(!active)return
        cache.delete(id);cache.set(id,{signature,snapshot})
        if(cache.size>64)cache.delete(cache.keys().next().value!)
        setResult({id,signature,snapshot})
      } catch {if(active)setResult({id,signature,snapshot:known?.signature===signature?known.snapshot:undefined,failed:true})}
      finally {
        busy=false
        if(active && !document.hidden)timer=window.setTimeout(refresh,60_000)
      }
    }
    function visible(){window.clearTimeout(timer);if(!document.hidden)void refresh()}
    void refresh()
    document.addEventListener('visibilitychange',visible)
    return ()=>{active=false;window.clearTimeout(timer);document.removeEventListener('visibilitychange',visible)}
  },[id,signature])
  const known=cache.get(id)
  return result?.id===id && result.signature===signature?result:{failed:false,snapshot:known?.signature===signature?known.snapshot:undefined}
}

export function GroupMergeProgress({snapshot}:{snapshot?:GroupStatusSnapshot}) {
  const {t}=useI18n()
  if(!snapshot)return null
  const prs=new Map<string, Pick<GroupPullRequest,'url'|'state'|'stale'>>()
  for(const row of snapshot.members)if(row.pr)prs.set(row.pr.url.toLowerCase(),row.pr)
  for(const pr of snapshot.pullRequests ?? [])prs.set(pr.url.toLowerCase(),pr)
  if(!prs.size)return null
  const values=[...prs.values()],merged=values.filter(pr=>pr.state==='merged').length
  const unknown=values.filter(pr=>!pr.state || (pr.stale && pr.state!=='merged')).length
  const label=t(`${merged} / ${prs.size} PR fusionnées`,`${merged} / ${prs.size} PRs merged`)
  return <div className="group-merge-progress">
    <progress value={merged} max={prs.size} aria-label={label}/>
    <span>{label}</span>{unknown>0 && <small>{t(`${unknown} à vérifier`,`${unknown} unverified`)}</small>}
  </div>
}
function countSnapshotPrs(snapshot?:GroupStatusSnapshot):number {
  if(!snapshot)return 0
  const urls=new Set<string>()
  for(const row of snapshot.members)if(row.pr)urls.add(row.pr.url.toLowerCase())
  for(const pr of snapshot.pullRequests ?? [])urls.add(pr.url.toLowerCase())
  return urls.size
}

export function OrganizerMergeProgress({id,signature}:{id:string;signature:string}) {
  const {snapshot,failed}=useGroupStatus(id,signature)
  const {t}=useI18n()
  if(!failed && countSnapshotPrs(snapshot)===0)return null
  return <div className="organizer-progress"><GroupMergeProgress snapshot={snapshot}/>{failed && <small>{t('Actualisation GitHub indisponible','GitHub refresh unavailable')}</small>}</div>
}

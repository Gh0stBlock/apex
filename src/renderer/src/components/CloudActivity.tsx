import {useEffect,useRef,useState} from 'react'
import type {CloudTask,CloudTaskSnapshot} from '../../../shared/cloudTasks'
import {api,useApp} from '../store'
import {useI18n} from '../i18n'
import './cloud-activity.css'

const hasActiveCloudTasks=(tasks:CloudTask[])=>tasks.some(task=>task.state!=='reported' && task.state!=='error')

/** The local launcher can finish while remote workers continue. Keep their observations separate. */
export function CloudActivity({sessionId}:{sessionId:string}) {
  const {t,language}=useI18n(),accounts=useApp(s=>s.accounts)
  const [snapshot,setSnapshot]=useState<CloudTaskSnapshot>({tasks:[]}),[loading,setLoading]=useState(false),[error,setError]=useState('')
  const [expanded,setExpanded]=useState(false)
  const refreshRef=useRef<()=>void>(()=>{})
  const needsPoll=hasActiveCloudTasks(snapshot.tasks)

  useEffect(()=>{
    let active=true,busy=false
    setSnapshot({tasks:[]});setError('')
    const load=async(refresh:boolean)=>{
      if(busy || !active)return
      busy=true
      if(active)setLoading(true)
      try {
        const next=await api.cloudTasks(sessionId,refresh)
        if(active){setSnapshot(next);setError('')}
        return next
      }catch(e){if(active)setError((e as Error).message)}
      finally{busy=false;if(active)setLoading(false)}
    }
    refreshRef.current=()=>{void load(true)}
    void load(false).then(next=>{if(active && next && hasActiveCloudTasks(next.tasks) && !document.hidden)void load(true)})
    const unsubscribe=api.onEvent?.(event=>{
      if(!active || event.type!=='cloud-tasks' || event.sessionId!==sessionId)return
      setSnapshot(event.snapshot)
      if(hasActiveCloudTasks(event.snapshot.tasks) && !document.hidden) void load(true)
    })
    return()=>{active=false;unsubscribe?.()}
  },[sessionId])

  // Poll only while at least one tracked cloud task is non-terminal; stop completely at 0 tasks or all reported/error.
  useEffect(()=>{
    if(!needsPoll)return
    const timer=window.setInterval(()=>{if(!document.hidden)refreshRef.current()},45_000)
    return()=>window.clearInterval(timer)
  },[sessionId,needsPoll])

  const tasks=snapshot.tasks
  if(!tasks.length && !error)return null
  const reports=tasks.filter(task=>task.state==='reported' && !task.error).length
  const date=(value?:number)=>value?new Intl.DateTimeFormat(language==='en'?'en-GB':'fr-FR',{dateStyle:'short',timeStyle:'medium'}).format(value):t('Non fourni','Not provided')
  return <section className="cloud-activity" aria-label={t('Activité cloud','Cloud activity')}>
    <div className="cloud-activity-head">
      <button type="button" aria-expanded={expanded} aria-controls={`cloud-${sessionId}`} onClick={()=>setExpanded(!expanded)}>
        <span aria-hidden="true">{expanded?'▾':'▸'}</span> Cloud · {tasks.length} {t('sessions suivies','tracked sessions')} · {reports} {t('rapports','reports')}
      </button>
      <button type="button" disabled={loading} onClick={()=>refreshRef.current()}>{loading?t('Lecture…','Reading…'):t('Actualiser','Refresh')}</button>
    </div>
    {expanded && <div id={`cloud-${sessionId}`} className="cloud-activity-body">
      <p className="small muted">{t('Sessions découvertes dans ce fil, relances comprises. Le processus local peut être terminé tandis que les workflows cloud continuent. Une session sans rapport reste à vérifier.','Sessions discovered in this thread, including retries. The local process can finish while cloud workflows continue. A session without a report still needs verification.')}</p>
      {error && <p role="alert">{error}</p>}
      <ul>{tasks.map(task=><li key={task.id}>
        <div className="cloud-task-heading"><button type="button" className="cloud-session-link" onClick={()=>void api.openExternal(task.url)}>{accounts.find(account=>account.id===task.accountId)?.letter ?? '?'} · {task.id.slice(-8)} ↗</button>
          <span>{task.error?t('Lecture indisponible','Read unavailable'):task.state==='reported'?t('Rapport disponible','Report available'):task.state==='error'?t('Erreur signalée','Error reported'):task.state==='activity'?t('Activité observée','Activity observed'):t('Statut non confirmé','Status unconfirmed')}</span></div>
        <div className="small muted">{t('Dernier événement visible','Last visible event')} : {date(task.lastActivityAt)} · {t('Dernière lecture','Last read')} : {date(task.checkedAt)}</div>
        {task.detail && <p className="cloud-task-detail">{task.detail}</p>}
        {task.error && <p className="small">{task.error}</p>}
        {task.report && <details><summary>{task.state==='reported'?t('Lire le rapport reçu','Read received report'):t('Lire le rapport précédent','Read earlier report')}</summary><p className="cloud-task-report">{task.report}</p><small className="muted">{t('Extrait du journal officiel, le lien ouvre la session complète.','Excerpt from the official log. The link opens the full session.')}</small></details>}
      </li>)}</ul>
    </div>}
  </section>
}

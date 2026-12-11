import {useId,useMemo,useState} from 'react'
import type {ConversationActivity} from '../../../shared/activity'
import type {ConversationTurn} from '../../../shared/process'
import {releaseProgress,updaterProgress} from '../../../shared/releaseProgress'
import type {UpdateView} from '../../../shared/updates'
import {useI18n} from '../i18n'
import {IconCheck,IconChevronDown,IconClock,IconX} from './icons'
import './release-progress.css'

export function ReleaseProgress({turn,activity,updates}:{turn?:ConversationTurn;activity:ConversationActivity;updates?:UpdateView}) {
  const {t,language}=useI18n(),[expanded,setExpanded]=useState(false),detailsId=useId()
  const reported=useMemo(()=>releaseProgress(turn,activity),[turn,activity])
  const view=updaterProgress(updates,language) ?? reported
  if(!view)return null
  const title=view.kind==='upgrade'?t('Upgrade','Upgrade'):t('Mise en production','Deployment')
  const state=view.state==='waiting'?t('En attente de toi','Waiting for you'):view.state==='error'?t('À vérifier','Needs attention'):view.state==='paused'?t('En pause','Paused'):view.state==='completed'?t('Plan terminé','Plan completed'):view.current ?? t('En cours','In progress')
  const count=view.total?t(`${view.completed}/${view.total} étapes`,`${view.completed}/${view.total} steps`):t('Étapes non fournies','Steps not reported')
  const hint=view.source==='updater'?t('Étapes de vérification du paquet réellement exécutées par Apex.','Package verification steps actually performed by Apex.'):t('Étapes du plan tenu à jour par l’assistant. Leur nombre mesure le travail déclaré, pas le temps restant ni la disponibilité du site.','Steps in the assistant’s reported plan. Counts measure reported work, not time remaining or site availability.')
  return <section className="release-progress" data-state={view.state} data-source={view.source} aria-label={t('Progression de la livraison','Release progress')} title={hint}>
    <div className="release-progress-heading"><strong>{title}{view.version && <span> {view.version}</span>}</strong>
      <span className="release-progress-count">{count}</span>
      {view.total>0 && <button type="button" className="release-progress-toggle" aria-label={t('Détail des étapes','Step details')} aria-expanded={expanded} aria-controls={detailsId} onClick={()=>setExpanded(!expanded)}><IconChevronDown width={13} height={13}/></button>}
    </div>
    <div className={`release-progress-track${view.total?'':' indeterminate'}`} role="progressbar" aria-label={title} aria-valuemin={view.total?0:undefined} aria-valuemax={view.total || undefined} aria-valuenow={view.total?view.completed:undefined} aria-valuetext={`${count} · ${state}`}>
      {view.total>0 && <span className="release-progress-fill" style={{width:`${view.completed/view.total*100}%`}}/>}
    </div>
    <div className="release-progress-caption" aria-live="polite"><span className="release-progress-status">{state}</span>{view.current && view.current!==state && view.state!=='completed' && <span className="release-progress-current" title={view.current}>{view.current}</span>}</div>
    {view.error && <div className="release-progress-error" role="alert">{view.error}</div>}
    {expanded && view.total>0 && <ol className="release-progress-details" id={detailsId}>{view.steps.map((step,index)=><li key={`${index}:${step.label}`} data-status={step.status} aria-current={step.status==='in_progress'?'step':undefined}>
      {step.status==='completed'?<IconCheck width={12} height={12} aria-hidden="true"/>:step.status==='in_progress' && view.state==='error'?<IconX width={12} height={12} aria-hidden="true"/>:<IconClock width={12} height={12} aria-hidden="true"/>}
      <span>{step.label}</span><small>{step.status==='completed'?t('Fait','Done'):step.status==='in_progress'?(view.state==='running'?t('En cours','In progress'):state):t('À venir','Pending')}</small>
    </li>)}</ol>}
  </section>
}

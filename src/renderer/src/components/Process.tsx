import { memo,useEffect,useMemo, useState } from 'react'
import type { Item,Provider } from '../../../shared/types'
import { isGrokProvider } from '../../../shared/grok'
import { ItemView, toolSummary } from './Items'
import { Markdown } from './Markdown'
import { IconChevron } from './icons'
import { useI18n } from '../i18n'
import type {TokenUsage} from '../../../shared/tokenUsage'
import {workProgress} from '../../../shared/progress'
import {ApiCost} from './ApiCost'
import {AgentActivity} from './AgentActivity'
import {responseModels,type ResponseModelEvidence} from '../../../shared/responseModels'
import {ResponseModelBadges} from './ResponseModelBadges'

function AwaitingGoogleAction({startedAt,acknowledged}:{startedAt?:number;acknowledged:boolean}) {
  const {t}=useI18n()
  const [now,setNow]=useState(Date.now)
  useEffect(()=>{
    if(!startedAt)return
    const tick=()=>{if(!document.hidden)setNow(Date.now())}
    const timer=setInterval(tick,5000)
    document.addEventListener('visibilitychange',tick)
    return ()=>{clearInterval(timer);document.removeEventListener('visibilitychange',tick)}
  },[startedAt])
  const elapsed=startedAt?Math.max(0,Math.floor((now-startedAt)/1000)):0
  const age=elapsed>=60?`${Math.floor(elapsed/60)} min`:`${elapsed} s`
  return <div className="process-last-action">{acknowledged
    ? t('Message reçu. Gemini n’a encore annoncé aucune action.','Message received. Gemini has not reported an action yet.')
    : t('En attente du premier événement du moteur.','Waiting for the first event from the engine.')}{elapsed>=5 && ` · ${age}`}</div>
}

const COMPACT_NUMBER = {
  en: new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }),
  fr: new Intl.NumberFormat('fr', { notation: 'compact', maximumFractionDigits: 1 })
}
const FULL_NUMBER = {
  en: new Intl.NumberFormat('en'),
  fr: new Intl.NumberFormat('fr')
}

export const Process = memo(function Process({items, active,waiting=false,starting=false,startedAt,acknowledged=false, draft, thinking, usage,models,hasResponse=false,completed=false,simulationModel,backgroundActive,quiet=false,openKey='',onInspect,onOpenChange,searchItemId,provider}: {items: Item[]; active: boolean;/** Started by a message nobody typed: one muted line, no box. */quiet?:boolean;openKey?:string;onOpenChange?:(key:string,open:boolean)=>void;waiting?:boolean;starting?:boolean;startedAt?:number;acknowledged?:boolean; draft?: string | null; thinking?: boolean; usage?: TokenUsage;models?:ResponseModelEvidence;hasResponse?:boolean;completed?:boolean;simulationModel?:string;backgroundActive?:boolean;onInspect?:()=>void;searchItemId?:string;provider?:Provider}) {
  const {t, language} = useI18n()
  const [open, setOpen] = useState(false)
  useEffect(()=>{if(searchItemId && items.some(item=>item.id===searchItemId)){setOpen(true);onOpenChange?.(openKey,true)}},[searchItemId])
  const number = language === 'en' ? COMPACT_NUMBER.en : COMPACT_NUMBER.fr
  const fullNumber = language === 'en' ? FULL_NUMBER.en : FULL_NUMBER.fr
  const progress=useMemo(()=>workProgress(items),[items])
  const modelEvidence=useMemo(()=>models ?? responseModels(items,usage),[models,items,usage])
  if (!items.length && !active && !draft && !usage?.total) return hasResponse?<div className="response-model-only"><ResponseModelBadges evidence={modelEvidence}/></div>:null
  const tools = items.filter((item): item is Extract<Item, {kind: 'tool'}> => item.kind === 'tool')
  const errors = tools.filter((item) => item.isError).length
  const google = provider === 'antigravity'
  const grok = isGrokProvider(provider)
  const liveGoogle = active && google
  const liveGrok = active && grok
  const currentTool = tools.findLast(tool => !tool.done)
  const action = (tool: typeof tools[number]) => {
    const {label, detail} = toolSummary(tool.name, tool.input, tool.toolKind, tool.location)
    return [t(label), detail].filter(Boolean).join(' · ')
  }
  const lastPublicUpdate = (liveGoogle || liveGrok) ? draft?.trim().split(/\n\s*\n/).at(-1)?.trim() : undefined
  const current = active && !waiting && currentTool ? action(currentTool) : undefined
  const liveState = waiting ? t('En attente de ta réponse','Waiting for your response')
    : current ?? (liveGoogle ? starting ? t('Connexion à Antigravity…','Connecting to Antigravity…')
      : lastPublicUpdate ? t('Gemini rédige sa réponse…','Gemini is writing…')
      : thinking ? t('Gemini réfléchit…','Gemini is thinking…')
      : t('En attente de la suite de Gemini…','Waiting for Gemini…')
    : liveGrok ? starting ? t('Connexion à Grok…','Connecting to Grok…')
      : lastPublicUpdate ? t('Grok rédige sa réponse…','Grok is writing…')
      : thinking ? t('Grok réfléchit…','Grok is thinking…')
      : t('Grok travaille…','Grok is working…')
    : t(thinking ? 'Réflexion…' : 'En cours…', thinking ? 'Thinking…' : 'Working…'))
  const lastTool = tools.at(-1)
  const progressLabel = progress && `${t(progress.source==='tasks'?'Tâches suivies':'Étapes',progress.source==='tasks'?'Tracked tasks':'Steps')} ${progress.completed}/${progress.total}`
  const progressTitle=t('Progression du plan ou des tâches déclarés par le moteur. Le total peut évoluer ; ce n’est pas une estimation du temps restant.','Progress of the plan or tasks reported by the engine. The total may change; this is not an estimate of time remaining.')
  const detail = usage ? `${t('Tokens générés', 'Generated tokens')}: ${fullNumber.format(usage.output)} (${t('réflexion et appels d’outils inclus', 'including thinking and tool calls')}) · ${t('Volume traité, cache compris', 'Processed volume, including cache')}: ${fullNumber.format(usage.total)} · ${t('Entrée', 'Input')}: ${fullNumber.format(usage.input)} · ${t('Cache lu', 'Cache read')}: ${fullNumber.format(usage.cacheRead)} · ${t('Cache créé', 'Cache write')}: ${fullNumber.format(usage.cacheWrite)}${usage.partial ? ` · ${t('Comptage partiel, mis à jour avec les données du moteur.', 'Partial count, updated as engine usage arrives.')}` : ''}${usage.includesSubagents ? ` · ${t('Sous-agents inclus', 'Subagents included')}` : ''}` : undefined
  // Its reply is there to read: the work behind it is one muted line, and its state, model and tokens wait for a look.
  const done = !active && !backgroundActive && (completed || hasResponse)
  return <div className={`process${open ? ' open' : ''}${quiet || done ? ' quiet' : ''}${quiet && active ? ' live' : ''}${done ? ' done' : ''}`}>
    <button type="button" className="process-head" aria-expanded={open} onClick={() => {if(!open)onInspect?.();setOpen(!open);onOpenChange?.(openKey,!open)}}>
      <IconChevron className="chev" width={12} height={12} />
      {((active && !waiting) || backgroundActive) && <AgentActivity small/>}
      <span>{t('Processus', 'Process')}</span>
       <span className="process-state" title={active?liveState:undefined}>{active ? liveState : backgroundActive?t('Arrière-plan actif','Background active'):completed?t('Réponse terminée','Response completed'):hasResponse?t('Réponse reçue','Response received'):t('Au repos','Idle')}</span>
       {(!liveGoogle || modelEvidence.models.length>0) && <ResponseModelBadges evidence={modelEvidence} pending={active}/>}
      {!!usage?.output && <span className="process-tokens" title={detail}>{usage.partial ? '≥ ' : ''}{number.format(usage.output)} tokens</span>}
      {!!tools.length && <span className="process-count">{tools.length} {tools.length > 1 ? t('actions', 'actions') : t('action', 'action')}</span>}
      {!!errors && <span className="process-errors">{errors} {t('erreur', 'error')}{errors > 1 ? 's' : ''}</span>}
    </button>
    {progress && !(done && progress.completed===progress.total) && <div className="process-progress" title={progressTitle}>
      <span className="process-progress-label">{progressLabel}</span>
      <div className="process-progress-track" role="progressbar" aria-label={t('Progression des étapes','Step progress')} aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.completed} aria-valuetext={progressLabel || undefined}>
        <span className="process-progress-fill" style={{width:`${progress.completed/progress.total*100}%`}}/>
      </div>
      {progress.current && <span className="process-progress-current" title={progress.current}>{progress.current}</span>}
    </div>}
    {liveGoogle && !open && lastTool?.done && !currentTool && <div className="process-last-action">
      <span>{lastTool.isError ? t('Échec','Failed') : t('Terminé','Completed')}</span> {action(lastTool)}
    </div>}
    {lastPublicUpdate && !open && <div className="process-live-text">{lastPublicUpdate.slice(0,500)}</div>}
    {liveGoogle && !starting && !waiting && !lastTool && !progress && !draft && <AwaitingGoogleAction startedAt={startedAt} acknowledged={acknowledged}/>}
    {open && (google || grok) && progress && <ol className="todos process-plan">{progress.steps.map((step,index)=><li key={index} className={step.status} aria-current={step.status==='in_progress'?'step':undefined}>
      <span className="todo-box">{step.status==='completed'?'✓':step.status==='in_progress'?'◐':''}</span>{step.label}
    </li>)}</ol>}
    {open && <div className="process-body">{usage && <><div className="process-token-detail">{detail}</div><ApiCost provider={provider} usage={usage} simulationModel={simulationModel}/></>}{items.filter((item) => item.kind !== 'usage' && item.kind!=='plan').map((item) => <div key={item.id} data-message-id={item.id} tabIndex={-1} className={searchItemId===item.id?'search-message-highlight':undefined}><ItemView item={item} /></div>)}{draft && <div className="msg assistant streaming"><Markdown text={draft} streaming /></div>}</div>}
  </div>
})

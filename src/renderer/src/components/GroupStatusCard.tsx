import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {conversationActivity} from '../../../shared/activity'
import {groupSummary,memberState} from '../../../shared/groupStatus'
import type {SessionSummary} from '../../../shared/types'
import {useApp} from '../store'
import {useI18n} from '../i18n'
import {GroupStatusTable} from './GroupStatusTable'
import {IconX} from './icons'
import './group-status.css'

import {GroupMergeProgress,useGroupStatus} from './GroupMergeProgress'

interface Props {organizer:SessionSummary;members:SessionSummary[];anchor:HTMLElement;pinned:boolean;summaryId:string;onEnter:()=>void;onLeave:()=>void;onClose:(focusRow:boolean)=>void}
/** Hover/focus summary of an organizer's grouped work. Read-only: it opens conversations and PRs, never acts on them. */
export function GroupStatusCard({organizer,members,anchor,pinned,summaryId,onEnter,onLeave,onClose}:Props) {
  const {t,language}=useI18n()
  const statuses=useApp(state=>state.statuses),backgrounds=useApp(state=>state.backgrounds),unread=useApp(state=>state.unread),errors=useApp(state=>state.attentionErrors)
  const [position,setPosition]=useState<{left:number;top:number}>()
  const card=useRef<HTMLDivElement>(null)
  const signature=members.map(member=>member.id).join(',')
  const {snapshot,failed}=useGroupStatus(organizer.id,signature)
  const place=useCallback(()=>{
    const element=card.current;if(!element)return
    const bounds=anchor.getBoundingClientRect(),width=element.offsetWidth,height=element.offsetHeight
    let left=bounds.right+8
    if(left+width>window.innerWidth-12)left=bounds.left-width-8>=12?bounds.left-width-8:window.innerWidth-width-12
    setPosition({left:Math.max(12,left),top:Math.max(12,Math.min(bounds.top-6,window.innerHeight-height-12))})
  },[anchor])
  useLayoutEffect(()=>{place()},[place,snapshot,members.length])
  useEffect(()=>{
    const observer=typeof ResizeObserver==='undefined'?undefined:new ResizeObserver(place)
    if(card.current)observer?.observe(card.current)
    window.addEventListener('resize',place);window.addEventListener('scroll',place,true)
    return()=>{observer?.disconnect();window.removeEventListener('resize',place);window.removeEventListener('scroll',place,true)}
  },[place])
  useEffect(()=>{
    if(!pinned)return
    card.current?.focus({preventScroll:true})
    const down=(event:PointerEvent)=>{if(!card.current?.contains(event.target as Node) && !anchor.contains(event.target as Node))onClose(false)}
    window.addEventListener('pointerdown',down)
    return()=>window.removeEventListener('pointerdown',down)
  },[pinned,anchor,onClose])
  const evidence=useMemo(()=>new Map(snapshot?.members.map(member=>[member.id,member]) ?? []),[snapshot])
  const rows=useMemo(()=>members.map(member=>{
    const activity=conversationActivity(member,{status:statuses[member.id],background:backgrounds[member.id],error:errors[member.id]})
    return {member,activity,evidence:evidence.get(member.id),state:memberState(activity,evidence.get(member.id),{unread:!!unread[member.id],started:member.hasTranscript})}
  })
    .sort((a,b)=>a.state.rank-b.state.rank || b.member.lastActivityAt-a.member.lastActivityAt),[members,evidence,statuses,backgrounds,errors,unread])
  const summary=groupSummary(rows.map(row=>row.state))
  const parts=[summary.needsYou && `${summary.needsYou} ${t('demandent ton attention','need your attention')}`,summary.ready && `${summary.ready} ${t('à valider','to review')}`,summary.active && `${summary.active} ${t('en cours','in progress')}`].filter(Boolean)
  const checked=snapshot?new Date(snapshot.checkedAt).toLocaleTimeString(language==='en'?'en-GB':'fr-FR',{hour:'2-digit',minute:'2-digit'}):''
  return createPortal(<div ref={card} className="group-status-card popover" role="dialog" aria-label={`${t('État du groupe','Group status')} : ${organizer.title}`} tabIndex={-1}
    style={{left:position?.left ?? -9999,top:position?.top ?? 0}} onMouseEnter={onEnter} onMouseLeave={event=>{if(!event.currentTarget.contains(document.activeElement))onLeave()}}
    onFocusCapture={onEnter} onBlurCapture={event=>{if(!pinned && !event.currentTarget.contains(event.relatedTarget as Node) && !anchor.contains(event.relatedTarget as Node))onLeave()}}
    onKeyDown={event=>{if(event.key==='Escape'){event.preventDefault();event.stopPropagation();onClose(true)}}}>
    <header className="group-status-head">
      <button type="button" className="group-status-close" aria-label={t('Fermer le tableau','Close table')} onClick={()=>onClose(true)}><IconX width={14} height={14}/></button>
      <span className="group-status-kicker">{t('État du groupe','Group status')}</span>
      <strong title={organizer.title}>{organizer.title}</strong>
      <span id={summaryId} className="group-status-summary">{parts.length?parts.join(' · '):t('Rien en cours','Nothing in progress')}</span>
      <GroupMergeProgress snapshot={snapshot}/>
    </header>
    <GroupStatusTable rows={rows} onClose={()=>onClose(false)}/>
    <footer className="group-status-foot">
      <span>{snapshot?`${failed?t('Dernier état connu, vérifié à','Last known state, checked at'):t('Actualisé à','Updated at')} ${checked}`:failed?t('Données du groupe indisponibles','Group data unavailable'):t('Actualisation…','Updating…')}</span>
      {snapshot?.truncated && <span>{t('Liste partielle','Partial list')}</span>}
      {snapshot?.warnings.map(warning=><span key={warning[0]}>{t(...warning)}</span>)}
    </footer>
  </div>,document.body)
}

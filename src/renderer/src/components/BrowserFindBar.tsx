import {useEffect,useRef,useState} from 'react'
import type {BrowserAction} from '../../../shared/types'
import type {BrowserFind} from '../../../shared/browserControls'
import {useI18n} from '../i18n'
import {IconX} from './icons'

export function BrowserFindBar({find,command}:{find:BrowserFind;command:(action:BrowserAction)=>Promise<void>}) {
  const {t}=useI18n(),[query,setQuery]=useState(find.query),input=useRef<HTMLInputElement>(null),latest=useRef(command)
  latest.current=command
  useEffect(()=>{input.current?.focus();input.current?.select()},[])
  useEffect(()=>{if(query===find.query)return;const timer=window.setTimeout(()=>void latest.current({kind:'find',query}),120);return()=>window.clearTimeout(timer)},[query,find.query])
  const next=(forward=true)=>void command({kind:'find',query,next:true,forward})
  return <form className="browser-find" role="search" aria-label={t('Rechercher dans la page','Find in page')} onSubmit={event=>{event.preventDefault();next()}}>
    <input ref={input} id="browser-find-input" type="search" value={query} maxLength={300} aria-label={t('Texte à rechercher dans la page','Find text in page')} placeholder={t('Rechercher dans la page…','Find in page…')} onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{if(event.key==='Enter' && event.shiftKey){event.preventDefault();next(false)}if(event.key==='Escape'){event.preventDefault();event.stopPropagation();void command({kind:'stopFind'})}}}/>
    <span role="status" aria-live="polite">{query?(find.query!==query || find.searching?'…':`${find.active}/${find.matches}`):'0/0'}</span>
    <button type="button" disabled={!query} aria-label={t('Résultat précédent','Previous match')} onClick={()=>next(false)}>↑</button>
    <button type="submit" disabled={!query} aria-label={t('Résultat suivant','Next match')}>↓</button>
    <button type="button" aria-label={t('Fermer la recherche dans la page','Close page search')} onClick={()=>void command({kind:'stopFind'})}><IconX width={13} height={13}/></button>
  </form>
}

import {useCallback,useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import type {LocalMediaPreview} from '../../../shared/localMedia'
import {api,toast} from '../store'
import {useI18n} from '../i18n'
import {IconFolder,IconImage,IconX} from './icons'
import './media-preview.css'
import {OutputActions} from './OutputActions'

export function MediaPreview({target,alt}:{target:string;alt?:string}) {
  const {t}=useI18n(),host=useRef<HTMLSpanElement>(null),imageButton=useRef<HTMLButtonElement>(null),dialog=useRef<HTMLDialogElement>(null)
  const [visible,setVisible]=useState(false),[attempt,setAttempt]=useState(0),[zoom,setZoom]=useState(false)
  const [result,setResult]=useState<{target:string;media?:LocalMediaPreview;error?:string}>()
  const backdropPress=useRef(false)
  const dismiss=useCallback(()=>{if(dialog.current?.open)dialog.current.close();setZoom(false)},[])
  const media=result?.target===target?result.media:undefined,error=result?.target===target?result.error:undefined
  const name=media?.name ?? target.split('/').at(-1) ?? target
  useEffect(()=>{
    if(typeof IntersectionObserver==='undefined'){setVisible(true);return}
    const observer=new IntersectionObserver(entries=>{if(entries.some(entry=>entry.isIntersecting)){setVisible(true);observer.disconnect()}},{rootMargin:'300px'})
    if(host.current)observer.observe(host.current)
    return()=>observer.disconnect()
  },[])
  useEffect(()=>{
    if(!visible)return
    let disposed=false
    setResult({target})
    void api.mediaPreview(target).then(media=>{if(!disposed)setResult({target,media})}).catch(cause=>{
      if(disposed)return
      const missing=typeof cause?.message==='string' && (cause.message.includes('Fichier ou dossier introuvable') || /\bENOENT\b/.test(cause.message))
      setResult({target,error:missing?t('Fichier introuvable à ce chemin. Survole le nom pour vérifier le dossier.','File not found at this path. Hover the name to check the folder.'):t('Aperçu indisponible. Le fichier a peut-être été déplacé ou son format n’est pas pris en charge.','Preview unavailable. The file may have moved or its format may not be supported.')})
    })
    return()=>{disposed=true}
  },[target,visible,attempt])
  useEffect(()=>{
    if(!zoom || !dialog.current)return
    const element=dialog.current
    element.showModal()
    const key=(event:KeyboardEvent)=>{if(event.key==='Escape' && element.open){event.preventDefault();event.stopPropagation();dismiss()}}
    document.addEventListener('keydown',key,true)
    return()=>{document.removeEventListener('keydown',key,true);if(element.open)element.close();if(imageButton.current?.isConnected)imageButton.current.focus({preventScroll:true})}
  },[zoom,dismiss])
  const outside=(event:{clientX:number;clientY:number})=>{const bounds=dialog.current?.getBoundingClientRect();return !!bounds && (event.clientX<bounds.left || event.clientX>bounds.right || event.clientY<bounds.top || event.clientY>bounds.bottom)}
  const failed=()=>{setZoom(false);setResult({target,error:media?.kind==='video'?t('Cette vidéo ne peut pas être lue ici. Tu peux l’ouvrir depuis le Finder.','This video cannot be played here. You can open it from Finder.'):t('L’image n’a pas pu être chargée.','The image could not be loaded.')})}
  return <span className="media-preview" ref={host} data-media-target={target}>
    <span className="media-preview-heading"><IconImage width={14} height={14} aria-hidden="true"/><span title={target}>{name}</span>
      <button type="button" aria-label={`${t('Afficher dans le Finder','Show in Finder')} ${name}`} title={t('Afficher dans le Finder','Show in Finder')} onClick={()=>void api.reveal(target).catch(error=>toast(error.message))}><IconFolder width={14} height={14} aria-hidden="true"/></button>
      <OutputActions target={target} image={media?.kind==='image'}/>
    </span>
    {error?<span className="media-preview-fallback" role="status">{error}<button type="button" onClick={()=>setAttempt(attempt+1)}>{t('Réessayer','Retry')}</button></span>:media?.kind==='image'?<button ref={imageButton} type="button" className="media-preview-image" aria-label={`${t('Agrandir l’image','Enlarge image')} ${name}`} onClick={event=>{event.stopPropagation();setZoom(true)}}>
      <img src={media.url} alt={alt || name} width={media.width} height={media.height} loading="lazy" decoding="async" onError={failed}/>
    </button>:media?.kind==='video'?<video className="media-preview-video" src={media.url} controls preload="metadata" playsInline aria-label={alt || name} onError={failed}/>:<span className="media-preview-loading">{visible?t('Chargement de l’aperçu…','Loading preview…'):t('Média local','Local media')}</span>}
    {zoom && media?.kind==='image' && createPortal(<dialog ref={dialog} className="media-preview-dialog no-drag" aria-label={alt || name} onClose={()=>setZoom(false)} onCancel={event=>{event.preventDefault();event.stopPropagation();dismiss()}}
      onPointerDown={event=>{event.stopPropagation();backdropPress.current=event.target===event.currentTarget && outside(event)}}
      onClick={event=>{event.stopPropagation();if(backdropPress.current && event.target===event.currentTarget && outside(event))dismiss();backdropPress.current=false}}>
      <header><strong>{name}</strong><button type="button" className="no-drag" aria-label={t('Fermer l’image','Close image')} title={t('Fermer (Échap)','Close (Esc)')} onClick={event=>{event.stopPropagation();dismiss()}}><IconX width={16} height={16}/></button></header>
      <img src={media.url} alt={alt || name} onError={failed}/>
    </dialog>,document.body)}
  </span>
}

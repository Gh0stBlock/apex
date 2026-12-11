import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {api,toast,useApp} from '../store'
import {useI18n} from '../i18n'
import {DEFAULT_SIDEBAR_WIDTH,MIN_SIDEBAR_WIDTH,draggedSidebarWidth,effectiveSidebarWidth,maximumSidebarWidth,storedSidebarWidth} from '../../../shared/sidebarSize'

export function SidebarResizer() {
  const {t}=useI18n(),saved=useApp(state=>state.prefs.sidebarWidth)
  const preferred=storedSidebarWidth(saved),preferredRef=useRef(preferred)
  preferredRef.current=preferred
  const [viewport,setViewport]=useState(window.innerWidth)
  const [width,setWidth]=useState(()=>effectiveSidebarWidth(preferred,window.innerWidth))
  const handle=useRef<HTMLDivElement>(null)
  const drag=useRef<{pointerId:number;startX:number;startWidth:number} | null>(null)
  const cancel=()=>{
    const current=drag.current;drag.current=null
    document.documentElement.classList.remove('resizing-sidebar')
    if(current && handle.current?.hasPointerCapture(current.pointerId)) handle.current.releasePointerCapture(current.pointerId)
    setWidth(effectiveSidebarWidth(preferredRef.current,window.innerWidth))
  }
  useEffect(()=>{
    const resize=()=>{setViewport(window.innerWidth);if(!drag.current) setWidth(effectiveSidebarWidth(preferredRef.current,window.innerWidth))}
    const blur=()=>{if(drag.current) cancel()}
    window.addEventListener('resize',resize);window.addEventListener('blur',blur)
    return ()=>{window.removeEventListener('resize',resize);window.removeEventListener('blur',blur);document.documentElement.style.removeProperty('--sidebar-width');document.documentElement.classList.remove('resizing-sidebar')}
  },[])
  useEffect(()=>{if(!drag.current)setWidth(effectiveSidebarWidth(preferred,viewport))},[preferred,viewport])
  useLayoutEffect(()=>{document.documentElement.style.setProperty('--sidebar-width',`${width}px`)},[width])
  const commit=(value:number)=>{
    const next=effectiveSidebarWidth(value,window.innerWidth)
    setWidth(next)
    void api.setPrefs({sidebarWidth:next}).catch(error=>{setWidth(effectiveSidebarWidth(preferredRef.current,window.innerWidth));toast(error.message)})
  }
  return <div ref={handle} className="sidebar-resizer" role="separator" tabIndex={0} aria-orientation="vertical" aria-label={t('Largeur de la barre latérale','Sidebar width')} aria-valuemin={MIN_SIDEBAR_WIDTH} aria-valuemax={maximumSidebarWidth(viewport)} aria-valuenow={width} aria-valuetext={`${width} px`} title={t('Glisser pour redimensionner. Double-clic pour réinitialiser.','Drag to resize. Double-click to reset.')}
    onPointerDown={event=>{
      if(event.button!==0) return
      event.preventDefault();event.currentTarget.focus();event.currentTarget.setPointerCapture(event.pointerId)
      drag.current={pointerId:event.pointerId,startX:event.clientX,startWidth:width}
      document.documentElement.classList.add('resizing-sidebar')
    }}
    onPointerMove={event=>{const current=drag.current;if(current?.pointerId===event.pointerId)setWidth(draggedSidebarWidth(current.startWidth,current.startX,event.clientX,window.innerWidth))}}
    onPointerUp={event=>{
      const current=drag.current
      if(!current || current.pointerId!==event.pointerId)return
      drag.current=null;document.documentElement.classList.remove('resizing-sidebar')
      if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId)
      commit(draggedSidebarWidth(current.startWidth,current.startX,event.clientX,window.innerWidth))
    }}
    onPointerCancel={cancel}
    onLostPointerCapture={()=>{if(drag.current)cancel()}}
    onDoubleClick={()=>commit(DEFAULT_SIDEBAR_WIDTH)}
    onKeyDown={event=>{
      if(event.key==='Escape' && drag.current){event.preventDefault();cancel();return}
      const value=event.key==='ArrowLeft'?width-10:event.key==='ArrowRight'?width+10:event.key==='Home'?MIN_SIDEBAR_WIDTH:event.key==='End'?maximumSidebarWidth(viewport):undefined
      if(value!==undefined){event.preventDefault();commit(value)}
    }}/>
}

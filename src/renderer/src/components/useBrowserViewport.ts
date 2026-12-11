import {useLayoutEffect,type RefObject} from 'react'
import {api} from '../store'

const MODALS='dialog[open], .modal-backdrop'
const POPOVERS='.popover, .context-menu'
const OVERLAYS='dialog, .modal-backdrop, .popover, .context-menu'
let viewportRevision=0
/** Measure position as well as size. Native views paint above HTML and must follow layout and occlusion. */
export function useBrowserViewport(ref:RefObject<HTMLDivElement|null>,sessionId:string,tabId:string|undefined,resizing:boolean):void {
  useLayoutEffect(()=>{
    const element=ref.current;if(!element)return
    const revision=++viewportRevision
    let frame:number|undefined
    let previous:string|undefined
    let disposed=false
    const update=()=>{
      frame=undefined
      if(disposed)return
      const bounds=element.getBoundingClientRect()
      const overlap=[...document.querySelectorAll<HTMLElement>(POPOVERS)].some(overlay=>{const r=overlay.getBoundingClientRect();return r.width>0 && r.height>0 && r.left<bounds.right && r.right>bounds.left && r.top<bounds.bottom && r.bottom>bounds.top})
      const modal=[...document.querySelectorAll<HTMLElement>(MODALS)].some(overlay=>{const r=overlay.getBoundingClientRect();return r.width>0 && r.height>0 && getComputedStyle(overlay).visibility!=='hidden'})
      const hidden=resizing || document.documentElement.classList.contains('resizing-sidebar') || !element.isConnected || !tabId || bounds.width<=0 || bounds.height<=0 || modal || overlap
      const viewport=hidden?null:{x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height}
      // A host zoom/display change can require a new native layout even for an unchanged CSS rectangle.
      const key=viewport?JSON.stringify([viewport,window.innerWidth,window.innerHeight,window.devicePixelRatio]):'hidden'
      if(key!==previous){previous=key;void api.browserViewport(sessionId,viewport,{revision}).catch(()=>{if(previous===key)previous=undefined})}
    }
    const schedule=()=>{if(!disposed && frame===undefined)frame=requestAnimationFrame(update)}
    update()
    const onScroll=(event:Event)=>{
      const target=event.target
      // Ignore scrolling inside unrelated panes (messages, sidebar, code) that never move the browser viewport.
      if(!(target instanceof Node) || target.contains(element))schedule()
    }
    const resize=new ResizeObserver(schedule)
    for(let ancestor:Element|null=element;ancestor;ancestor=ancestor.parentElement)resize.observe(ancestor)
    const mutations=new MutationObserver(records=>{
      if(records.some(record=>{
        const target=record.target instanceof Element?record.target:record.target.parentElement
        if(target && (target.contains(element) || target.closest(OVERLAYS)))return true
        if(record.type==='attributes')return record.attributeName==='class' && /popover|context-menu|modal-backdrop/.test(record.oldValue ?? '')
        if(target?.closest('.messages-inner, .composer'))return false
        return [...record.addedNodes,...record.removedNodes].some(node=>node instanceof Element && (node.matches(OVERLAYS) || node.querySelector(OVERLAYS)))
      }))schedule()
    })
    mutations.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeOldValue:true,attributeFilter:['open','hidden','class','style']})
    window.addEventListener('resize',schedule)
    window.addEventListener('scroll',onScroll,{capture:true,passive:true});window.addEventListener('focus',schedule)
    window.visualViewport?.addEventListener('resize',schedule);window.visualViewport?.addEventListener('scroll',schedule)
    document.addEventListener('visibilitychange',schedule);document.addEventListener('transitionend',schedule,true);document.addEventListener('animationend',schedule,true)
    return()=>{
      disposed=true;resize.disconnect();mutations.disconnect();window.removeEventListener('resize',schedule);window.removeEventListener('scroll',onScroll,true);window.removeEventListener('focus',schedule)
      window.visualViewport?.removeEventListener('resize',schedule);window.visualViewport?.removeEventListener('scroll',schedule)
      document.removeEventListener('visibilitychange',schedule);document.removeEventListener('transitionend',schedule,true);document.removeEventListener('animationend',schedule,true)
      if(frame!==undefined)cancelAnimationFrame(frame);void api.browserViewport(sessionId,null,{revision,release:true}).catch(()=>{})
    }
  },[ref,sessionId,tabId,resizing])
}

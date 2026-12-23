import {useId, useRef, type ReactNode} from 'react'
import {SIDEBAR_SHORTCUTS, type SidebarShortcut} from '../../../shared/sidebarShortcuts'
import {isModuleEnabled} from '../../../shared/modules'
import {routinesNeedingUser} from '../../../shared/localRoutines'
import {api, toast, useApp} from '../store'
import {useI18n} from '../i18n'
import {IconClock, IconDocument, IconDots, IconPin, IconWallet} from './icons'
import {TestWallet} from './TestWallet'

export function SidebarTools({onSchedule, children}:{onSchedule:()=>void; children:(close:()=>void)=>ReactNode}) {
  const {t}=useI18n()
  const pinned=useApp(state=>state.prefs.sidebarShortcuts) ?? []
  const walletEnabled=useApp(state=>isModuleEnabled(state.prefs,'testWallet'))
  const wallet=useApp(state=>state.testWallet)
  const walletError=useApp(state=>state.testWalletError)
  const needed=useApp(state=>routinesNeedingUser(state.routines))
  const badge=needed>0 && <span className="routines-badge" aria-label={t(`${needed} routine(s) à vérifier`,`${needed} routine(s) to check`)}>{needed}</span>
  const panel=useRef<HTMLDivElement>(null), trigger=useRef<HTMLButtonElement>(null)
  const drag=useRef<SidebarShortcut|null>(null)
  const id=useId()
  const close=()=>panel.current?.hidePopover?.()
  const tools={
    scheduled:{label:t('Tâches planifiées','Scheduled tasks'),Icon:IconClock,open:onSchedule},
    artifacts:{label:'Artifacts',Icon:IconDocument,open:()=>void api.openArtifacts().catch(error=>toast(error.message))},
    wallet:{label:t('Wallet de test','Test wallet'),Icon:IconWallet,open:()=>void api.openTestWalletPortfolio().catch(error=>toast(error.message))}
  }
  const save=(sidebarShortcuts:SidebarShortcut[])=>void api.setPrefs({sidebarShortcuts}).catch(error=>toast(error.message))
  const visible=pinned.filter(key=>key!=='wallet' || (walletEnabled && !!wallet))
  const move=(source:SidebarShortcut,target:SidebarShortcut)=>{
    if(source===target || !pinned.includes(source) || !pinned.includes(target))return
    const next=pinned.filter(key=>key!==source)
    next.splice(pinned.indexOf(target),0,source)
    save(next)
  }
  return <>
    <button type="button" ref={trigger} className="sidebar-tools-toggle" popoverTarget={id} aria-haspopup="dialog" aria-label={t('Outils','Tools')} title={t('Outils','Tools')}>
      <IconDots aria-hidden="true"/><span>{t('Outils','Tools')}</span>{badge}
    </button>
    <div id={id} ref={panel} popover="auto" className="sidebar-tools-popover" role="dialog" aria-label={t('Outils','Tools')}
      onToggle={event=>{if(event.newState==='open')panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({preventScroll:true})}}
      onBlur={event=>{const next=event.relatedTarget;if(next instanceof Node && next!==trigger.current && !event.currentTarget.contains(next))close()}}>
      <div className="sidebar-tools-actions">{children(close)}</div>
      <div className="sidebar-tools-list">{SIDEBAR_SHORTCUTS.map(key=>{
        if(key==='wallet' && (!walletEnabled || (!wallet && !walletError)))return null
        const {label,Icon,open}=tools[key],selected=pinned.includes(key)
        const pinLabel=selected?t(`Désépingler ${label}`,`Unpin ${label}`):t(`Épingler ${label}`,`Pin ${label}`)
        return <div key={key} className="sidebar-tool-row">
          {key==='wallet'?<TestWallet/>:
            <button type="button" className={`sidebar-tool ${key==='scheduled'?'scheduled-navigation':'artifacts-navigation'}`} onClick={()=>{close();open()}}>
              <Icon aria-hidden="true"/><span>{label}</span>{key==='scheduled' && badge}
            </button>}
          {(key!=='wallet' || wallet) && <button type="button" className="sidebar-tool-pin" aria-label={pinLabel} aria-pressed={selected} title={pinLabel}
            onClick={()=>save(selected?pinned.filter(item=>item!==key):[...pinned,key])}><IconPin width={13} height={13} aria-hidden="true"/></button>}
        </div>
      })}</div>
    </div>
    {visible.length>0 && <div className="sidebar-shortcuts" role="group" aria-label={t('Raccourcis épinglés','Pinned shortcuts')}>{visible.map((key,index)=>{
      const {label,Icon,open}=tools[key]
      const reorder=t('Glisser pour déplacer, ou utiliser Option + flèches.','Drag to move, or use Option + arrow keys.')
      return <button key={key} type="button" draggable={visible.length>1} aria-label={label} title={visible.length>1?`${label} · ${reorder}`:label}
        data-jarvis={key==='wallet'?'never':undefined} aria-keyshortcuts={visible.length>1?'Alt+ArrowLeft Alt+ArrowRight':undefined} onClick={open}
        onDragStart={event=>{drag.current=key;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('application/x-apex-shortcut',key)}}
        onDragOver={event=>{if(drag.current){event.preventDefault();event.dataTransfer.dropEffect='move'}}}
        onDrop={event=>{const source=drag.current;drag.current=null;if(source && source===event.dataTransfer.getData('application/x-apex-shortcut')){event.preventDefault();move(source,key)}}}
        onDragEnd={()=>{drag.current=null}}
        onKeyDown={event=>{
          if(!event.altKey || (event.key!=='ArrowLeft' && event.key!=='ArrowRight'))return
          event.preventDefault()
          const target=visible[index+(event.key==='ArrowLeft'?-1:1)]
          if(target)move(key,target)
        }}>
        <Icon width={14} height={14} aria-hidden="true"/><span>{label}</span>{key==='scheduled' && badge}
      </button>
    })}</div>}
  </>
}

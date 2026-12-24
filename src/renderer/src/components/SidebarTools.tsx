import {useId, useRef, type ReactNode} from 'react'
import {SIDEBAR_SHORTCUTS, shortcutConversation, type SidebarShortcut, type ToolShortcut} from '../../../shared/sidebarShortcuts'
import {isModuleEnabled} from '../../../shared/modules'
import {routinesNeedingUser, type RoutineHealth} from '../../../shared/localRoutines'
import {api, select, toast, useApp} from '../store'
import {useI18n} from '../i18n'
import {AgentActivity} from './AgentActivity'
import {IconChat, IconDocument, IconDots, IconPin, IconRepeat, IconWallet} from './icons'
import {TestWallet} from './TestWallet'

/** What a conversation in quick access shows. `state` says the signal in words. */
export interface QuickConversation {title:string; active:boolean; signal?:'attention'|'running'|'unread'; state?:string}

/** The Tools menu, and quick access: the tools and conversations that stay in view above the list. */
export function SidebarTools({onSchedule, conversation, onConversationMenu, children}:{
  onSchedule:()=>void; conversation?:(id:string)=>QuickConversation|undefined
  onConversationMenu?:(id:string,x:number,y:number)=>void; children:(close:()=>void)=>ReactNode
}) {
  const {t}=useI18n()
  const pinned=useApp(state=>state.prefs.sidebarShortcuts) ?? []
  const walletEnabled=useApp(state=>isModuleEnabled(state.prefs,'testWallet'))
  const wallet=useApp(state=>state.testWallet)
  const walletError=useApp(state=>state.testWalletError)
  const routines=useApp(state=>state.routines)
  const needed=routinesNeedingUser(routines)
  // Once Apex runs something by itself, its state stays in view without having to pin it.
  const hasRoutines=needed>0 || !!routines && routines.routines.length+routines.launch.length>0
  const count=(health:RoutineHealth)=>routines?.routines.filter(item=>item.health===health).length ?? 0
  const running=count('running'),unsure=count('unsure')
  const routinesState=hasRoutines?[needed>0 && t(`${needed} à vérifier`,`${needed} to check`),unsure>0 && t(`${unsure} sans verdict`,`${unsure} without a verdict`),running>0 && t(`${running} en cours`,`${running} running`)].filter(Boolean).join(' · ') || t('tout va bien','all good'):undefined
  const badge=needed>0 && <span className="routines-badge" aria-label={t(`${needed} routine(s) à vérifier`,`${needed} routine(s) to check`)}>{needed}</span>
  const panel=useRef<HTMLDivElement>(null), trigger=useRef<HTMLButtonElement>(null)
  const drag=useRef<SidebarShortcut|null>(null)
  const id=useId()
  const close=()=>panel.current?.hidePopover?.()
  const tools={
    scheduled:{label:'Routines',Icon:IconRepeat,open:onSchedule},
    artifacts:{label:'Artifacts',Icon:IconDocument,open:()=>void api.openArtifacts().catch(error=>toast(error.message))},
    wallet:{label:t('Wallet de test','Test wallet'),Icon:IconWallet,open:()=>void api.openTestWalletPortfolio().catch(error=>toast(error.message))}
  }
  const save=(sidebarShortcuts:SidebarShortcut[])=>void api.setPrefs({sidebarShortcuts}).catch(error=>toast(error.message))
  const order:SidebarShortcut[]=hasRoutines && !pinned.includes('scheduled')?['scheduled',...pinned]:pinned
  const describe=(key:SidebarShortcut)=>{
    const id=shortcutConversation(key)
    if(!id){const tool=tools[key as ToolShortcut];return {...tool,label:key==='scheduled' && routinesState?`${tool.label} · ${routinesState}`:tool.label,text:tool.label,id:undefined,chat:undefined}}
    const chat=conversation?.(id)
    return chat && {label:[chat.title,chat.state].filter(Boolean).join(' · '),text:chat.title,Icon:IconChat,open:()=>void select(id),id,chat}
  }
  const visible=order.flatMap(key=>{const item=key!=='wallet' || (walletEnabled && !!wallet)?describe(key):undefined;return item?[{key,...item}]:[]})
  const move=(source:SidebarShortcut,target:SidebarShortcut)=>{
    if(source===target || !order.includes(source) || !order.includes(target))return
    const next=order.filter(key=>key!==source)
    next.splice(order.indexOf(target),0,source)
    save(next)
  }
  return <>
    <button type="button" ref={trigger} className="sidebar-tools-toggle" popoverTarget={id} aria-haspopup="dialog" aria-label={t('Outils','Tools')} title={t('Outils','Tools')}>
      <IconDots aria-hidden="true"/><span>{t('Outils','Tools')}</span>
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
          {(key==='wallet'?!!wallet:key!=='scheduled' || !hasRoutines) && <button type="button" className="sidebar-tool-pin" aria-label={pinLabel} aria-pressed={selected} title={pinLabel}
            onClick={()=>save(selected?pinned.filter(item=>item!==key):[...pinned,key])}><IconPin width={13} height={13} aria-hidden="true"/></button>}
        </div>
      })}</div>
    </div>
    {visible.length>0 && <div className="sidebar-shortcuts" role="group" aria-label={t('Accès rapide','Quick access')}>{visible.map(({key,label,text,Icon,open,id,chat},index)=>{
      const reorder=t('Glisser pour déplacer, ou utiliser Option + flèches.','Drag to move, or use Option + arrow keys.')
      return <button key={key} type="button" className={chat?'shortcut-conversation':undefined} draggable={visible.length>1} aria-label={label} title={visible.length>1?`${label}\n${reorder}`:label} aria-current={chat?.active?'page':undefined}
        data-jarvis={key==='wallet'?'never':undefined} aria-keyshortcuts={visible.length>1?'Alt+ArrowLeft Alt+ArrowRight':undefined} onClick={open}
        onContextMenu={id && onConversationMenu?event=>{event.preventDefault();onConversationMenu(id,event.clientX,event.clientY)}:undefined}
        onDragStart={event=>{drag.current=key;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('application/x-apex-shortcut',key)}}
        onDragOver={event=>{if(drag.current){event.preventDefault();event.dataTransfer.dropEffect='move'}}}
        onDrop={event=>{const source=drag.current;drag.current=null;if(source && source===event.dataTransfer.getData('application/x-apex-shortcut')){event.preventDefault();move(source,key)}}}
        onDragEnd={()=>{drag.current=null}}
        onKeyDown={event=>{
          if(id && onConversationMenu && (event.key==='ContextMenu' || event.shiftKey && event.key==='F10')){event.preventDefault();const box=event.currentTarget.getBoundingClientRect();onConversationMenu(id,box.left,box.bottom);return}
          if(!event.altKey || (event.key!=='ArrowLeft' && event.key!=='ArrowRight'))return
          event.preventDefault()
          const target=visible[index+(event.key==='ArrowLeft'?-1:1)]
          if(target)move(key,target.key)
        }}>
        {chat?.signal==='running' || key==='scheduled' && running>0?<AgentActivity small/>:chat?.signal?<span className={`dot ${chat.signal==='attention'?'waiting':'unread'}`} aria-hidden="true"/>:<Icon width={14} height={14} aria-hidden="true"/>}
        <span className="shortcut-label">{text}</span>{key==='scheduled' && badge}
      </button>
    })}</div>}
  </>
}

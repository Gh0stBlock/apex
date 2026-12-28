import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { APEX_CHAT_TARGETS, apexChatTitle, isApexChatTarget, type ApexChatTarget } from '../../../shared/apexChats'
import { REVEAL_MAIN_CONVERSATION } from '../../../shared/conversationLinks'
import { providerOf, PROVIDER_NAMES } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, loadApexChat, openAccounts, select, setApexChatView, useApp } from '../store'
import { sessionById } from '../sessionIndex'
import { shortPath } from '../util'
import { Badge } from './Badge'
import { Conversation } from './Conversation'
import { IconExternal, IconPen, IconX } from './icons'
import { isFullQuotaActive } from '../../../shared/quota'
import { resolveDisplayAccount } from './pickerOptions'
import { ResumeInterrupted } from './ResumeInterrupted'
import { errorText, reducedMotion, usePopoverDismiss } from './ui'
import './apex-chats.css'

const TAB_KEY = 'apex.development-chat.tab', SLOTS_KEY = 'apex.development-chat.slots'
/** The panel's left edge and its closing animation, as apex-chats.css draws them. */
const PANEL_LEFT = 10, EXIT_MS = 140
const REVEAL_EVENTS = [REVEAL_MAIN_CONVERSATION] as const

type Slots = Partial<Record<ApexChatTarget, { id?: string; error?: string }>>
/** `closing` keeps the panel drawn for its exit animation; it takes no input meanwhile. */
type Phase = 'closed' | 'open' | 'closing'

function savedTab(): ApexChatTarget {
  try { const v = localStorage.getItem(TAB_KEY); return isApexChatTarget(v) ? v : 'mac' } catch { return 'mac' }
}
/** The last ids seen, so a reopened panel shows its conversation at once while it is checked again. */
function savedSlots(): Slots {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SLOTS_KEY) ?? '{}')
    const rec = v && typeof v === 'object' ? v as Record<string, unknown> : {}
    return Object.fromEntries(APEX_CHAT_TARGETS.flatMap(t => typeof rec[t] === 'string' ? [[t, { id: rec[t] }]] : [])) as Slots
  } catch { return {} }
}

export function ApexChatsButton() {
  const { t } = useI18n()
  const [phase, setPhase] = useState<Phase>('closed'), open = phase === 'open'
  const [target, setTarget] = useState(savedTab), [attempt, setAttempt] = useState(0)
  const [slots, setSlots] = useState(savedSlots), [origin, setOrigin] = useState<number>()
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null)
  const requests = useRef<Partial<Record<ApexChatTarget, number>>>({})
  const id = slots[target]?.id, error = slots[target]?.error
  // A closed panel draws none of this, so it follows none of it.
  const summary = useApp(s => id && phase !== 'closed' ? sessionById(s.sessions, id) : undefined)
  const account = useApp(s => {
    if (!summary) return undefined
    const st = s.statuses[summary.id] ?? summary.status
    return resolveDisplayAccount(s.accounts, summary, st === 'running' || st === 'starting' || st === 'waiting' || !!s.backgrounds[summary.id]?.count, undefined, isFullQuotaActive(s.prefs))
  })
  const unread = useApp(s => id ? s.unread[id] : false)
  const macStatus = useApp(s => slots.mac?.id && s.statuses[slots.mac.id]), mobileStatus = useApp(s => slots.mobile?.id && s.statuses[slots.mobile.id])

  const show = () => { const b = button.current?.getBoundingClientRect(); if (b?.width) setOrigin(Math.max(0, b.left + b.width / 2 - PANEL_LEFT)); setPhase('open') }
  const close = (restoreFocus = true) => { setPhase(c => c === 'open' ? (reducedMotion() ? 'closed' : 'closing') : c); if (restoreFocus) button.current?.focus({ preventScroll: true }) }
  const choose = (v: ApexChatTarget) => { setTarget(v); try { localStorage.setItem(TAB_KEY, v) } catch { /* The native conversation remains durable. */ } }

  useEffect(() => { if (phase !== 'closing') return; const timer = window.setTimeout(() => setPhase('closed'), EXIT_MS); return () => window.clearTimeout(timer) }, [phase])

  // Each open and each tab checks its conversation again, without clearing what is on screen. A
  // reply is kept for its own tab, and only the latest request of that tab counts.
  useEffect(() => {
    if (!open) return
    const wanted = target, req = (requests.current[wanted] ?? 0) + 1
    requests.current[wanted] = req
    void loadApexChat(wanted).then(
      loadedId => { if (requests.current[wanted] === req) setSlots(cur => ({ ...cur, [wanted]: { id: loadedId } })) },
      err => { if (requests.current[wanted] === req) setSlots(cur => ({ ...cur, [wanted]: { id: cur[wanted]?.id, error: errorText(err) } })) }
    )
  }, [open, target, attempt])

  useEffect(() => { try { localStorage.setItem(SLOTS_KEY, JSON.stringify(Object.fromEntries(APEX_CHAT_TARGETS.flatMap(v => slots[v]?.id ? [[v, slots[v]!.id]] : [])))) } catch { /* Opening again checks the main process anyway. */ } }, [slots])
  useEffect(() => { if (!open || !id) return; setApexChatView(id); return () => setApexChatView(undefined) }, [open, id])
  useEffect(() => { if (open && id && unread) void api.setUnread(id, false).catch(() => {}) }, [open, id, unread])

  // Model/account pickers are portalled into the document; they belong to this panel too.
  usePopoverDismiss(open, [panel, button], close, { ignoreClosest: '.popover, .context-menu, dialog[open], .modal-backdrop', ignoreModalOnEsc: true, extraWindowEvents: REVEAL_EVENTS })

  const working = (v: ApexChatTarget) => ['starting', 'running', 'waiting'].includes((v === 'mac' ? macStatus : mobileStatus) ?? '')

  return <>
    <button ref={button} type="button" className="apex-chats-toggle no-drag"
      title={t('Conversations pour modifier Apex Mac et Apex Mobile', 'Conversations for changing Apex Mac and Apex Mobile')}
      aria-label={t('Conversations Apex', 'Apex conversations')} aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? 'apex-chats' : undefined}
      onClick={() => open ? close() : show()}>
      <IconPen width={13} height={13} aria-hidden="true" /><span>Apex</span>
      {!open && (working('mac') || working('mobile')) && <span className="dot working" aria-hidden="true" />}
    </button>
    {phase !== 'closed' && createPortal(
      <div ref={panel} id="apex-chats" className="apex-chats popover" data-state={open ? 'open' : 'closing'} inert={!open}
        style={origin === undefined ? undefined : { '--apex-chats-origin': `${origin}px` } as CSSProperties}
        role="dialog" aria-modal="false" aria-label={t('Conversations Apex', 'Apex conversations')}>
        <header className="apex-chats-header">
          <div className="apex-chat-tabs" role="tablist" aria-label={t('Application à modifier', 'App to change')}>
            {APEX_CHAT_TARGETS.map(value => (
              <button key={value} id={`apex-chat-tab-${value}`} type="button" role="tab" aria-selected={target === value} aria-controls="apex-chat-content" tabIndex={target === value ? 0 : -1}
                onClick={() => choose(value)} onKeyDown={e => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
                  e.preventDefault()
                  const next = e.key === 'Home' ? 'mac' : e.key === 'End' ? 'mobile' : value === 'mac' ? 'mobile' : 'mac'
                  choose(next); document.getElementById(`apex-chat-tab-${next}`)?.focus()
                }}><span>{apexChatTitle(value)}</span>{working(value) && <span className="dot working" aria-label={t('En cours', 'Running')} />}</button>
            ))}
          </div>
          <div className="apex-chats-actions">
            {summary && <div className="conv-account apex-chat-account" title={account?.email}><Badge account={account} size={18} /><span>{account?.label ?? t('Compte inconnu', 'Unknown account')}<span className="account-provider">{PROVIDER_NAMES[providerOf(account)]}</span></span></div>}
            <ResumeInterrupted current={summary} />
            {summary && <button type="button" className="icon-button" title={t('Ouvrir dans la vue principale', 'Open in main view')} aria-label={t('Ouvrir dans la vue principale', 'Open in main view')} onClick={() => { close(false); void select(summary.id) }}><IconExternal width={13} height={13} /></button>}
            <button type="button" className="icon-button" aria-label={t('Fermer le panneau Apex', 'Close Apex panel')} title={t('Fermer', 'Close')} onClick={() => close()}><IconX width={14} height={14} /></button>
          </div>
        </header>
        <div className="apex-chat-content" id="apex-chat-content" role="tabpanel" aria-labelledby={`apex-chat-tab-${target}`}>
          {summary ? <>
            <div className="apex-chat-context"><button type="button" className="conv-path" title={t('Afficher dans le Finder', 'Show in Finder')} onClick={() => void api.reveal(summary.cwd)}>{shortPath(summary.cwd)}</button></div>
            <Conversation key={summary.id} sessionId={summary.id} compact />
          </> : error ? <div className="apex-chat-notice" role="alert"><p>{error}</p><div><button type="button" className="btn" onClick={() => setAttempt(v => v + 1)}>{t('Réessayer', 'Retry')}</button><button type="button" className="btn" onClick={() => openAccounts(true)}>{t('Comptes', 'Accounts')}</button></div></div>
            : <div className="apex-chat-notice" role="status" tabIndex={-1}><span className="apex-chat-spinner" aria-hidden="true" />{t('Ouverture de la conversation…', 'Opening conversation…')}</div>}
        </div>
      </div>,
      document.body
    )}
  </>
}

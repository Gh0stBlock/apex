import {WorkActions,type WorkRequest} from './WorkActions'
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import { flushSync } from 'react-dom'
import { ABLITERATION_CONSOLE } from '../../../shared/abliteration'
import { ACTIVITY_LABELS, conversationActivity } from '../../../shared/activity'
import { EXPERIENTIAL_CONSOLE } from '../../../shared/experiential'
import { GROK_CONSOLE } from '../../../shared/grok'
import { knownFileIndex, knownMediaPaths } from '../../../shared/knownFiles'
import { isModuleEnabled } from '../../../shared/modules'
import type { ReceiptEngine } from '../../../shared/pendingMessages'
import { conversationTurns, deferredUserTurn, stabilizeTurns, type ConversationTurn } from '../../../shared/process'
import { accountReserveState, isFullQuotaActive, supportsAutoRouting } from '../../../shared/quota'
import { isApiAccount, providerOf, PROVIDER_NAMES, type Account, type LimitInfo, type SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import type { ConversationView } from '../conversationState'
import { memberIds, sessionById } from '../sessionIndex'
import { api, cancelLimitPause, continueOn, dismissActionError, dismissSearchJump, forkSession, loadEarlier, openAccounts, overrideReserve, refreshConversation, updateSession, useApp } from '../store'
import { clockTime, isLimited, limitResetsAt, shortPath } from '../util'
import { BackgroundActivity } from './BackgroundActivity'
import { Badge } from './Badge'
import { BrowserToggle } from './BrowserPane'
import { CloudActivity } from './CloudActivity'
import { CodeSessionContext, CodeToggle } from './CodeActions'
import { Composer } from './Composer'
import { ConversationFindBar, ConversationFindToggle, OPEN_CONVERSATION_FIND } from './ConversationFind'
import { OrganizerMergeProgress } from './GroupMergeProgress'
import { IconX, IconChat, IconSliders } from './icons'
import { ItemView } from './Items'
import { DesignButton, GitHubBridgeButton, JarvisButton } from './lazyModules'
import { LocalServerLinks, useLocalServers } from './LocalServerBadge'
import { KnownFilesContext, LocalFileContext } from './Markdown'
import { PermissionCard } from './PermissionCard'
import { resolveDisplayAccount } from './pickerOptions'
import { Process } from './Process'
import { ProjectMembership } from './ProjectsPage'
import { ReleaseProgress } from './ReleaseProgress'
import { ResumeInterrupted } from './ResumeInterrupted'
import { SignInBanner } from './SignInBanner'
import { useTraffic } from './Traffic'
import { savedAnchor, useConversationScroll } from './useConversationScroll'
import { behindLayer } from './ui'
import { DRAW_WHOLE_THREAD, useTurnWindow } from './useTurnWindow'
import './design.css'
import './github-bridge.css'
import './jarvis.css'

// Both follow the store by themselves: what is written in the thread redraws neither.
const ThreadComposer = memo(Composer), ThreadCloudActivity = memo(CloudActivity)

function LimitBanner({ sessionId, limit, accounts }: { sessionId: string; limit: LimitInfo; accounts: Account[] }) {
  const { t } = useI18n()
  const fullQuota = useApp(st => isFullQuotaActive(st.prefs))
  const from = accounts.find(a => a.id === limit.accountId)
  const targetModel = limit.model ?? 'default'
  const others = accounts.filter(a => {
    if (a.id === limit.accountId || providerOf(a) !== providerOf(from) || !a.loggedIn || isLimited(a)) return false
    const p = providerOf(a)
    if (!supportsAutoRouting(p)) return true
    const tier = accountReserveState(a, targetModel).tier
    return tier === 'under_reserve' || tier === 'unknown' || (fullQuota && tier === 'reserve')
  })
  const resets = limit.resumeAt ?? limitResetsAt(from) ?? limit.resetsAt
  const heading = limit.reserve
    ? t('Pause réserve · marge préservée', 'Reserve pause · headroom protected')
    : `${from ? `${from.letter} · ${from.label}` : t('Ce compte', 'This account')} ${t('a atteint sa limite', 'has reached its usage limit')}`
  return (
    <div className="banner limit">
      <div className="banner-text">
        <strong>{heading}</strong>
        {resets
          ? <span> · {limit.autoResume ? t('reprise auto à', 'auto-resumes at') : t('reprise à', 'resets at')} {clockTime(resets)}</span>
          : limit.autoResume ? <span> · {t('reprise auto dès que les crédits se libèrent', 'auto-resumes as soon as credits reopen')}</span> : null}
        <div className="muted small">
          {limit.message}
          {!limit.autoResume && limit.lastPrompt ? ` · ${t('ton dernier message sera renvoyé sur le compte choisi', 'your last message will be resent on the chosen account')}` : ''}
        </div>
      </div>
      <div className="banner-actions">
        {isApiAccount(from) && <button type="button" className="btn" onClick={() => void api.openExternal(from?.provider === 'experiential' ? EXPERIENTIAL_CONSOLE : from?.provider === 'grok-api' ? GROK_CONSOLE : ABLITERATION_CONSOLE)}>{t('Gérer les crédits', 'Manage credits')} ↗</button>}
        {others.map(a => <button type="button" key={a.id} className="btn primary" onClick={() => void continueOn(sessionId, a.id)}><Badge account={a} size={15} /> {t('Continuer sur', 'Continue on')} {a.label}</button>)}
        {limit.reserve && limit.autoResume && <button type="button" className="btn" onClick={() => void overrideReserve(sessionId)}>{t('Continuer quand même (marge)', 'Use reserve now')}</button>}
        {limit.autoResume && <button type="button" className="btn" onClick={() => void cancelLimitPause(sessionId)}>{t('Annuler la reprise auto', 'Cancel auto-resume')}</button>}
        {!others.length && !limit.autoResume && <button type="button" className="btn" onClick={() => openAccounts(true)}>{t('Ajouter un compte')}</button>}
      </div>
    </div>
  )
}

const Header = memo(function Header({ s, account, findOpen, onToggleFind, onWork }: { s: SessionSummary; account: Account | undefined; findOpen: boolean; onToggleFind: () => void; onWork:()=>void }) {
  const { t } = useI18n()
  const designEnabled = useApp(st => isModuleEnabled(st.prefs, 'design'))
  const jarvisEnabled = useApp(st => isModuleEnabled(st.prefs, 'jarvis'))
  const githubBridgeEnabled = useApp(st => isModuleEnabled(st.prefs, 'githubBridge'))
  const header = useRef<HTMLElement>(null), servers = useLocalServers(header, s.id, s.lastActivityAt)
  const [editing, setEditing] = useState(false)
  const hasModuleActions = designEnabled || jarvisEnabled || githubBridgeEnabled
  const detached = !!new URLSearchParams(location.search).get('detached')
  return (
    <header className="conv-header drag" ref={header}>
      <div className="conv-title-wrap">
        {editing ? (
          <input className="conv-title-input no-drag" autoFocus defaultValue={s.title}
            onBlur={e => { setEditing(false); const next = e.target.value.trim(); if (next && next !== s.title) void updateSession(s.id, { title: next }) }}
            onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); if (e.key === 'Escape') setEditing(false) }} />
        ) : (
          <h1 className="conv-title no-drag" title={t('Double-clic pour renommer')} onDoubleClick={() => setEditing(true)}>{s.title}</h1>
        )}
        <div className="conv-context no-drag">
          <button type="button" className="conv-path no-drag" title={t('Afficher dans le Finder')} onClick={() => void api.reveal(s.cwd)}>{shortPath(s.cwd)}</button>
          <LocalServerLinks snapshot={servers} conversationId={s.id} />
        </div>
      </div>
      <div className="conv-header-meta no-drag">
        <div className="conv-account" title={[account?.label, PROVIDER_NAMES[providerOf(account)], account?.email].filter(Boolean).join(' · ')}>
          <Badge account={account} size={18} />
          <span className="conv-account-text">
            <span className="conv-account-label">{account?.label ?? t('Compte inconnu', 'Unknown account')}</span>
            <span className="account-provider">{PROVIDER_NAMES[providerOf(account)]}{s.accountRouting === 'auto' ? ' · Auto' : ''}</span>
          </span>
        </div>
        <ProjectMembership sessionId={s.id} projectId={s.projectId} />
      </div>
      <div className="conv-header-actions no-drag">
        <ResumeInterrupted current={s} />
        {hasModuleActions && (
          <>
            <div className="conv-header-group">
              {designEnabled && <DesignButton />}
              {jarvisEnabled && <JarvisButton />}
              {githubBridgeEnabled && <GitHubBridgeButton />}
            </div>
            <span className="conv-header-sep" aria-hidden="true" />
          </>
        )}
        <div className="conv-header-group">
          <button type="button" className="icon-button work-trigger" aria-label={t('Actions du fil','Conversation actions')} title={t('Actions du fil','Conversation actions')} onClick={onWork}><IconSliders width={15} height={15}/></button>
          <ConversationFindToggle open={findOpen} onToggle={onToggleFind} />
          <CodeToggle sessionId={s.id} />
          <BrowserToggle />
          {detached && <button type="button" className="icon-button" aria-label={t('Fermer cette fenêtre', 'Close this window')} title={t('Fermer cette fenêtre', 'Close this window')} onClick={() => void api.closeWindow()}><IconX width={14} height={14} /></button>}
        </div>
      </div>
    </header>
  )
})

/** What changes with each piece of the reply being written. `TurnProcess` alone reads it. */
const LIVE_FIELDS = ['draft', 'thinking', 'loadedAt'] as const satisfies readonly (keyof ConversationView)[]
type Thread = Omit<ConversationView, (typeof LIVE_FIELDS)[number]>
function sameThread(a: ConversationView, b: ConversationView): boolean {
  return a === b || ([...Object.keys(a), ...Object.keys(b)] as (keyof ConversationView)[]).every(key => a[key] === b[key] || LIVE_FIELDS.some(field => field === key))
}
/** The conversation as one object that stays the same while only the reply being written changes. */
function useThread(sessionId: string): Thread | undefined {
  const kept = useRef<ConversationView>(undefined)
  return useApp(s => {
    const next = s.convs[sessionId]
    return next && kept.current && sameThread(kept.current, next) ? kept.current : kept.current = next
  })
}

/** The work of one turn. The turn being answered follows its own live text, so a piece of it redraws nothing else. */
const TurnProcess = memo(function TurnProcess({ sessionId, onLiveText, ...process }: Omit<ComponentProps<typeof Process>, 'draft' | 'thinking'> & { sessionId: string; onLiveText: () => void }) {
  const draft = useApp(s => process.active ? s.convs[sessionId]?.draft : undefined), thinking = useApp(s => process.active ? s.convs[sessionId]?.thinking : undefined)
  useLayoutEffect(() => { if (draft) onLiveText() }, [draft])
  return <Process {...process} draft={draft} thinking={thinking} />
})

export function Conversation({ sessionId, compact = false }: { sessionId: string; compact?: boolean }) {
  const { t } = useI18n()
  const conv = useThread(sessionId)
  const sendingItems = useApp(s => s.sendingItems?.[sessionId])
  // Targeted selectors avoid rerendering the active conversation when unrelated catalog entries update.
  const summary = useApp(s => sessionById(s.sessions, sessionId))
  const memberSignature = useApp(s => memberIds(s.sessions, sessionId))
  const accounts = useApp(s => s.accounts)
  const status = useApp(s => s.statuses[sessionId] ?? 'idle')
  const background = useApp(s => s.backgrounds[sessionId])
  const error = useApp(s => s.attentionErrors[sessionId])
  const updates = useApp(s => s.updates)
  const jump = useApp(s => s.searchJump?.sessionId === sessionId ? s.searchJump : undefined)
  const [work,setWork]=useState<WorkRequest>()
  const openWork=useCallback(()=>setWork({}),[])
  const [findOpen, setFindOpen] = useState(false)
  const [findFocusTick, setFindFocusTick] = useState(0)
  const [findMessageId, setFindMessageId] = useState<string | undefined>()
  const activeHighlightId = findMessageId ?? jump?.resolvedId
  const prevTurns = useRef<ConversationTurn[]>([])
  const working = status === 'running' || status === 'starting' || status === 'waiting'
  const turns = useMemo(() => (prevTurns.current = stabilizeTurns(prevTurns.current, conversationTurns(conv?.items ?? [], working))), [conv?.items, working])
  const fullQuota = useApp(st => isFullQuotaActive(st.prefs))
  const account = resolveDisplayAccount(accounts, summary, working || !!background?.count, undefined, fullQuota)
  const { start, drawn, drawMore, drawTo } = useTurnWindow(turns, !!conv?.loaded, savedAnchor(sessionId))
  const loadEarlierPage = useCallback(async () => { if (!flushSync(() => drawMore())) await loadEarlier(sessionId) }, [sessionId])
  const scroll = useConversationScroll(sessionId, !!conv && (conv.loaded || conv.items.length > 0), [conv?.items, start, conv?.pending, conv?.limit, status, sendingItems], {
    hasMore: start > 0 || !!conv?.history.hasMore, loading: !start && !!conv?.loading, auto: start > 0 || !conv?.loadError && !jump?.pending, load: loadEarlierPage
  }, !!conv?.loaded)
  const { hold } = scroll
  const drawWhole = useCallback(() => { flushSync(() => drawMore(Infinity, hold)) }, [])
  useEffect(() => {
    // Select all and going to the top reach every message, drawn or not, unless they are meant for something else.
    const own = () => scroll.scroller.current?.closest('.conversation')
    const onSelectAll = (e: Event) => { if (e.target === document.body && !behindLayer(own())) drawWhole() }
    const onTop = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Home' && !(e.key === 'ArrowUp' && e.metaKey) || behindLayer(own())) return
      const target = e.target as Element
      if ((target === document.body || own()?.contains(target)) && !target.closest('input, textarea, select, [contenteditable]')) drawWhole()
    }
    document.addEventListener('selectstart', onSelectAll)
    window.addEventListener('keydown', onTop)
    window.addEventListener(DRAW_WHOLE_THREAD, drawWhole)
    return () => { document.removeEventListener('selectstart', onSelectAll); window.removeEventListener('keydown', onTop); window.removeEventListener(DRAW_WHOLE_THREAD, drawWhole) }
  }, [])
  useLayoutEffect(() => {
    // Turns folded into one line can leave nothing to scroll: twice as many are drawn until there is.
    const element = scroll.scroller.current
    if (start && element?.clientHeight && element.scrollHeight <= element.clientHeight) drawMore(turns.length - start, hold)
  }, [start, turns])

  const toggleFind = useCallback(() => { drawWhole(); setFindOpen(prev => { if (!prev) setFindFocusTick(n => n + 1); return !prev }) }, [])
  const closeFind = useCallback(() => setFindOpen(false), [])
  useEffect(() => {
    if (compact) return
    const onFind = (e: Event) => { e.preventDefault(); drawWhole(); setFindOpen(true); setFindFocusTick(n => n + 1) }
    window.addEventListener(OPEN_CONVERSATION_FIND, onFind)
    return () => window.removeEventListener(OPEN_CONVERSATION_FIND, onFind)
  }, [compact])
  const lastItem = conv?.items.at(-1)
  const findContentKey = `${start}:${conv?.items.length ?? 0}:${lastItem?.id ?? ''}:${lastItem?.kind === 'text' ? lastItem.text.length : 0}:${conv?.hiddenBefore ?? 0}`
  const foregroundTurn = useMemo(() => turns.findLast(turn => !deferredUserTurn(turn.user))?.id, [turns])
  const releaseTurn = useMemo(() => turns.find(turn => turn.id === foregroundTurn), [turns, foregroundTurn])
  const { pauseFollow } = scroll
  const backgroundTurn = background?.count && !background.unconfirmed ? foregroundTurn : undefined
  const revealRun = useCallback((first: string) => { flushSync(() => drawTo(first)) }, [])
  const traffic = useTraffic(turns, backgroundTurn, activeHighlightId, pauseFollow, revealRun, drawn[0]?.id)
  const engine: ReceiptEngine = status === 'waiting' ? 'waiting' : working ? 'working' : 'idle'
  const checkDelivery = useCallback(() => refreshConversation(sessionId), [sessionId])
  // Media paths the agent actually used, so a reply naming only `shot.png` previews the right file.
  // The index only changes identity when the set of paths changes, not on every streamed patch.
  const knownPaths = useMemo(() => knownMediaPaths(conv?.items ?? []), [conv?.items])
  const knownSignature = knownPaths.join('\n')
  const knownFiles = useMemo(() => knownFileIndex(knownPaths), [knownSignature])

  useEffect(() => {
    if (!jump) return
    scroll.pauseFollow()
    if (!jump.resolvedId) return
    let frame = 0, attempts = 0
    const target = () => [...(scroll.scroller.current?.querySelectorAll<HTMLElement>('[data-message-id]') ?? [])].find(n => n.dataset.messageId === jump.resolvedId)
    const reveal = () => {
      if (!target()) drawWhole()
      const node = target()
      if (node) { node.scrollIntoView?.({ block: 'center' }); node.focus({ preventScroll: true }) }
      else if (++attempts < 10) frame = requestAnimationFrame(reveal)
    }
    frame = requestAnimationFrame(reveal)
    return () => cancelAnimationFrame(frame)
  }, [jump?.ticket, jump?.resolvedId])

  if (!summary && !conv) return <div className="conv-empty">{t('Conversation introuvable')}</div>
  const s: SessionSummary = summary ?? ({
    id: sessionId, title: 'Nouvelle conversation', cwd: '', accountId: null, pinned: false, archived: false,
    lastActivityAt: Date.now(), source: 'relais', hasTranscript: false, status, heldElsewhere: false
  } as SessionSummary)
  const activity = conversationActivity(s, { status, background, error })
  const reading = !!conv?.loading && !scroll.loadingEarlier
  const older = (conv?.hiddenBefore ?? 0) + turns.slice(0, start).reduce((sum, turn) => sum + (turn.user ? 1 : 0) + turn.process.length + turn.messages.length, 0)
  // The turn at work and the background tasks already say this in the thread and above the composer.
  const saidBelow = !reading && !activity.queued && !activity.unconfirmed && ['starting', 'running', 'background'].includes(activity.kind)

  return (
    <CodeSessionContext.Provider value={compact ? null : sessionId}><LocalFileContext.Provider value={s.cwd}><KnownFilesContext.Provider value={knownFiles}>
      <div className="conversation">
        {!compact && <Header s={s} account={account} findOpen={findOpen} onToggleFind={toggleFind} onWork={openWork} />}
        {jump && (
          <div className="search-jump-banner" role="status">
            <span>{jump.pending ? t('Lecture du message trouvé…', 'Opening matching message…') : jump.missing ? t('Résultat trouvé, mais hors de l’historique affichable. L’historique natif est conservé.', 'Match found outside the displayable history. Native history is retained.') : t('Message trouvé dans la recherche', 'Message found in search')}</span>
            <button type="button" aria-label={t('Fermer le résultat de recherche', 'Dismiss search result')} onClick={dismissSearchJump}><IconX width={13} height={13} /></button>
          </div>
        )}
        {(memberSignature || summary?.coordinatesPRs) && <OrganizerMergeProgress id={sessionId} signature={memberSignature} />}
        {(activity.kind !== 'idle' || reading) && (
          <div className={saidBelow ? 'visually-hidden' : 'conversation-status'} role="status">
            <span>{conv?.loading ? t('Lecture de l’historique…', 'Reading history…') : t(...ACTIVITY_LABELS[activity.kind])}</span>
            {activity.queued > 0 && <span>{activity.queued} {t('message(s) en attente', 'queued message(s)')}</span>}
            {activity.unconfirmed > 0 && <span>{activity.unconfirmed} {t('état(s) non confirmé(s)', 'unconfirmed state(s)')}</span>}
          </div>
        )}
        <div className="messages-wrap">
          {!compact && (
            <ConversationFindBar open={findOpen} focusTick={findFocusTick} scroller={scroll.scroller} contentKey={findContentKey}
              hasMore={!!conv?.history.hasMore} loadingEarlier={!!conv?.loading} onLoadEarlier={scroll.loadEarlier}
              onPauseFollow={scroll.pauseFollow} onActiveMessage={setFindMessageId} onClose={closeFind} />
          )}
          <div className="messages" data-jarvis-scroll="conversation" ref={scroll.scroller} onScroll={scroll.onScroll} onWheel={scroll.onWheel}>
            <div className="messages-inner">
              {compact && conv?.loaded && !conv.items.length && <div className="apex-chat-empty"><strong>{t('Que veux-tu changer ?', 'What would you like to change?')}</strong><span>{t('Cette conversation reste ici pour la prochaine fois.', 'This conversation stays here for next time.')}</span></div>}
              {!conv && <div className="loading" role="status">{t('Chargement…')}</div>}
              {conv?.loadError && <div className="history-error" role="alert"><span>{t('Historique non actualisé', 'History not refreshed')} : {conv.loadError}</span><button type="button" className="btn small" disabled={conv.loading} onClick={() => void scroll.preserve(() => refreshConversation(sessionId))}>{t('Réessayer la lecture', 'Retry loading')}</button></div>}
              {conv && (start > 0 || conv.history.hasMore) && <div className="history-toolbar"><button type="button" className="btn small" disabled={!start && conv.loading} onClick={scroll.loadEarlier}>{!start && conv.loading ? t('Lecture…', 'Reading…') : t('Charger les messages précédents', 'Load earlier messages')}</button>{older > 0 && <span className="small muted">{older} {t('éléments plus anciens', 'older items')}</span>}</div>}
              {conv?.history.limited && <div className="notice info">{t('Affichage borné pour les très longs historiques. L’historique natif est conservé.', 'Display is bounded for very long histories. Native history is retained.')}</div>}
              {drawn.map(turn => {
                const user = turn.user?.kind === 'user' ? turn.user : undefined
                const turnProvider = user?.provider ?? s.provider
                const currentModel = account?.models?.find(m => m.value === s.model)?.resolvedModel ?? s.model
                const simulationModel = user?.engineModel || (turnProvider === s.provider ? currentModel : undefined)
                const { quiet, folded, empty, showProcess, processKey } = traffic.view(turn)
                const markOpen = quiet ? traffic.markOpen : undefined
                return (
                <div className={`conversation-turn${quiet ? ' quiet-turn' : ''}`} key={turn.id} data-turn-id={turn.id} hidden={empty}>
                  {traffic.runLine(turn.id)}
                  {user && <div data-message-id={user.id} tabIndex={-1} hidden={folded} className={traffic.className(user.id)}><ItemView item={user} searchHighlight={activeHighlightId === user.id} work={showProcess ? undefined : turn} engine={user.delivery && user.delivery !== 'sent' ? engine : undefined} onInspect={pauseFollow} onOpenChange={markOpen} onCheckDelivery={checkDelivery} /></div>}
                  {showProcess && <TurnProcess sessionId={sessionId} onLiveText={scroll.settle} quiet={quiet} openKey={processKey} startedAt={user?.timestamp} acknowledged={user?.delivery === 'sent'} provider={turnProvider} starting={turn.active && status === 'starting'} searchItemId={activeHighlightId} items={turn.process} active={turn.active} completed={turn.completed} waiting={turn.active && status === 'waiting'} usage={turn.usage} models={turn.models} hasResponse={turn.messages.some(item => item.kind === 'text')} simulationModel={simulationModel} backgroundActive={turn.id === backgroundTurn} onInspect={pauseFollow} onOpenChange={markOpen} />}
                  {turn.messages.map(item => <Fragment key={item.id}>{traffic.runLine(item.id)}<div data-message-id={item.id} tabIndex={-1} hidden={traffic.folded(item.id)} className={traffic.className(item.id)}><ItemView item={item} searchHighlight={activeHighlightId === item.id} onInspect={pauseFollow} onOpenChange={traffic.markOpen} />{!compact && item.kind==='text' && item.text.trim() && <button className="work-reply" type="button" title={t('Vérifier tout ou partie de cette réponse','Check this reply or the selected passage')} onMouseDown={e=>e.preventDefault()} onClick={e=>{
                    const selection=window.getSelection(), host=e.currentTarget.parentElement
                    const selected=selection && !selection.isCollapsed && host?.contains(selection.anchorNode) && host.contains(selection.focusNode) ? selection.toString().trim() : ''
                    setWork({action:'opinion',message:item.id,quote:(selected || item.text).slice(0,16000)})
                  }}><IconChat width={12} height={12}/>{t('Deuxième avis','Second opinion')}</button>}</div></Fragment>)}
                </div>
                )
              })}
              {sendingItems?.filter(item => !conv?.index.has(item.id)).map(item => <ItemView key={item.id} item={item} onInspect={scroll.pauseFollow} />)}
              {conv?.pending.map(p => <PermissionCard key={p.requestId} sessionId={sessionId} req={p} />)}
            </div>
          </div>
          {!scroll.atBottom && <button type="button" className="jump-latest" onClick={scroll.latest}>{t('Derniers messages', 'Latest messages')} ↓</button>}
        </div>
        {work && <WorkActions session={sessionId} request={work} close={()=>setWork(undefined)}/>}
        <div className="composer-wrap">
          <ReleaseProgress key={`${sessionId}:${foregroundTurn ?? 'none'}`} turn={releaseTurn} activity={activity} updates={updates ?? undefined} />
          {conv?.actionError && <div className="history-error" role="alert"><span>{conv.actionError}</span><button type="button" className="icon-button" aria-label={t('Masquer cette erreur', 'Dismiss this error')} onClick={() => dismissActionError(sessionId)}><IconX width={12} height={12} /></button></div>}
          <BackgroundActivity state={background} sessionId={sessionId} canStop={activity.canStopLocal} />
          <ThreadCloudActivity sessionId={sessionId} />
          {conv?.limit && <LimitBanner sessionId={sessionId} limit={conv.limit} accounts={accounts} />}
          {!conv?.limit && <SignInBanner sessionId={sessionId} account={account} accounts={accounts} items={conv?.items} working={working} />}
          {summary?.heldElsewhere && status === 'idle' && (
            <div className="banner held">
              <div className="banner-text">
                <strong>{t('Ouverte dans une autre app')}</strong>
                <div className="muted small">{t('Elle tourne dans l’app Claude ou un terminal. Écrire ici en même temps mélangerait l’historique.')}</div>
              </div>
              <div className="banner-actions">
                <button type="button" className="btn primary" onClick={() => void forkSession(sessionId)}>{t('Créer une copie ici')}</button>
              </div>
            </div>
          )}
          <ThreadComposer sessionId={sessionId} />
        </div>
      </div>
    </KnownFilesContext.Provider></LocalFileContext.Provider></CodeSessionContext.Provider>
  )
}

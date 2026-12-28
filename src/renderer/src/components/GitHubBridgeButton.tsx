import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { REVEAL_MAIN_CONVERSATION } from '../../../shared/conversationLinks'
import { fileSizeLabel } from '../../../shared/fileAttachments'
import {
  buildBridgeRecap, classifyBridgeAttachment, EMPTY_GITHUB_BRIDGE_SNAPSHOT, summarizeBridgeText,
  type GitHubBridgeAttachment, type GitHubBridgeAttachmentInput, type GitHubBridgeAttentionItem,
  type GitHubBridgeComment, type GitHubBridgePreparedAttachment, type GitHubBridgeWatcherReason
} from '../../../shared/githubBridge'
import { isModuleEnabled } from '../../../shared/modules'
import type { SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, select, toast, updateSession, useApp } from '../store'
import { hourMinute } from '../time'
import { AgentChatPickers, type AgentChatModelPatch } from './AgentChatPickers'
import { IconChat, IconCheck, IconChevronDown, IconCopy, IconDocument, IconExternal, IconImage, IconSliders, IconUsers, IconX } from './icons'
import { errorText, reducedMotion, useCopyState, usePopoverDismiss } from './ui'
// github-bridge.css is imported by the eager importers (NewSession, Conversation) so its place in the cascade stays fixed.

type Phase = 'closed' | 'open' | 'closing'
type Drawer = 'none' | 'share' | 'settings'
type ComposerMode = 'agent' | 'room'
type ResizeEdge = 'w' | 's' | 'sw'
type AttentionEntry = { bridgeId: string; label?: string; item: GitHubBridgeAttentionItem }
interface DraftAttachment { key: string; name: string; kind: GitHubBridgeAttachment['kind']; size: number; input: GitHubBridgeAttachmentInput; previewUrl?: string }

const EXIT_MS = 140
const PEEK_MS = 6_000
const UNPLUG_CONFIRM_MS = 4_000
const MAX_DRAFT_ATTACHMENTS = 6
const MAX_DRAFT_ATTACHMENT_BYTES = 25 * 1024 * 1024
const SIZE_STORAGE_KEY = 'apex-agent-chat-size'
const DEFAULT_SIZE = { width: 520, height: 660 }
const INLINE_TOKEN_RE = /(https?:\/\/[^\s<>()]+|`[^`\n]+`|\*\*[^*\n]+\*\*)/g
const EMPTY_BRIDGE_SESSIONS: SessionSummary[] = []
const POPOVER_DISMISS_EVENTS = [REVEAL_MAIN_CONVERSATION] as const
const WATCHER_REASONS: Partial<Record<GitHubBridgeWatcherReason, [string, string]>> = {
  'auto-off': ['Veille coupée (mode manuel)', 'Watcher off (manual mode)'],
  paused: ['Veille en pause', 'Watcher paused'],
  auth: ['GitHub non connecté', 'GitHub not connected'],
  'poll-errors': ['Erreurs de lecture GitHub', 'GitHub read errors'],
  connecting: ['Connexion…', 'Connecting…'],
  stale: ['Plus de nouvelles de GitHub depuis 1 min', 'No GitHub poll for over a minute'],
  stopped: ['Veille arrêtée', 'Watcher stopped']
}

const runWithToast = (task: Promise<unknown>) => void task.catch(err => toast(errorText(err)))
const defined = <T extends Record<string, unknown>>(obj: T) =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== ''))

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { const s = typeof reader.result === 'string' ? reader.result : '', i = s.indexOf(','); resolve(i >= 0 ? s.slice(i + 1) : s) }
    reader.onerror = () => reject(new Error('Lecture du fichier impossible.'))
    reader.readAsDataURL(file)
  })
}

function attachmentBadgeLabel(att: { name: string; kind: GitHubBridgeAttachment['kind'] }): string {
  if (att.kind === 'image') return 'IMG'
  if (att.kind === 'video') return 'VIDEO'
  if (att.kind === 'markdown') return 'MD'
  return /\.([A-Za-z0-9]{1,5})$/.exec(att.name)?.[1]?.toUpperCase() || 'FILE'
}

function clampSize(size: { width: number; height: number }) {
  const maxW = typeof window !== 'undefined' ? Math.max(380, Math.min(920, window.innerWidth - 28)) : 920
  const maxH = typeof window !== 'undefined' ? Math.max(400, window.innerHeight - 64) : 900
  return { width: Math.round(Math.min(maxW, Math.max(380, size.width))), height: Math.round(Math.min(maxH, Math.max(400, size.height))) }
}

function useResizablePanel(panelRef: React.RefObject<HTMLDivElement | null>, open: boolean) {
  const [size, setSize] = useState(() => {
    try {
      const p = JSON.parse(localStorage.getItem(SIZE_STORAGE_KEY) ?? 'null') as { width?: unknown; height?: unknown } | null
      if (p && typeof p.width === 'number' && Number.isFinite(p.width) && typeof p.height === 'number' && Number.isFinite(p.height)) return { width: p.width, height: p.height }
    } catch { /* Ignore unreadable storage. */ }
    return DEFAULT_SIZE
  })
  const [resizing, setResizing] = useState(false)
  const sizeRef = useRef(size), release = useRef<(() => void) | undefined>(undefined)
  sizeRef.current = size
  // A panel closed in the middle of a drag leaves no listener behind and saves nothing.
  useEffect(() => { if (!open) { release.current?.(); setResizing(false) } }, [open])
  useEffect(() => () => release.current?.(), [])

  const startResize = (edge: ResizeEdge) => (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault(); event.stopPropagation()
    const rect = panelRef.current?.getBoundingClientRect()
    const startW = rect?.width || sizeRef.current.width, startH = rect?.height || sizeRef.current.height
    const { clientX: startX, clientY: startY } = event
    release.current?.()
    setResizing(true)
    const onMove = (e: PointerEvent) => {
      const clamped = clampSize({
        width: edge === 'w' || edge === 'sw' ? startW + (startX - e.clientX) : startW,
        height: edge === 's' || edge === 'sw' ? startH + (e.clientY - startY) : startH
      })
      sizeRef.current = clamped; setSize(clamped)
    }
    const onUp = () => {
      setResizing(false)
      try { localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(sizeRef.current)) } catch { /* best-effort */ }
      release.current?.()
    }
    release.current = () => {
      release.current = undefined
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  return { size: clampSize(size), resizing, startResize }
}

function renderMessageText(body: string) {
  const parts = body.split(INLINE_TOKEN_RE)
  if (parts.length === 1) return body
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      if (/^https?:\/\//i.test(part)) {
        const cleaned = part.replace(/[.,;!?]+$/, '')
        return <Fragment key={`${i}-${cleaned}`}><button type="button" className="agent-chat-inline-link" title={cleaned} onClick={() => void api.openExternal(cleaned)}>{cleaned}</button>{part.slice(cleaned.length)}</Fragment>
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) return <code key={i} className="agent-chat-inline-code">{part.slice(1, -1)}</code>
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={i}>{part.slice(2, -2)}</strong>
    }
    return <Fragment key={i}>{part}</Fragment>
  })
}

function BridgeBanner({ tone, children, action }: { tone: 'ok' | 'warn' | 'error'; children: ReactNode; action?: { label: string; onClick: () => void } }) {
  return (
    <div className={`gh-bridge-banner ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
      <span>{children}</span>
      {action && <button type="button" className="btn small" onClick={action.onClick}>{action.label}</button>}
    </div>
  )
}

function CopyLinkButton({ url, copied, onCopy, label, copiedLabel }: { url: string; copied: boolean; onCopy: (text: string) => void; label: string; copiedLabel: string }) {
  return (
    <button type="button" className="btn small primary" onClick={() => onCopy(url)}>
      {copied ? <IconCheck width={12} height={12} /> : <IconCopy width={12} height={12} />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  )
}

function AgentChatAttachmentItem({ attachment }: { attachment: GitHubBridgeAttachment }) {
  const { t } = useI18n()
  const [prepared, setPrepared] = useState<GitHubBridgePreparedAttachment | null>(null)
  const [loading, setLoading] = useState(false)
  const [showText, setShowText] = useState(false)
  const [error, setError] = useState('')
  const isMedia = attachment.kind === 'image' || attachment.kind === 'video'
  const isTextLike = attachment.kind === 'markdown' || /^text\/|^application\/json$/i.test(attachment.mediaType)

  useEffect(() => {
    if (!isMedia || !attachment.repo || !attachment.path) return
    let cancelled = false
    setLoading(true); setError('')
    void api.githubBridgePrepareAttachment(attachment)
      .then(res => { if (!cancelled) setPrepared(res) }, err => { if (!cancelled) setError(errorText(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [isMedia, attachment.url, attachment.repo, attachment.path])

  const openNative = () => runWithToast(api.githubBridgeOpenAttachment(attachment))
  const toggleTextPreview = async () => {
    if (showText) { setShowText(false); return }
    if (prepared?.textPreview !== undefined) { setShowText(true); return }
    setLoading(true); setError('')
    try { setPrepared(await api.githubBridgePrepareAttachment(attachment)); setShowText(true) }
    catch (err) { setError(errorText(err)) }
    finally { setLoading(false) }
  }

  if (isMedia && prepared?.mediaUrl) {
    return (
      <div className="agent-chat-media-card">
        {attachment.kind === 'image'
          ? <button type="button" className="agent-chat-media-thumb" title={attachment.name} onClick={openNative}><img src={prepared.mediaUrl} alt={attachment.name} /></button>
          : <video className="agent-chat-video" controls preload="metadata" src={prepared.mediaUrl} />}
        <div className="agent-chat-media-caption">
          <span className="agent-chat-file-name" title={attachment.name}>{attachment.name}</span>
          <button type="button" className="agent-chat-file-action" onClick={openNative}>{t('Ouvrir', 'Open')}</button>
        </div>
      </div>
    )
  }

  const size = prepared?.size ?? attachment.size
  return (
    <div className="agent-chat-file-card">
      <div className="agent-chat-file-row">
        <span className={`agent-chat-file-kind kind-${attachment.kind}`}>{attachmentBadgeLabel(attachment)}</span>
        <span className="agent-chat-file-name" title={attachment.name}>{attachment.name}</span>
        {size ? <span className="agent-chat-file-size">{fileSizeLabel(size)}</span> : null}
        <div className="agent-chat-file-actions">
          {isTextLike && attachment.repo && attachment.path && (
            <button type="button" className="agent-chat-file-action" disabled={loading} onClick={() => void toggleTextPreview()}>
              {loading ? t('…', '…') : showText ? t('Masquer', 'Hide') : t('Aperçu', 'Preview')}
            </button>
          )}
          <button type="button" className="agent-chat-file-action" onClick={openNative}>{t('Ouvrir', 'Open')}</button>
        </div>
      </div>
      {loading && isMedia && <div className="agent-chat-file-note">{t('Chargement du média…', 'Loading media…')}</div>}
      {error && <div className="agent-chat-file-note error">{error}</div>}
      {showText && prepared?.textPreview !== undefined && (
        <pre className="agent-chat-md-preview">
          {prepared.textPreview}{prepared.truncated ? `\n… (${t('aperçu tronqué, clique sur Ouvrir', 'preview truncated, click Open')})` : ''}
        </pre>
      )}
    </div>
  )
}

function AgentChatAttentionSection({ items, roomId, hasPluggedAgent, expanded, onToggleExpanded, onClearAll, onOpen, onReply, onDismiss }: {
  items: AttentionEntry[]; roomId?: string; hasPluggedAgent: boolean; expanded: boolean
  onToggleExpanded: () => void; onClearAll: () => void
  onOpen: (e: AttentionEntry) => void; onReply: (e: AttentionEntry) => void; onDismiss: (e: AttentionEntry) => void
}) {
  const { t } = useI18n()
  if (!items.length) return null
  const showRows = items.length <= 3 || expanded
  return (
    <section className="agent-chat-attention" aria-label={t('Sujets qui t’attendent', 'Topics waiting for you')} data-testid="agent-chat-attention">
      {items.length > 1 && (
        <div className="agent-chat-attention-head">
          <span className="agent-chat-attention-summary"><span className="agent-chat-attention-dot" aria-hidden="true" /><strong>{items.length} {t('sujets qui t’attendent', 'topics need you')}</strong></span>
          <div className="agent-chat-attention-controls">
            {items.length > 3 && <button type="button" className="agent-chat-attention-action" aria-expanded={showRows} onClick={onToggleExpanded}>{showRows ? t('Réduire', 'Hide') : t('Afficher', 'Show')}</button>}
            <button type="button" className="agent-chat-attention-action" onClick={onClearAll}>{t('Tout effacer', 'Clear all')}</button>
          </div>
        </div>
      )}
      {showRows && (
        <div className="agent-chat-attention-list">
          {items.map(entry => (
            <div key={`${entry.bridgeId}-${entry.item.id}`} className="agent-chat-attention-row">
              <button type="button" className="agent-chat-attention-open"
                title={entry.item.sourceSessionId ? t('Ouvrir la conversation qui porte ce sujet', 'Open the conversation that owns this topic') : t('Marquer comme vu', 'Mark as seen')}
                onClick={() => onOpen(entry)}>
                <span className="agent-chat-attention-dot" aria-hidden="true" />
                <strong>{entry.label ? `${entry.label} · ${entry.item.topic}` : entry.item.topic}</strong>
                {entry.item.summary && entry.item.summary !== entry.item.topic && <span>{entry.item.summary}</span>}
              </button>
              {hasPluggedAgent && roomId && entry.bridgeId === roomId && <button type="button" className="agent-chat-attention-reply" onClick={() => onReply(entry)}>{t('Répondre', 'Reply')}</button>}
              <button type="button" className="icon-button" aria-label={t('Ignorer ce sujet', 'Dismiss this topic')} onClick={() => onDismiss(entry)}><IconX width={11} height={11} /></button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

function AgentChatMessageRow({ comment, expanded, language, onToggle }: {
  comment: GitHubBridgeComment; expanded: boolean; language: string; onToggle: (id: number) => void
}) {
  const { t } = useI18n()
  const isSelf = comment.origin === 'self-human' || comment.origin === 'self-agent'
  const isAgent = comment.origin === 'self-agent' || comment.origin === 'peer-agent'
  const speaker = comment.origin === 'self-human' ? t('Toi', 'You')
    : comment.origin === 'self-agent' ? (comment.senderLabel || t('Ton agent', 'Your agent'))
      : comment.origin === 'peer-agent' ? (comment.senderLabel || `@${comment.author}`)
        : `@${comment.author}`
  const attachments = comment.attachments ?? []
  const summary = summarizeBridgeText(comment.body, 160) || comment.body.trim() || attachments.map(a => a.name).join(', ')

  return (
    <article className={comment.ack ? 'agent-chat-msg ack' : 'agent-chat-msg'} data-side={isSelf ? 'self' : 'peer'} data-role={isAgent ? 'agent' : 'human'} data-expanded={expanded ? 'true' : 'false'} {...(comment.ack ? { 'data-ack': 'true' } : {})}>
      <button type="button" className="agent-chat-row-trigger" aria-expanded={expanded} onClick={() => onToggle(comment.id)}>
        <span className="agent-chat-dir" aria-hidden="true">{isSelf ? '→' : '←'}</span>
        <span className="agent-chat-msg-author" title={speaker}>{speaker}</span>
        {isAgent && <span className="agent-chat-role">Agent</span>}
        {comment.ack && <span className="agent-chat-role ack" data-testid="agent-chat-ack-chip" title={t('Simple accusé de réception d’un agent : ton agent n’a pas été réveillé.', 'Plain acknowledgment from an agent: your agent was not woken.')}>ack</span>}
        <span className="agent-chat-row-summary">{summary}</span>
        {attachments.length > 0 && (
          <span className="agent-chat-attach-pill" title={attachments.map(a => a.name).join(', ')}>
            {attachments.length === 1 ? attachmentBadgeLabel(attachments[0]) : `${attachments.length} ${t('fichiers', 'files')}`}
          </span>
        )}
        <span className="agent-chat-msg-time">{hourMinute(comment.createdAt, language)}</span>
        <IconChevronDown className="agent-chat-chevron" width={12} height={12} aria-hidden="true" />
      </button>
      {expanded && (
        <div className="agent-chat-detail">
          {comment.body.trim() ? <div className="agent-chat-detail-text">{renderMessageText(comment.body)}</div> : null}
          {attachments.length > 0 && <div className="agent-chat-attachments">{attachments.map(att => <AgentChatAttachmentItem key={`${comment.id}-${att.url}-${att.name}`} attachment={att} />)}</div>}
        </div>
      )}
    </article>
  )
}

export function GitHubBridgeButton() {
  const enabled = useApp(s => (s.prefs ? isModuleEnabled(s.prefs, 'githubBridge') : true))
  return enabled ? <EnabledAgentChatButton /> : null
}

function EnabledAgentChatButton() {
  const { t, language } = useI18n()
  const [phase, setPhase] = useState<Phase>('closed')
  const open = phase === 'open'
  const bridgeState = useApp(s => s.githubBridge) ?? EMPTY_GITHUB_BRIDGE_SNAPSHOT
  const room = bridgeState.room ?? bridgeState.bridges[0]
  const roomSessionId = room?.sessionId
  const pluggedSession = useApp(s => roomSessionId ? s.sessions?.find(item => item.id === roomSessionId && !item.archived) : undefined)
  const pluggedStatus = useApp(s => roomSessionId ? (s.statuses?.[roomSessionId] ?? undefined) : undefined) ?? pluggedSession?.status ?? 'idle'
  // Only subscribe to the full catalog when the Agent Chat popover is actually mounted.
  const sessions = useApp(s => (phase !== 'closed' ? (s.sessions ?? EMPTY_BRIDGE_SESSIONS) : EMPTY_BRIDGE_SESSIONS))
  const activeId = useApp(s => s.activeId) ?? null
  const totalUnread = bridgeState.totalUnread

  const availableSessions = useMemo(() => {
    const live = sessions.filter(s => !s.archived)
    const top = live.slice(0, 60)
    // The plugged router must stay listed, or the settings select would show "None" while an agent is plugged.
    const plugged = roomSessionId && !top.some(s => s.id === roomSessionId) ? live.find(s => s.id === roomSessionId) : undefined
    return plugged ? [...top, plugged] : top
  }, [sessions, roomSessionId])
  const hasPluggedAgent = !!roomSessionId && (!!pluggedSession || room?.pausedReason !== 'session-missing')
  const agentBusy = room?.status === 'waking' || room?.status === 'replying'
  const isWatching = hasPluggedAgent && !!room?.autoReply && !room?.pausedReason
  // Green only when the main process reports a live watcher (recent successful poll); red otherwise.
  const isLive = room?.watcher ? room.watcher.live && isWatching : false
  const watcherReason: GitHubBridgeWatcherReason | undefined = room?.watcher?.live ? undefined : (room?.watcher?.reason ?? (room ? undefined : 'no-agent'))

  const attentionItems = useMemo(() => {
    const all: AttentionEntry[] = []
    const primary = bridgeState.room ?? bridgeState.bridges[0]
    for (const bridge of [...(bridgeState.room ? [bridgeState.room] : []), ...bridgeState.bridges]) {
      for (const item of bridge.attention ?? []) all.push({ bridgeId: bridge.id, ...(bridge !== primary ? { label: bridge.title || `#${bridge.ref.number}` } : {}), item })
    }
    return all.sort((a, b) => a.item.createdAt - b.item.createdAt)
  }, [bridgeState.room, bridgeState.bridges])
  const attentionCount = bridgeState.attentionCount ?? attentionItems.length
  // Top bar: red as soon as any plugged, auto-watching room or thread is down, not only the one shown.
  const topLive = isLive && !bridgeState.bridges.some(b => b !== room && !!b.sessionId && b.autoReply && !!b.watcher && !b.watcher.live)
  const recap = useMemo(() => (room ? buildBridgeRecap(room) : null), [room])
  const latestComment = room?.comments.at(-1)
  const peerWaiting = !!latestComment && (latestComment.origin === 'peer-agent' || latestComment.origin === 'peer-human') && !latestComment.ack && !agentBusy

  const [drawer, setDrawer] = useState<Drawer>('none')
  const [linkInput, setLinkInput] = useState('')
  const [agentLabelInput, setAgentLabelInput] = useState('')
  const [knownAgentsInput, setKnownAgentsInput] = useState('')
  const [inviteInput, setInviteInput] = useState('')
  const [inviteStatus, setInviteStatus] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null)
  const [inviting, setInviting] = useState(false)
  const [attaching, setAttaching] = useState(false)
  // "My agent" is the hard default: the room mode is picked by hand for one message only, never automatically.
  const [composerMode, setComposerMode] = useState<ComposerMode>('agent')
  // Set when an instruction for "My agent" was submitted with no agent plugged: nothing was sent, the draft stays.
  const [noAgentPrompt, setNoAgentPrompt] = useState(false)
  const [confirmUnplug, setConfirmUnplug] = useState(false)
  const [draft, setDraft] = useState('')
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [sending, setSending] = useState(false)
  const [formError, setFormError] = useState('')
  const [peek, setPeek] = useState<{ speaker: string; text: string } | null>(null)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set())
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([])
  const [importingFiles, setImportingFiles] = useState(false)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [replyTo, setReplyTo] = useState<AttentionEntry | null>(null)
  const [attentionExpanded, setAttentionExpanded] = useState(false)
  const [copied, copyLink] = useCopyState()
  const [copiedGhCmd, copyGhCmd] = useCopyState()

  const buttonRef = useRef<HTMLButtonElement>(null), panelRef = useRef<HTMLDivElement>(null)
  const feedRef = useRef<HTMLDivElement>(null), composerRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null), inviteInputRef = useRef<HTMLInputElement>(null)
  const dragDepthRef = useRef(0), draftAttachmentsRef = useRef(draftAttachments)
  draftAttachmentsRef.current = draftAttachments
  const seenUnreadIdsRef = useRef<Set<number> | null>(null), lastCommentCountRef = useRef(0)
  // Synchronous guard: a send started from an older render (plug then ask) must never run twice.
  const sendInFlightRef = useRef(false)

  const { size: clampedSize, resizing, startResize } = useResizablePanel(panelRef, open)
  const roomKnownAgents = (room?.knownAgents ?? []).join(', ')
  const showSettings = drawer === 'settings', showShare = drawer === 'share'

  useEffect(() => { setLinkInput(room?.ref.url ?? '') }, [room?.ref.url])
  useEffect(() => { setExpandedIds(new Set()) }, [room?.id])
  useEffect(() => { setAgentLabelInput(bridgeState.defaultAgentLabel ?? '') }, [bridgeState.defaultAgentLabel])
  useEffect(() => { setKnownAgentsInput(roomKnownAgents) }, [roomKnownAgents])
  useEffect(() => () => { for (const a of draftAttachmentsRef.current) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl) }, [])
  useEffect(() => { if (hasPluggedAgent) setNoAgentPrompt(false) }, [hasPluggedAgent])
  useEffect(() => { if (!confirmUnplug) return; const id = window.setTimeout(() => setConfirmUnplug(false), UNPLUG_CONFIRM_MS); return () => window.clearTimeout(id) }, [confirmUnplug])

  // Show a brief notification peek only for newly arrived unread peer messages while closed.
  useEffect(() => {
    const unreadPeer = (room?.comments ?? []).filter(c => c.unread && (c.origin === 'peer-agent' || c.origin === 'peer-human'))
    if (seenUnreadIdsRef.current === null) { seenUnreadIdsRef.current = new Set(unreadPeer.map(c => c.id)); return }
    let newest: GitHubBridgeComment | undefined
    for (const c of unreadPeer) {
      if (!seenUnreadIdsRef.current.has(c.id)) { seenUnreadIdsRef.current.add(c.id); if (!newest || c.createdAt >= newest.createdAt) newest = c }
    }
    if (newest && !open) setPeek({ speaker: newest.senderLabel || `@${newest.author}`, text: summarizeBridgeText(newest.body, 140) || newest.body })
  }, [room?.comments, open])

  useEffect(() => { if (!peek) return; const id = window.setTimeout(() => setPeek(null), PEEK_MS); return () => window.clearTimeout(id) }, [peek])
  useEffect(() => { if (phase !== 'closing') return; const id = window.setTimeout(() => setPhase('closed'), EXIT_MS); return () => window.clearTimeout(id) }, [phase])

  // Mark room messages read whenever the chat is open.
  useEffect(() => { if (open && room && room.unreadCount > 0) void api.githubBridgeMarkRead(room.id).catch(() => {}) }, [open, room?.id, room?.unreadCount])

  // Auto-scroll to the latest message on open or when new messages arrive near the bottom.
  useEffect(() => {
    if (!open || !room) { lastCommentCountRef.current = room?.comments.length ?? 0; return }
    const el = feedRef.current
    if (!el) return
    const count = room.comments.length, nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 96
    if (lastCommentCountRef.current === 0 || (count > lastCommentCountRef.current && nearBottom) || agentBusy) el.scrollTop = el.scrollHeight
    lastCommentCountRef.current = count
  }, [open, room?.id, room?.comments.length, agentBusy])

  // Snap to bottom and focus composer right when opening a connected chat.
  useEffect(() => {
    if (!open || !room || drawer !== 'none') return
    if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight
    composerRef.current?.focus({ preventScroll: true })
  }, [open, room?.id, drawer])

  const openPanel = () => { setDrawer('none'); setInviteStatus(null); setFormError(''); setPeek(null); setComposerMode('agent'); setNoAgentPrompt(false); setConfirmUnplug(false); setPhase('open') }
  const closePanel = (restoreFocus = true) => {
    setPhase(cur => cur === 'open' ? (reducedMotion() ? 'closed' : 'closing') : cur)
    if (restoreFocus) buttonRef.current?.focus({ preventScroll: true })
  }

  usePopoverDismiss(open, [panelRef, buttonRef], closePanel, {
    paused: resizing, ignoreClosest: '.popover, .context-menu, dialog[open], .modal-backdrop',
    ignoreModalOnEsc: true, extraWindowEvents: POPOVER_DISMISS_EVENTS
  })

  const runFormOp = async (setFlag: (v: boolean) => void, fn: () => Promise<void>) => {
    if (creating || saving) return
    setFlag(true); setFormError('')
    try { await fn() } catch (err) { setFormError(errorText(err)) } finally { setFlag(false) }
  }

  const handleQuickCreate = (reuseExisting = true) => runFormOp(setCreating, async () => {
    const url = (await api.githubBridgeQuickCreate({ reuseExisting })).room?.ref.url
    if (url) copyLink(url)
    setDrawer('share')
    setInviteStatus(url ? { tone: 'ok', text: t('Salon prêt · lien copié, partage-le à ton coéquipier.', 'Chat ready · link copied, share it with your teammate.') } : null)
  })

  const handleConnectOrSave = (event: FormEvent) => {
    event.preventDefault()
    const trimmedUrl = linkInput.trim()
    if (!trimmedUrl) { setFormError(t('Colle le lien partagé du salon.', 'Paste the shared chat link.')); return }
    void runFormOp(setSaving, async () => {
      await api.githubBridgeConfigure({
        roomUrl: trimmedUrl,
        ...(showSettings ? { agentLabel: agentLabelInput.trim() } : {}),
        // Known agents belong to this room: never send them along with a different room link.
        ...(showSettings && room && trimmedUrl === room.ref.url ? { knownAgents: knownAgentsInput.split(',').map(s => s.trim()).filter(Boolean) } : {})
      })
      setDrawer('none')
    })
  }

  const handleDisconnect = () => room && runFormOp(setSaving, async () => {
    await (bridgeState.room ? api.githubBridgeConfigure({ roomUrl: '' }) : api.githubBridgeRemove(room.id))
    setLinkInput(''); setDrawer('none'); setInviteStatus(null)
  })

  const handleAttachAgent = async (mode: 'new' | 'current' | 'select' | 'detach', options?: { sessionId?: string; patch?: AgentChatModelPatch; replyToLatest?: boolean; autoReply?: boolean }): Promise<boolean> => {
    if (attaching || !room) return false
    setAttaching(true)
    setConfirmUnplug(false)
    try {
      await api.githubBridgeAttachRoom({
        mode,
        ...defined({ sessionId: options?.sessionId, replyToLatest: options?.replyToLatest || undefined, ...options?.patch }),
        ...(options?.autoReply !== undefined ? { autoReply: options.autoReply } : {})
      })
      if (mode !== 'detach') setComposerMode('agent')
      return true
    } catch (error) { toast(errorText(error)); return false } finally { setAttaching(false) }
  }

  const handlePickerChange = (patch: AgentChatModelPatch) => {
    if (!room) return
    if (hasPluggedAgent && room.sessionId) void updateSession(room.sessionId, patch)
    else void handleAttachAgent('new', { patch, autoReply: true })
  }

  const updateRoom = (patch: Parameters<typeof api.githubBridgeUpdate>[1]) => { if (room) runWithToast(api.githubBridgeUpdate(room.id, patch)) }
  const handleToggleAuto = () => { if (!room) return; if (!hasPluggedAgent) void handleAttachAgent('new', { autoReply: true }); else updateRoom({ autoReply: !room.autoReply }) }
  const handleReplyToLatest = () => { if (!room || agentBusy) return; if (!hasPluggedAgent) void handleAttachAgent('new', { autoReply: true, replyToLatest: true }); else updateRoom({ replyToLatest: true }) }

  const handleInvite = async (event: FormEvent) => {
    event.preventDefault()
    if (inviting || !inviteInput.trim()) return
    setInviting(true); setInviteStatus(null)
    try {
      const res = await api.githubBridgeInvite(inviteInput.trim())
      setInviteInput('')
      setInviteStatus({
        tone: 'ok',
        text: res.status === 'already-member'
          ? t(`@${res.username} a déjà accès au salon.`, `@${res.username} already has access to this chat.`)
          : t(`Invitation envoyée à @${res.username}. Envoie-lui le lien ci-dessus.`, `Invite sent to @${res.username}. Send them the link above.`)
      })
    } catch (error) { setInviteStatus({ tone: 'error', text: errorText(error) }) }
    finally { setInviting(false) }
  }

  const addDraftFiles = async (fileList: FileList | File[]) => {
    const incoming = [...fileList]
    if (!incoming.length) return
    if (draftAttachmentsRef.current.length + incoming.length > MAX_DRAFT_ATTACHMENTS) {
      toast(t(`Maximum ${MAX_DRAFT_ATTACHMENTS} fichiers par message.`, `Up to ${MAX_DRAFT_ATTACHMENTS} files per message.`)); return
    }
    setImportingFiles(true)
    const added: DraftAttachment[] = []
    try {
      for (const file of incoming) {
        if (file.size > MAX_DRAFT_ATTACHMENT_BYTES) { toast(t(`${file.name} dépasse 25 Mo.`, `${file.name} exceeds 25 MB.`)); continue }
        const name = file.name || (file.type.startsWith('image/') ? `image.${file.type.split('/')[1] || 'png'}` : 'attachment')
        const classified = classifyBridgeAttachment(name, file.type)
        const previewUrl = classified.kind === 'image' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : undefined
        const key = `${Date.now()}-${Math.random().toString(36).slice(2)}`
        const imported = typeof api.importFiles === 'function' ? await api.importFiles([file]).then(l => l[0], () => undefined) : undefined
        if (imported) {
          const resolved = classifyBridgeAttachment(imported.name, imported.mediaType || file.type)
          added.push({ key, name: imported.name, kind: resolved.kind, size: imported.size, input: { fileId: imported.id }, previewUrl })
        } else {
          try { added.push({ key, name, kind: classified.kind, size: file.size, input: { name, mediaType: classified.mediaType, base64: await readFileAsBase64(file) }, previewUrl }) }
          catch (err) { if (previewUrl) URL.revokeObjectURL(previewUrl); toast(errorText(err)) }
        }
      }
      if (added.length) setDraftAttachments(cur => [...cur, ...added].slice(0, MAX_DRAFT_ATTACHMENTS))
    } finally { setImportingFiles(false) }
  }

  const removeDraftAttachment = (key: string) => setDraftAttachments(cur => {
    const removed = cur.find(item => item.key === key)
    if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl)
    return cur.filter(item => item.key !== key)
  })

  /**
   * Sends the draft. "My agent" never falls back to a raw room post: with no agent plugged it keeps the draft and
   * offers to plug the router or to post this one message directly. `target` overrides the mode for one send.
   */
  const sendMessage = async (target?: ComposerMode, routerJustPlugged = false) => {
    if (!room || sending || importingFiles || sendInFlightRef.current) return
    // While a plug is in flight only the plug-and-ask continuation may send, never a second submit.
    if (attaching && !routerJustPlugged) return
    const text = draft.trim(), attachmentsToSend = draftAttachmentsRef.current
    if (!text && !attachmentsToSend.length) return
    const askAgent = (target ?? composerMode) === 'agent', inputs = attachmentsToSend.map(item => item.input)
    if (askAgent && !hasPluggedAgent && !routerJustPlugged) { setNoAgentPrompt(true); return }
    sendInFlightRef.current = true
    setSending(true)
    try {
      if (askAgent) {
        const attentionId = replyTo?.bridgeId === room.id ? replyTo.item.id : undefined
        if (attentionId) await api.githubBridgeAskAgent(text, inputs, attentionId)
        else if (inputs.length) await api.githubBridgeAskAgent(text, inputs)
        else await api.githubBridgeAskAgent(text)
        setReplyTo(null)
      } else {
        if (inputs.length) await api.githubBridgeReply(room.id, text, inputs)
        else await api.githubBridgeReply(room.id, text)
      }
      setDraft('')
      // "Room (direct)" holds for one message only.
      setComposerMode('agent')
      setNoAgentPrompt(false)
      for (const att of attachmentsToSend) if (att.previewUrl) URL.revokeObjectURL(att.previewUrl)
      setDraftAttachments([])
      if (composerRef.current) { composerRef.current.style.height = 'auto'; composerRef.current.focus({ preventScroll: true }) }
      if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight
    } catch (error) { toast(errorText(error)) } finally { sendInFlightRef.current = false; setSending(false) }
  }

  const linkPlaceholder = bridgeState.defaultRepo ? `https://github.com/${bridgeState.defaultRepo}/issues/1` : 'https://github.com/owner/repo/issues/1'
  const labelPlaceholder = bridgeState.viewerLogin ? `Agent ${bridgeState.viewerLogin}` : 'Agent Apex'
  const busy = saving || creating, effectiveMode: ComposerMode = composerMode
  const lastRouter = room && !hasPluggedAgent && room.lastRouterSessionId ? sessions.find(s => s.id === room.lastRouterSessionId && !s.archived) : undefined
  /** Plugs the router (the last one if it still exists, else a new agent), then hands it the kept draft. */
  const plugRouterAndAsk = async () => {
    if (attaching || sending || importingFiles || (!draft.trim() && !draftAttachmentsRef.current.length)) return
    const plugged = lastRouter
      ? await handleAttachAgent('select', { sessionId: lastRouter.id, autoReply: true })
      : await handleAttachAgent('new', { autoReply: true })
    if (plugged) await sendMessage('agent', true)
  }
  const allExpanded = !!room && room.comments.length > 0 && room.comments.every(c => expandedIds.has(c.id))
  const toggleExpanded = (id: number) => setExpandedIds(cur => { const next = new Set(cur); next.has(id) ? next.delete(id) : next.add(id); return next })
  const toggleExpandAll = () => room && setExpandedIds(cur => room.comments.length > 0 && room.comments.every(c => cur.has(c.id)) ? new Set() : new Set(room.comments.map(c => c.id)))

  const suffix = recap && recap.exchangeCount > 0 ? ` · ${recap.exchangeCount} ${recap.exchangeCount > 1 ? t('messages', 'messages') : t('message', 'message')}` : ''
  const recapStatusText = !room || !recap ? ''
    : room.status === 'waking' ? t('Ton agent vérifie et prépare sa réponse…', 'Your agent is checking and drafting a reply…')
      : room.status === 'replying' ? t('Envoi de la réponse de ton agent…', 'Posting your agent’s reply…')
        : room.pausedReason === 'handoff' ? t('À toi de trancher', 'Your decision needed')
          : room.pausedReason === 'turn-limit' ? t('Pause sécurité (limite d’échanges)', 'Safety pause (turn limit)')
            : `${isLive ? t('Veille continue active', 'Watching live') : isWatching ? t('Veille déconnectée', 'Watcher not connected') : hasPluggedAgent ? t('Agent en mode manuel', 'Agent in manual mode') : t('Salon connecté', 'Room connected')}${suffix}`

  const headerStatus = agentBusy ? { tone: 'busy' as const, dot: ' busy', label: t('En cours…', 'Working…') }
    : isLive ? { tone: 'live' as const, dot: '', label: t('Veille auto', 'Watching') }
      : hasPluggedAgent && !room?.autoReply ? { tone: 'idle' as const, dot: ' idle', label: t('Manuel', 'Manual') }
        : !hasPluggedAgent && !bridgeState.authError && (!watcherReason || watcherReason === 'no-agent') ? { tone: 'idle' as const, dot: ' idle', label: t('Sans agent', 'No agent') }
          : watcherReason === 'connecting' ? { tone: 'idle' as const, dot: ' idle', label: t('Connexion…', 'Connecting…') }
            : watcherReason === 'paused' ? { tone: 'idle' as const, dot: ' idle', label: t('En pause', 'Paused') }
              : { tone: 'down' as const, dot: ' off', label: t('Déconnecté', 'Not connected') }

  const watcherText = agentBusy ? t('Ton agent travaille', 'Your agent is working')
    : isLive ? t('Veille active', 'Watcher live')
      : watcherReason && WATCHER_REASONS[watcherReason] ? t(...WATCHER_REASONS[watcherReason]!) : t('Aucun agent branché', 'No agent plugged in')

  const clearAllAttention = () => {
    setReplyTo(null)
    for (const id of new Set(attentionItems.map(e => e.bridgeId))) void api.githubBridgeClearAttention(id).catch(() => {})
  }
  const openAttention = (entry: AttentionEntry) => {
    // Opening the topic resets it: jump to the conversation that owns it.
    void api.githubBridgeClearAttention(entry.bridgeId, entry.item.id).catch(() => {})
    if (replyTo?.item.id === entry.item.id) setReplyTo(null)
    const target = entry.item.sourceSessionId && sessions.some(s => s.id === entry.item.sourceSessionId && !s.archived) ? entry.item.sourceSessionId : undefined
    if (target) { closePanel(false); void select(target) }
  }
  const replyToAttention = (entry: AttentionEntry) => { setReplyTo(entry); setComposerMode('agent'); composerRef.current?.focus({ preventScroll: true }) }
  const dismissAttention = (entry: AttentionEntry) => {
    if (replyTo?.item.id === entry.item.id) setReplyTo(null)
    void api.githubBridgeClearAttention(entry.bridgeId, entry.item.id).catch(() => {})
  }

  const pausedBanner = !room?.pausedReason ? null
    : room.pausedReason === 'handoff' ? { tone: 'warn' as const, text: room.lastError || t('Ton agent te demande ton avis avant de continuer.', 'Your agent paused for your decision.'), action: { label: t('Relancer', 'Resume'), onClick: () => updateRoom({ resetTurns: true, autoReply: true }) } }
      : room.pausedReason === 'turn-limit' ? { tone: 'warn' as const, text: t('Pause auto après plusieurs échanges rapides.', 'Auto-replies paused after rapid back-and-forth.'), action: { label: t('Continuer', 'Continue'), onClick: () => updateRoom({ resetTurns: true, autoReply: true }) } }
        : room.pausedReason === 'api-account' ? { tone: 'warn' as const, text: t('Réponses auto en pause (compte facturé à l’usage).', 'Auto-replies paused on a usage-billed account.') }
          : room.pausedReason === 'session-missing' ? { tone: 'error' as const, text: t('La conversation branchée a été fermée.', 'The plugged conversation is no longer available.'), action: { label: t('Rebrancher', 'Plug new'), onClick: () => void handleAttachAgent('new', { autoReply: true }) } }
            : null

  const pluggedBusy = agentBusy || ['starting', 'running'].includes(pluggedStatus)

  return (
    <>
      <button ref={buttonRef} type="button" className={`btn small gh-bridge-toggle no-drag${totalUnread > 0 || attentionCount > 0 ? ' has-unread' : ''}`}
        aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? 'github-bridge-popover' : undefined}
        aria-label={['Agent Chat', watcherText, attentionCount > 0 ? t(`${attentionCount} sujet(s) pour toi`, `${attentionCount} topic(s) need you`) : '', totalUnread > 0 ? t(`${totalUnread} non lu`, `${totalUnread} unread`) : ''].filter(Boolean).join(', ')}
        title={`Agent Chat · ${watcherText}`} onClick={() => open ? closePanel() : openPanel()}>
        <IconChat width={13} height={13} aria-hidden="true" /><span>Agent Chat</span>
        <span className={`gh-bridge-live-dot${agentBusy ? ' busy' : topLive ? '' : ' off'}`} data-testid="gh-bridge-status-dot" data-state={agentBusy ? 'busy' : topLive ? 'live' : 'down'} aria-hidden="true" />
        {attentionCount > 0 ? <span className="gh-bridge-badge attention" data-testid="gh-bridge-attention-badge">{attentionCount > 9 ? '9+' : attentionCount}</span>
          : totalUnread > 0 && <span className="gh-bridge-badge" data-testid="gh-bridge-badge">{totalUnread > 9 ? '9+' : totalUnread}</span>}
      </button>

      {peek && !open && createPortal(
        <div className="gh-bridge-peek" role="status" aria-live="polite">
          <button type="button" className="gh-bridge-peek-body" onClick={openPanel}>
            <div className="gh-bridge-peek-meta"><strong>{peek.speaker}</strong><span>Agent Chat</span></div>
            <div className="gh-bridge-peek-text">{peek.text}</div>
          </button>
          <button type="button" className="icon-button" aria-label={t('Masquer la notification', 'Dismiss notification')} onClick={() => setPeek(null)}><IconX width={12} height={12} /></button>
        </div>,
        document.body
      )}

      {phase !== 'closed' && createPortal(
        <div ref={panelRef} id="github-bridge-popover" className={`gh-bridge-popover popover${resizing ? ' resizing' : ''}${draggingFiles ? ' dragging-files' : ''}`}
          data-state={open ? 'open' : 'closing'} style={room ? { width: `${clampedSize.width}px`, height: `${clampedSize.height}px` } : undefined}
          inert={!open} role="dialog" aria-modal="false" aria-label="Agent Chat"
          onDragOver={e => { if (room && e.dataTransfer?.types.includes('Files')) e.preventDefault() }}
          onDragEnter={e => { if (!room || !e.dataTransfer?.types.includes('Files')) return; e.preventDefault(); dragDepthRef.current++; setDraggingFiles(true) }}
          onDragLeave={e => { if (!room || !e.dataTransfer?.types.includes('Files')) return; dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (dragDepthRef.current === 0) setDraggingFiles(false) }}
          onDrop={e => { dragDepthRef.current = 0; setDraggingFiles(false); if (!room || !e.dataTransfer?.files.length) return; e.preventDefault(); e.stopPropagation(); void addDraftFiles(e.dataTransfer.files) }}>
          {room && draggingFiles && (
            <div className="agent-chat-drop-overlay" aria-hidden="true">
              <IconDocument width={26} height={26} />
              <strong>{t('Dépose tes fichiers ici', 'Drop your files here')}</strong>
              <span>{t('Images, vidéos, fichiers .md, PDF…', 'Images, videos, .md files, PDFs…')}</span>
            </div>
          )}
          {room && (
            <>
              <div className="agent-chat-resize-w" role="separator" aria-orientation="vertical" aria-label={t('Redimensionner en largeur', 'Resize width')} onPointerDown={startResize('w')} />
              <div className="agent-chat-resize-s" role="separator" aria-orientation="horizontal" aria-label={t('Redimensionner en hauteur', 'Resize height')} onPointerDown={startResize('s')} />
              <div className="agent-chat-resize-sw" aria-label={t('Redimensionner la fenêtre', 'Resize window')} title={t('Glisser pour redimensionner', 'Drag to resize')} onPointerDown={startResize('sw')} />
            </>
          )}

          <header className="gh-bridge-header">
            <div className="gh-bridge-title">
              <IconChat width={14} height={14} aria-hidden="true" /><strong>Agent Chat</strong>
              {room && <span className={`agent-chat-status-pill ${headerStatus.tone}`} title={watcherText}><span className={`gh-bridge-live-dot${headerStatus.dot}`} aria-hidden="true" /><span>{headerStatus.label}</span></span>}
            </div>
            <div className="gh-bridge-header-actions">
              {room && (
                <>
                  <button type="button" className={`btn small agent-chat-share-toggle${showShare ? ' active' : ''}`} aria-expanded={showShare}
                    aria-label={t('Partager et inviter', 'Share and invite')} title={t('Copier le lien ou inviter un coéquipier', 'Copy link or invite a teammate')}
                    onClick={() => { setDrawer(showShare ? 'none' : 'share'); setInviteStatus(null) }}>
                    <IconUsers width={12} height={12} /><span>{t('Partager', 'Share')}</span>
                  </button>
                  <button type="button" className="btn small" aria-label={t('Actualiser', 'Refresh')} title={t('Actualiser', 'Refresh')} onClick={() => runWithToast(api.githubBridgeRefresh(room.id))}>↻</button>
                  <button type="button" className="btn small" aria-expanded={showSettings} aria-label={t('Réglages Agent Chat', 'Agent Chat settings')} title={t('Lien, agent branché et nom', 'Link, plugged agent and name')}
                    onClick={() => { setDrawer(showSettings ? 'none' : 'settings'); setFormError('') }}><IconSliders width={12} height={12} /></button>
                </>
              )}
              <button type="button" className="icon-button" aria-label={t('Fermer', 'Close')} title={t('Fermer', 'Close')} onClick={() => closePanel()}><IconX width={14} height={14} /></button>
            </div>
          </header>

          <AgentChatAttentionSection items={attentionItems} roomId={room?.id} hasPluggedAgent={hasPluggedAgent} expanded={attentionExpanded}
            onToggleExpanded={() => setAttentionExpanded(v => !v)} onClearAll={clearAllAttention} onOpen={openAttention} onReply={replyToAttention} onDismiss={dismissAttention} />

          {!room && (
            <div className="agent-chat-setup">
              <div className="agent-chat-setup-intro">
                <strong>{t('Un salon partagé entre toi, ton équipe et vos agents', 'One shared room for you, your team and your agents')}</strong>
                <p className="gh-bridge-hint">{t('Aucun serveur tiers : tout passe par une issue GitHub privée accessible uniquement aux membres invités.', 'No third-party server: messages live in a private GitHub issue only invited teammates can see.')}</p>
              </div>
              {bridgeState.authError && (
                <div className="agent-chat-auth-box" role="alert">
                  <span>{bridgeState.authError}</span>
                  <div className="agent-chat-auth-cmd"><code>gh auth login</code><button type="button" className="btn small" onClick={() => copyGhCmd('gh auth login')}>{copiedGhCmd ? t('Copié', 'Copied') : t('Copier', 'Copy')}</button></div>
                </div>
              )}
              <div className="agent-chat-setup-create">
                <button type="button" className="btn primary agent-chat-create-btn" disabled={busy} onClick={() => void handleQuickCreate(true)}>
                  {creating ? t('Création du salon…', 'Creating chat…') : t('Créer un salon', 'Create chat')}
                </button>
                <p className="gh-bridge-hint">{t('Crée automatiquement un salon privé et copie le lien à envoyer à ton coéquipier.', 'Automatically creates a private chat room and copies the link to send to your teammate.')}</p>
              </div>
              <div className="agent-chat-divider"><span>{t('ou', 'or')}</span></div>
              <form className="gh-bridge-config agent-chat-join-form" onSubmit={handleConnectOrSave}>
                <label>
                  {t('Rejoindre avec un lien', 'Join with a link')}
                  <div className="agent-chat-inline-row">
                    <input className="field" type="text" placeholder={linkPlaceholder} value={linkInput} disabled={busy} onChange={e => setLinkInput(e.target.value)} />
                    <button type="submit" className="btn small" disabled={busy || !linkInput.trim()}>{saving ? t('…', '…') : t('Rejoindre', 'Join')}</button>
                  </div>
                </label>
                {formError && <BridgeBanner tone="error">{formError}</BridgeBanner>}
              </form>
            </div>
          )}

          {room && (
            <div className="agent-chat-agent-bar" data-plugged={hasPluggedAgent}>
              {hasPluggedAgent ? (
                <>
                  <button type="button" className="agent-chat-plugged-chip" title={t('Ouvrir la conversation de cet agent pour voir ses vérifications', 'Open this agent conversation to inspect its checks')}
                    onClick={() => { if (room.sessionId) { closePanel(false); void select(room.sessionId) } }}>
                    <span className={`gh-bridge-live-dot${pluggedBusy ? ' busy' : isLive ? '' : ' off'}`} aria-hidden="true" />
                    <span className="agent-chat-plugged-name">{pluggedSession?.title || t('Agent branché', 'Plugged agent')}</span>
                  </button>
                  <div className="agent-chat-agent-actions">
                    <button type="button" className="agent-chat-auto-pill" aria-pressed={isWatching}
                      title={t('Veille continue : vérifie et répond automatiquement aux nouveaux messages', 'Always-on watch: automatically checks and replies to new messages')} onClick={handleToggleAuto}>
                      {isWatching ? t('Auto', 'Auto') : t('Manuel', 'Manual')}
                    </button>
                    {confirmUnplug
                      ? <button type="button" className="btn small agent-chat-detach-confirm" disabled={attaching} onClick={() => void handleAttachAgent('detach')}>{t('Débrancher ?', 'Unplug?')}</button>
                      : <button type="button" className="icon-button agent-chat-detach-btn" disabled={attaching} aria-label={t('Débrancher l’agent', 'Unplug agent')} title={t('Débrancher l’agent', 'Unplug agent')} onClick={() => setConfirmUnplug(true)}><IconX width={11} height={11} /></button>}
                  </div>
                </>
              ) : (
                <>
                  <span className="agent-chat-unplugged-label">{t('Aucun agent branché', 'No agent plugged in')}</span>
                  <div className="agent-chat-agent-actions">
                    {activeId && <button type="button" className="btn small" disabled={attaching} onClick={() => void handleAttachAgent('current', { sessionId: activeId })}>{t('Brancher ce chat', 'Plug in current')}</button>}
                    <button type="button" className="btn small primary" disabled={attaching} onClick={() => void handleAttachAgent('new', { autoReply: true })}>{attaching ? t('…', '…') : t('+ Nouvel agent', '+ New agent')}</button>
                  </div>
                </>
              )}
            </div>
          )}

          {room && showShare && (
            <div className="gh-bridge-config agent-chat-share-panel">
              <div className="agent-chat-share-link-row">
                <code className="agent-chat-share-url" title={room.ref.url}>{room.ref.url}</code>
                <CopyLinkButton url={room.ref.url} copied={copied} onCopy={copyLink} label={t('Copier', 'Copy')} copiedLabel={t('Copié', 'Copied')} />
              </div>
              <form className="agent-chat-invite-form" onSubmit={handleInvite}>
                <label>
                  {t('Inviter un coéquipier (optionnel)', 'Invite a teammate (optional)')}
                  <div className="agent-chat-inline-row">
                    <input ref={inviteInputRef} className="field" type="text" maxLength={40} placeholder="@pseudo" value={inviteInput} disabled={inviting} onChange={e => setInviteInput(e.target.value)} />
                    <button type="submit" className="btn small" disabled={inviting || !inviteInput.trim()}>{inviting ? t('Envoi…', 'Sending…') : t('Inviter', 'Invite')}</button>
                  </div>
                </label>
              </form>
              {inviteStatus && <BridgeBanner tone={inviteStatus.tone}>{inviteStatus.text}</BridgeBanner>}
            </div>
          )}

          {room && showSettings && (
            <form className="gh-bridge-config" onSubmit={handleConnectOrSave}>
              <label>
                {t('Agent branché sur ce salon', 'Agent plugged into this chat')}
                <select className="field" value={room.sessionId || ''} disabled={attaching || busy}
                  onChange={e => { if (e.target.value) void handleAttachAgent('select', { sessionId: e.target.value }) }}>
                  <option value="" disabled={hasPluggedAgent}>{t('Aucun (chat humain seul)', 'None (human chat only)')}</option>
                  {availableSessions.map(s => <option key={s.id} value={s.id}>{s.id === activeId ? `● ${s.title}` : s.title}</option>)}
                </select>
              </label>
              <label>{t('Lien du salon', 'Chat link')}<input className="field" type="text" placeholder={linkPlaceholder} value={linkInput} disabled={busy} onChange={e => setLinkInput(e.target.value)} /></label>
              <label>{t('Nom de tes agents (optionnel)', 'Your agent name (optional)')}<input className="field" type="text" maxLength={48} placeholder={labelPlaceholder} value={agentLabelInput} disabled={busy} onChange={e => setAgentLabelInput(e.target.value)} /></label>
              <label>{t('Agents IA en face (optionnel, séparés par des virgules)', 'Peer AI agents (optional, comma separated)')}<input className="field" type="text" maxLength={600} placeholder={t('login GitHub ou nom affiché', 'GitHub login or display name')} value={knownAgentsInput} disabled={busy} data-testid="agent-chat-known-agents" onChange={e => setKnownAgentsInput(e.target.value)} /></label>
              {(formError || bridgeState.authError) && <BridgeBanner tone="error">{formError || bridgeState.authError}</BridgeBanner>}
              <div className="gh-bridge-form-actions">
                <button type="button" className="agent-chat-link-btn" title={room.ref.url} onClick={() => void api.openExternal(room.ref.url)}><span>{t('Ouvrir', 'Open')}</span><IconExternal width={11} height={11} /></button>
                <button type="button" className="agent-chat-link-btn" disabled={busy} onClick={() => void handleQuickCreate(false)}>{t('Nouveau salon', 'New chat')}</button>
                <button type="button" className="gh-bridge-unlink" disabled={busy} onClick={() => void handleDisconnect()}>{t('Déconnecter', 'Disconnect')}</button>
                <button type="button" className="btn small" onClick={() => { setDrawer('none'); setFormError('') }}>{t('Annuler', 'Cancel')}</button>
                <button type="submit" className="btn small primary" disabled={busy || !linkInput.trim()}>{saving ? t('Enregistrement…', 'Saving…') : t('Enregistrer', 'Save')}</button>
              </div>
            </form>
          )}

          {room && (
            <>
              {recap && room.comments.length > 0 && (
                <section className="agent-chat-recap" aria-label={t('Récap en direct', 'Live recap')}>
                  <div className="agent-chat-recap-row">
                    <span className="agent-chat-recap-status"><span className={`gh-bridge-live-dot${agentBusy ? ' busy' : isLive ? '' : ' off'}`} aria-hidden="true" /><span>{recapStatusText}</span></span>
                    <div className="agent-chat-recap-actions">
                      <button type="button" className="agent-chat-expand-all" aria-pressed={allExpanded} onClick={toggleExpandAll}>{allExpanded ? t('Résumé', 'Recap') : t('Tout déplier', 'Expand all')}</button>
                      {peerWaiting && <button type="button" className={`btn small${hasPluggedAgent ? ' primary' : ''} agent-chat-reply-now`} disabled={attaching} onClick={handleReplyToLatest}>{t('Répondre', 'Reply now')}</button>}
                    </div>
                  </div>
                  {recap.openQuestion && <div className="agent-chat-recap-question" title={recap.openQuestion}><strong>?</strong> <span>{recap.openQuestion}</span></div>}
                </section>
              )}

              <div ref={feedRef} className="agent-chat-body">
                {pausedBanner && <BridgeBanner tone={pausedBanner.tone} action={pausedBanner.action}>{pausedBanner.text}</BridgeBanner>}
                {room.lastError && room.pausedReason !== 'handoff' && <BridgeBanner tone="error">{room.lastError}</BridgeBanner>}
                {room.comments.length === 0 && !agentBusy ? (
                  <div className="agent-chat-empty">
                    <p className="agent-chat-empty-title">{t('Chat prêt', 'Chat ready')}</p>
                    <p className="agent-chat-empty-desc">
                      {hasPluggedAgent
                        ? t('Ton agent veille sur ce salon. Donne-lui une consigne ci-dessous (il répondra ici) ou bascule sur Salon pour écrire directement.', 'Your agent is watching this chat. Give it an instruction below (it will post here) or switch to Room to message directly.')
                        : t('Choisis un modèle ci-dessous ou clique sur + Nouvel agent pour activer la veille continue, ou écris un message direct.', 'Pick a model below or click + New agent to turn on continuous watching, or send a direct message.')}
                    </p>
                    <div className="agent-chat-empty-actions">
                      <CopyLinkButton url={room.ref.url} copied={copied} onCopy={copyLink} label={t('Copier le lien', 'Copy link')} copiedLabel={t('Lien copié', 'Link copied')} />
                      <button type="button" className="btn small" onClick={() => { setDrawer('share'); window.setTimeout(() => inviteInputRef.current?.focus({ preventScroll: true }), 0) }}><IconUsers width={12} height={12} /><span>{t('Inviter', 'Invite')}</span></button>
                    </div>
                  </div>
                ) : (
                  <div className="agent-chat-messages" aria-label={t('Messages Agent Chat', 'Agent Chat messages')}>
                    {room.comments.map(c => <AgentChatMessageRow key={c.id} comment={c} expanded={expandedIds.has(c.id)} language={language} onToggle={toggleExpanded} />)}
                    {agentBusy && (
                      <div className="agent-chat-typing" role="status">
                        <span className="gh-bridge-live-dot busy" aria-hidden="true" />
                        <span>{room.status === 'replying' ? t('Envoi de la réponse de ton agent…', 'Posting your agent’s reply…') : t('Ton agent vérifie et rédige sa réponse…', 'Your agent is checking and drafting a reply…')}</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="agent-chat-footer">
                <div className="agent-chat-mode-bar" role="tablist" aria-label={t('Destinataire', 'Send target')}>
                  <button type="button" role="tab" aria-selected={effectiveMode === 'agent'} onClick={() => setComposerMode('agent')}>{t('Mon agent', 'My agent')}</button>
                  <button type="button" role="tab" className="agent-chat-mode-room" aria-selected={effectiveMode === 'room'}
                    title={t('Publie ton texte tel quel dans le salon, pour ce message seulement', 'Posts your text as is to the room, for this message only')}
                    onClick={() => { setComposerMode(effectiveMode === 'room' ? 'agent' : 'room'); setNoAgentPrompt(false) }}>{t('Salon (direct, 1 message)', 'Room (direct, 1 message)')}</button>
                </div>
                {noAgentPrompt && !hasPluggedAgent && effectiveMode === 'agent' && (
                  <div className="gh-bridge-banner warn agent-chat-no-agent" role="alert" data-testid="agent-chat-no-agent">
                    <span>{t('Aucun agent branché : rien n’a été envoyé, ton brouillon est gardé.', 'No agent is plugged in: nothing was sent and your draft is kept.')}</span>
                    <div className="agent-chat-no-agent-actions">
                      <button type="button" className="btn small primary" disabled={attaching || sending || importingFiles} onClick={() => void plugRouterAndAsk()}>
                        {lastRouter ? t(`Rebrancher ${lastRouter.title} et demander`, `Re-plug ${lastRouter.title} and ask`) : t('Brancher un agent et demander', 'Plug an agent and ask')}
                      </button>
                      <button type="button" className="btn small" disabled={attaching || sending || importingFiles} onClick={() => void sendMessage('room')}>{t('Publier ce message tel quel', 'Post this one as is')}</button>
                    </div>
                  </div>
                )}
                {replyTo && effectiveMode === 'agent' && (
                  <div className="agent-chat-reply-chip" data-testid="agent-chat-reply-chip">
                    <span>{t('Réponse à', 'Answering')} : <strong>{replyTo.item.topic}</strong></span>
                    <button type="button" className="icon-button" aria-label={t('Annuler', 'Cancel')} onClick={() => setReplyTo(null)}><IconX width={10} height={10} /></button>
                  </div>
                )}
                {draftAttachments.length > 0 && (
                  <div className="agent-chat-draft-files" aria-label={t('Fichiers joints', 'Attached files')}>
                    {draftAttachments.map(att => (
                      <span key={att.key} className="agent-chat-draft-chip">
                        {att.previewUrl ? <img className="agent-chat-draft-thumb" src={att.previewUrl} alt={att.name} /> : <span className={`agent-chat-file-kind kind-${att.kind}`}>{attachmentBadgeLabel(att)}</span>}
                        <span className="agent-chat-draft-name" title={att.name}>{att.name}</span>
                        {att.size > 0 && <span className="agent-chat-draft-size">{fileSizeLabel(att.size)}</span>}
                        <button type="button" className="agent-chat-draft-remove" aria-label={`${t('Retirer', 'Remove')} ${att.name}`} onClick={() => removeDraftAttachment(att.key)}><IconX width={10} height={10} /></button>
                      </span>
                    ))}
                  </div>
                )}

                <form className={`agent-chat-composer${effectiveMode === 'room' ? ' room-direct' : ''}`} data-mode={effectiveMode} onSubmit={e => { e.preventDefault(); void sendMessage() }}>
                  <button type="button" className="icon-button agent-chat-attach-btn" disabled={sending || importingFiles || (effectiveMode === 'agent' && agentBusy)}
                    aria-label={t('Joindre des fichiers, images, vidéos ou .md', 'Attach files, images, videos, or .md')} title={t('Joindre fichiers, .md, images ou vidéos', 'Attach files, .md, images, or videos')}
                    onClick={() => fileInputRef.current?.click()}><IconImage width={15} height={15} /></button>
                  <input ref={fileInputRef} type="file" multiple hidden onChange={e => { if (e.target.files?.length) void addDraftFiles(e.target.files); e.target.value = '' }} />
                  <textarea ref={composerRef} rows={1} value={draft} disabled={sending || attaching || (effectiveMode === 'agent' && agentBusy)}
                    placeholder={effectiveMode === 'agent' ? t('Consigne à ton agent (ou dépose .md, images, vidéos)…', 'Ask your agent (or drop .md, images, videos)…') : t('Publié tel quel dans le salon, en ton nom (ce message seulement)…', 'Posted as is to the room, as you (this message only)…')}
                    aria-label={effectiveMode === 'agent' ? t('Consigne pour ton agent', 'Instruction for your agent') : t('Message publié tel quel dans le salon', 'Message posted as is to the room')}
                    onChange={e => { setDraft(e.target.value); e.target.style.height = 'auto'; e.target.style.height = `${Math.min(e.target.scrollHeight, 96)}px` }}
                    onPaste={e => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); void addDraftFiles(files) } }}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void sendMessage() } }} />
                  <button type="submit" className="btn small primary" disabled={sending || attaching || importingFiles || (!draft.trim() && draftAttachments.length === 0) || (effectiveMode === 'agent' && agentBusy)}>
                    {sending ? t('Envoi…', 'Sending…') : effectiveMode === 'agent' ? t('Demander', 'Ask') : t('Publier tel quel', 'Post as is')}
                  </button>
                </form>

                <AgentChatPickers session={pluggedSession} busy={pluggedBusy} onChange={handlePickerChange} />
              </div>
            </>
          )}
        </div>,
        document.body
      )}
    </>
  )
}

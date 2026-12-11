import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { RECOVERY_REASON_LABELS, type InterruptedConversation, type RecoveryBatchProgress, type RecoveryStatus } from '../../../shared/recovery'
import { PROVIDER_NAMES, type SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { menuPosition, type MenuBounds } from '../menuNavigation'
import { api, select, toast, useApp } from '../store'
import { Badge } from './Badge'
import { IconX } from './icons'
import { errorText, usePopoverDismiss } from './ui'
import './recovery.css'

const STATUS_CHIP: Partial<Record<RecoveryStatus, { label: [string, string]; role?: 'status' }>> = {
  resuming: { label: ['Reprise…', 'Resuming…'] },
  confirming: { label: ['En attente de Google…', 'Awaiting Google…'], role: 'status' },
  uncertain: { label: ['À vérifier', 'Needs review'] },
  blocked: { label: ['Bloqué', 'Blocked'] }
}

function formatRelative(ms: number, language: string): string {
  const min = Math.max(0, Math.round((Date.now() - ms) / 60_000))
  const en = language === 'en'
  if (min < 1) return en ? 'just now' : 'à l’instant'
  if (min < 60) return en ? `${min} min ago` : `il y a ${min} min`
  const hr = Math.round(min / 60)
  if (hr < 24) return en ? `${hr} h ago` : `il y a ${hr} h`
  const d = Math.round(hr / 24)
  return en ? `${d} d ago` : `il y a ${d} j`
}

export function normalizeInterruptedStatus(c: InterruptedConversation): RecoveryStatus {
  return c.status ?? (c.confirming ? 'confirming' : c.uncertain ? 'uncertain' : 'pending')
}

export async function submitResume(t: ReturnType<typeof useI18n>['t'], target?: string | string[], allowMissing?: boolean): Promise<void> {
  const r = await api.resumeInterrupted(target, true, allowMissing)
  const parts = [
    r.started && t(`${r.started} conversation${r.started > 1 ? 's' : ''} relancée${r.started > 1 ? 's' : ''}`, `${r.started} conversation${r.started === 1 ? '' : 's'} resumed`),
    r.awaiting && t(`${r.awaiting} en attente de Google`, `${r.awaiting} awaiting Google`),
    r.failed && t(`${r.failed} à vérifier`, `${r.failed} require review`),
    r.uncertain && t(`${r.uncertain} reprise(s) non confirmée(s)`, `${r.uncertain} unconfirmed`),
    r.cancelled && t(`${r.cancelled} annulée(s)`, `${r.cancelled} cancelled`)
  ].filter(Boolean) as string[]
  if (parts.length) toast(parts.join(' · '), r.failed || r.uncertain ? 'error' : 'info')
}

export interface RecoveryListProps {
  conversations: InterruptedConversation[]
  resuming: boolean
  batchProgress?: RecoveryBatchProgress
  currentId?: string
  suggestedGoogle?: SessionSummary
  onOpen: (id: string) => void
  onClose?: () => void
}

export function RecoveryList({ conversations, resuming, batchProgress, currentId, suggestedGoogle, onOpen, onClose }: RecoveryListProps) {
  const { t, language } = useI18n()
  const accounts = useApp(s => s.accounts)
  const [selected, setSelected] = useState<Set<string>>(() =>
    new Set(conversations.filter(c => normalizeInterruptedStatus(c) === 'pending' && !c.stale).map(c => c.id))
  )
  const knownIds = useRef<Set<string>>(new Set(conversations.map(c => c.id)))
  const [confirmDismissAll, setConfirmDismissAll] = useState(false)
  const [pendingAction, setPendingAction] = useState(false)
  const [cancelling, setCancelling] = useState(false)

  // Keep selection synced as records arrive, resolve, or change status.
  useEffect(() => {
    const byId = new Map(conversations.map(c => [c.id, c]))
    setSelected(previous => {
      const next = new Set<string>()
      for (const id of previous) {
        const entry = byId.get(id)
        if (entry && normalizeInterruptedStatus(entry) === 'pending') next.add(id)
      }
      for (const c of conversations) {
        if (!knownIds.current.has(c.id) && normalizeInterruptedStatus(c) === 'pending' && !c.stale) next.add(c.id)
      }
      knownIds.current = new Set(conversations.map(c => c.id))
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next
    })
  }, [conversations])

  useEffect(() => { if (!resuming) setCancelling(false) }, [resuming])

  const busy = resuming || pendingAction
  const sorted = useMemo(() => [...conversations].sort((a, b) => b.at - a.at), [conversations])
  const recent = useMemo(() => sorted.filter(c => !c.stale), [sorted])
  const older = useMemo(() => sorted.filter(c => c.stale), [sorted])
  const selectableIds = useMemo(() => sorted.filter(c => normalizeInterruptedStatus(c) === 'pending').map(c => c.id), [sorted])
  const selectedReady = useMemo(() => selectableIds.filter(id => selected.has(id)), [selectableIds, selected])
  const dismissableCount = useMemo(
    () => conversations.filter(c => { const s = normalizeInterruptedStatus(c); return s !== 'confirming' && s !== 'resuming' }).length,
    [conversations]
  )
  const allSelected = selectableIds.length > 0 && selectedReady.length === selectableIds.length

  const toggleOne = (id: string) => setSelected(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const runResume = async (target: string | string[], allowMissing?: boolean) => {
    if (busy) return
    setPendingAction(true)
    try { await submitResume(t, target, allowMissing) }
    catch (error) { toast(errorText(error)) }
    finally { setPendingAction(false) }
  }

  const runDismissAll = async () => {
    if (busy) return
    if (dismissableCount > 1 && !confirmDismissAll) { setConfirmDismissAll(true); return }
    setConfirmDismissAll(false)
    try { await api.dismissInterrupted('all'); onClose?.() } catch (error) { toast(errorText(error)) }
  }

  const runCancel = async () => {
    setCancelling(true)
    try { await api.cancelInterrupted() } catch (error) { toast(errorText(error)); setCancelling(false) }
  }

  const renderRow = (c: InterruptedConversation) => {
    const status = normalizeInterruptedStatus(c)
    const account = c.accountId ? accounts.find(a => a.id === c.accountId) : undefined
    const reason = c.reasonCode && RECOVERY_REASON_LABELS[c.reasonCode] ? t(...RECOVERY_REASON_LABELS[c.reasonCode]) : c.errorDetail ?? c.error
    const chip = STATUS_CHIP[status]
    const meta = [PROVIDER_NAMES[c.provider], account?.label, c.at > 0 ? formatRelative(c.at, language) : undefined].filter(Boolean).join(' · ')
    return (
      <li key={c.id} className={`recovery-row status-${status}`} data-recovery-id={c.id} data-recovery-status={status}>
        <input type="checkbox" className="recovery-row-check" checked={status === 'pending' && selected.has(c.id)}
          disabled={status !== 'pending' || busy} aria-label={t(`Sélectionner ${c.title}`, `Select ${c.title}`)} onChange={() => toggleOne(c.id)} />
        <span className="recovery-row-badge"><Badge account={account} size={18} /></span>
        <div className="recovery-row-main">
          <button type="button" className="recovery-row-title" onClick={() => onOpen(c.id)}>{c.title}</button>
          <div className="recovery-row-meta">
            <span>{meta}</span>
            {c.id === currentId && <span className="recovery-current-tag">{t('Actuelle', 'Current')}</span>}
          </div>
          {(chip || reason) && (
            <div className="recovery-row-status">
              {chip && <span className={`recovery-chip ${status}`} role={chip.role}>{t(...chip.label)}</span>}
              {reason && <span className="recovery-reason-text">{reason}</span>}
            </div>
          )}
        </div>
        <div className="recovery-row-actions">
          <button type="button" className="btn small" onClick={() => onOpen(c.id)}>{t('Ouvrir', 'Open')}</button>
          {status === 'pending' && (
            <button type="button" className="btn small" disabled={busy} data-jarvis="never" onClick={() => void runResume(c.id)}>{t('Reprendre', 'Resume')}</button>
          )}
          {status !== 'confirming' && status !== 'resuming' && !busy && (
            <button type="button" className="icon-button recovery-row-forget" aria-label={t(`Ignorer ${c.title}`, `Dismiss ${c.title}`)}
              title={t('Retirer de la liste', 'Dismiss item')} onClick={() => { if (!busy) void api.forgetInterrupted(c.id).catch(e => toast(errorText(e))) }}>
              <IconX width={11} height={11} />
            </button>
          )}
        </div>
      </li>
    )
  }

  return (
    <div className="recovery-list-root">
      <div className="recovery-list-header">
        <span className="recovery-list-title">{t('Travail interrompu', 'Interrupted work')} ({conversations.length})</span>
        <div className="recovery-list-head-actions">
          {selectableIds.length > 0 && (
            <button type="button" className="recovery-text-btn" disabled={busy} onClick={() => setSelected(allSelected ? new Set() : new Set(selectableIds))}>
              {allSelected ? t('Tout désélectionner', 'Select none') : t('Tout sélectionner', 'Select all')}
            </button>
          )}
          {dismissableCount > 0 && (confirmDismissAll ? (
            <>
              <button type="button" className="recovery-text-btn danger" disabled={busy} onClick={() => void runDismissAll()}>{t('Confirmer', 'Confirm dismiss')}</button>
              <button type="button" className="recovery-text-btn" onClick={() => setConfirmDismissAll(false)}>{t('Annuler', 'Cancel')}</button>
            </>
          ) : (
            <button type="button" className="recovery-text-btn" disabled={busy} onClick={() => void runDismissAll()}>{t('Tout ignorer', 'Dismiss all')}</button>
          ))}
        </div>
      </div>

      {suggestedGoogle && (
        <div className="recovery-inline-google">
          <span>{t('Ce fil Google peut être repris :', 'This Google chat can be resumed:')} <strong>{suggestedGoogle.title}</strong></span>
          <button type="button" className="btn small" disabled={busy} data-jarvis="never" onClick={() => void runResume(suggestedGoogle.id, true)}>{t('Reprendre', 'Resume')}</button>
        </div>
      )}

      <div className="recovery-list-body">
        {recent.length > 0 && (
          <section className="recovery-section">
            <div className="recovery-section-heading">{t('Récentes (< 24 h)', 'Recent (< 24h)')} ({recent.length})</div>
            <ul className="recovery-rows">{recent.map(renderRow)}</ul>
          </section>
        )}
        {older.length > 0 && (
          <details className="recovery-older" open={recent.length === 0}>
            <summary>{t('Plus anciennes (> 24 h)', 'Older (> 24h)')} ({older.length})</summary>
            <ul className="recovery-rows">{older.map(renderRow)}</ul>
          </details>
        )}
      </div>

      <div className="recovery-list-footer">
        {resuming ? (
          <>
            <span className="recovery-footer-note" role="status">
              {batchProgress ? t(`${batchProgress.done}/${batchProgress.total} en cours de reprise…`, `${batchProgress.done}/${batchProgress.total} resuming…`) : t('Reprise en cours…', 'Resuming…')}
            </span>
            <button type="button" className="btn small" disabled={cancelling} data-jarvis="never" onClick={() => void runCancel()}>
              {cancelling ? t('Arrêt…', 'Stopping…') : t('Arrêter le reste', 'Stop remaining')}
            </button>
          </>
        ) : (
          <>
            <span className="recovery-footer-note">
              {selectableIds.length === 0 ? t('Aucune conversation prête à relancer', 'No conversations ready to resume') : t(`${selectedReady.length} sélectionnée(s)`, `${selectedReady.length} selected`)}
            </span>
            <button type="button" className="btn small primary" disabled={busy || selectedReady.length === 0} data-jarvis="never" onClick={() => void runResume(selectedReady)}>
              {t(`Reprendre la sélection (${selectedReady.length})`, `Resume selected (${selectedReady.length})`)}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

export function RecoveryPopover({ anchor, conversations, resuming, batchProgress, currentId, suggestedGoogle, onClose }: {
  anchor: RefObject<HTMLButtonElement | null>
  conversations: InterruptedConversation[]
  resuming: boolean
  batchProgress?: RecoveryBatchProgress
  currentId?: string
  suggestedGoogle?: SessionSummary
  onClose: () => void
}) {
  const { t } = useI18n()
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<ReturnType<typeof menuPosition>>()
  const handleOpen = useCallback((id: string) => { onClose(); void select(id) }, [onClose])

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => {
      const bounds: MenuBounds = anchor.current?.getBoundingClientRect() ?? { left: 8, right: 8, top: 8, bottom: 8 }
      const width = Math.min(420, window.innerWidth - 16)
      const cap = Math.min(460, window.innerHeight - 24)
      // Measure natural outer border-box height (including borders and inner list overflow)
      // so setting border-box maxHeight never feeds back into ResizeObserver and shrinks the popover.
      const body = element.querySelector<HTMLElement>('.recovery-list-body')
      const overflow = body ? Math.max(0, body.scrollHeight - body.clientHeight) : 0
      const measured = element.getBoundingClientRect().height + overflow
      const naturalHeight = Math.min(measured > 0 ? Math.ceil(measured) : 220, cap)
      const placed = menuPosition(bounds, { width, height: naturalHeight }, { width: window.innerWidth, height: window.innerHeight }, 'down', 'right', 6)
      const openUp = placed.top < bounds.top
      const available = Math.max(1, openUp ? bounds.top - 14 : window.innerHeight - placed.top - 8)
      const next = { ...placed, maxHeight: Math.min(cap, available) }
      setPosition(cur => cur && cur.left === next.left && cur.top === next.top && cur.width === next.width && cur.maxHeight === next.maxHeight ? cur : next)
    }
    update()
    const resize = new ResizeObserver(update)
    resize.observe(element)
    if (anchor.current) resize.observe(anchor.current)
    window.addEventListener('resize', update)
    return () => { resize.disconnect(); window.removeEventListener('resize', update) }
  }, [anchor, conversations.length, resuming])

  usePopoverDismiss(true, [ref, anchor], restoreFocus => {
    onClose()
    if (restoreFocus) anchor.current?.focus({ preventScroll: true })
  }, { captureEsc: true })

  return createPortal(
    <div ref={ref} role="dialog" aria-label={t('Travail interrompu', 'Interrupted work')} className="recovery-popover popover no-drag" style={{ left: 8, top: 8, ...position }}>
      <RecoveryList conversations={conversations} resuming={resuming} batchProgress={batchProgress} currentId={currentId} suggestedGoogle={suggestedGoogle} onOpen={handleOpen} onClose={onClose} />
    </div>,
    anchor.current?.closest('dialog') ?? document.body
  )
}

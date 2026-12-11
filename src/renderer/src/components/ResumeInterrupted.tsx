import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionSummary } from '../../../shared/types'
import { useI18n } from '../i18n'
import { toast, useApp } from '../store'
import { normalizeInterruptedStatus, RecoveryPopover, submitResume } from './RecoveryPopover'
import { errorText } from './ui'
import './recovery.css'

export { submitResume }

export function ResumeInterrupted({ current }: { current?: SessionSummary }) {
  const { t } = useI18n()
  const view = useApp(s => s.recovery)
  const status = useApp(s => current ? s.statuses?.[current.id] ?? current.status : undefined)
  const [open, setOpen] = useState(false)
  const [pendingGoogle, setPendingGoogle] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])

  const conversations = view?.conversations ?? []
  const local = conversations.find(c => c.id === current?.id)
  const suggestedGoogle = !local && current?.googleResume === 'suggested' && current.hasTranscript && !current.archived && (status === 'idle' || status === 'error')
    ? current : undefined

  useEffect(() => { if (!conversations.length && open) setOpen(false) }, [conversations.length, open])
  if (!conversations.length && !suggestedGoogle) return null

  const resuming = view?.resuming === true
  const batchProgress = view?.batchProgress

  // Only the currently open Google chat suggests resumption, with 0 tracked interruptions.
  if (!conversations.length && suggestedGoogle) {
    const busy = pendingGoogle || resuming
    const resumeGoogle = async () => {
      if (busy) return
      setPendingGoogle(true)
      try { await submitResume(t, suggestedGoogle.id, true) }
      catch (error) { toast(errorText(error)) }
      finally { setPendingGoogle(false) }
    }
    return (
      <div className="recovery-controls no-drag">
        <button type="button" className="recovery-pill" disabled={busy} aria-label={t('Reprendre ce fil Google', 'Resume this Google chat')} data-jarvis="never" onClick={() => void resumeGoogle()}>
          <span className={`recovery-pill-icon${busy ? ' spinning' : ''}`} aria-hidden="true">↻</span>
          <span>{busy ? t('Reprise…', 'Resuming…') : t('Reprendre ce fil', 'Resume chat')}</span>
        </button>
      </div>
    )
  }

  const allConfirming = conversations.every(c => normalizeInterruptedStatus(c) === 'confirming')
  const hasAttention = conversations.some(c => { const s = normalizeInterruptedStatus(c); return s === 'uncertain' || s === 'blocked' })
  const label = resuming
    ? (batchProgress ? t(`${batchProgress.done}/${batchProgress.total} reprise…`, `${batchProgress.done}/${batchProgress.total} resuming…`) : t('Reprise…', 'Resuming…'))
    : allConfirming ? t('En attente de Google…', 'Awaiting Google…') : t(`Interrompues · ${conversations.length}`, `Interrupted · ${conversations.length}`)

  return (
    <div className="recovery-controls no-drag">
      <button ref={anchor} type="button" className={`recovery-pill${hasAttention ? ' has-attention' : ''}`}
        aria-haspopup="dialog" aria-expanded={open} aria-label={label} data-jarvis="never" onClick={() => setOpen(v => !v)}>
        <span className={`recovery-pill-icon${resuming ? ' spinning' : ''}`} aria-hidden="true">↻</span>
        <span>{label}</span>
        {hasAttention && !resuming && <span className="recovery-pill-dot" aria-hidden="true" />}
      </button>
      {open && (
        <RecoveryPopover anchor={anchor} conversations={conversations} resuming={resuming} batchProgress={batchProgress} currentId={current?.id} suggestedGoogle={suggestedGoogle} onClose={close} />
      )}
    </div>
  )
}

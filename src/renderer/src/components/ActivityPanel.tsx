import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ACTIVITY_LABELS, activityCounts, conversationActivity, recentlyFinished } from '../../../shared/activity'
import type { CloudConversationOverview } from '../../../shared/cloudTasks'
import type { PermissionRequest } from '../../../shared/types'
import { useI18n } from '../i18n'
import { api, interrupt, openActivity, select, useApp } from '../store'
import { AgentActivity } from './AgentActivity'
import { Badge } from './Badge'
import { IconX } from './icons'
import { LocalStopButton } from './LocalStopButton'
import { LoadManagerView } from './LoadManagerView'
import { PermissionCard } from './PermissionCard'
import { normalizeInterruptedStatus, RecoveryList } from './RecoveryPopover'
import { errorText } from './ui'
import './recovery.css'

type ActivityFilter = 'all' | 'active' | 'attention' | 'interrupted' | 'cloud' | 'load'
const FINISHED_CAP = 5

/** The question, plan or approval a conversation waits for, answered in place. The store only keeps the requests of
 *  opened conversations, so this reads them from the engine whenever one arrives or is settled. */
function WaitingRequests({ id }: { id: string }) {
  const [requests, setRequests] = useState<PermissionRequest[]>([])
  useEffect(() => {
    let live = true
    const read = () => void api.pendingRequests(id).then(next => { if (live) setRequests(next) }).catch(() => undefined)
    const unsubscribe = api.onEvent(e => { if (e.type === 'session' && e.sessionId === id && (e.event.type === 'permission' || e.event.type === 'permission-cleared')) read() })
    read()
    return () => { live = false; unsubscribe() }
  }, [id])
  return requests.length ? <div className="activity-requests">{requests.map(req => <PermissionCard key={req.requestId} sessionId={id} req={req} />)}</div> : null
}

export function ActivityPanel() {
  const { t, language } = useI18n()
  const sessions = useApp(s => s.sessions), statuses = useApp(s => s.statuses), backgrounds = useApp(s => s.backgrounds)
  const errors = useApp(s => s.attentionErrors), accounts = useApp(s => s.accounts), recovery = useApp(s => s.recovery)
  const loadView = useApp(s => s.loadManager)
  const dialog = useRef<HTMLDialogElement>(null), mounted = useRef(true)
  const [cloud, setCloud] = useState<CloudConversationOverview[]>([]), [cloudError, setCloudError] = useState('')
  const [cloudLoading, setCloudLoading] = useState(false), [refreshing, setRefreshing] = useState<string | null>(null)
  const [filter, setFilter] = useState<ActivityFilter>('all'), [showAllFinished, setShowAllFinished] = useState(false)
  const [now, setNow] = useState(Date.now)

  const interrupted = recovery?.conversations ?? []
  const all = useMemo(() => sessions.map(summary => ({ summary, activity: conversationActivity(summary, { status: statuses[summary.id], background: backgrounds[summary.id], error: errors[summary.id] }) })), [sessions, statuses, backgrounds, errors])
  const finished = useMemo(() => all.filter(e => recentlyFinished(e.summary, e.activity, now)).sort((a, b) => b.summary.lastActivityAt - a.summary.lastActivityAt), [all, now])
  const entries = useMemo(() => all.filter(e => e.activity.kind !== 'idle' || e.activity.attention).sort((a, b) => Number(b.activity.attention) - Number(a.activity.attention) || Number(b.activity.running) - Number(a.activity.running) || b.summary.lastActivityAt - a.summary.lastActivityAt), [all])
  const counts = activityCounts(entries.map(e => e.activity))

  const refreshCloud = useCallback(() => {
    setNow(Date.now()); setCloudLoading(true)
    void api.cloudOverview()
      .then(v => { if (mounted.current) { setCloud(v); setCloudError('') } })
      .catch(e => { if (mounted.current) setCloudError(errorText(e)) })
      .finally(() => { if (mounted.current) setCloudLoading(false) })
  }, [])

  useEffect(() => {
    mounted.current = true
    dialog.current?.showModal()
    refreshCloud()
    return () => { mounted.current = false }
  }, [refreshCloud])

  const open = useCallback((id: string) => { openActivity(false); void select(id) }, [])
  const ago = (time: number) => { const m = Math.max(0, Math.floor((now - time) / 60_000)); return m < 1 ? t('à l’instant', 'just now') : language === 'en' ? `${m} min ago` : `il y a ${m} min` }
  const date = (time?: number) => time ? new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : 'fr-FR', { dateStyle: 'short', timeStyle: 'medium' }).format(time) : t('Pas encore lu', 'Not read yet')

  const attentionCount = counts.waiting + counts.review + interrupted.filter(c => { const s = normalizeInterruptedStatus(c); return s === 'uncertain' || s === 'blocked' }).length
  const filteredLocal = useMemo(() => filter === 'active' ? entries.filter(e => e.activity.running || e.activity.queued > 0) : filter === 'attention' ? entries.filter(e => e.activity.attention || e.activity.kind === 'external') : entries, [entries, filter])
  const visibleFinished = showAllFinished ? finished : finished.slice(0, FINISHED_CAP)
  const loadCount = loadView && loadView.status !== 'off' ? loadView.jobs.length : 0
  const filters: { id: ActivityFilter; label: string; count?: number }[] = [
    { id: 'all', label: t('Tout', 'All') },
    { id: 'active', label: t('Actives', 'Active'), count: counts.running },
    { id: 'attention', label: t('Attention', 'Needs attention'), count: attentionCount },
    { id: 'interrupted', label: t('Interrompues', 'Interrupted'), count: interrupted.length },
    { id: 'cloud', label: t('Cloud', 'Cloud'), count: cloud.length },
    { id: 'load', label: t('Load Manager', 'Load Manager'), count: loadCount }
  ]

  return (
    <dialog ref={dialog} className="modal activity-modal" aria-labelledby="activity-title" onCancel={() => openActivity(false)}>
      <div className="modal-head">
        <h2 id="activity-title">{t('Activité', 'Activity')}</h2>
        <button type="button" className="icon-button" aria-label={t('Fermer', 'Close')} onClick={() => openActivity(false)}><IconX /></button>
      </div>
      <div className="activity-counts" role="status">
        <span>{counts.running} {t('en cours', 'running')}</span>
        <span>{counts.waiting} {t('en attente', 'waiting')}</span>
        {interrupted.length > 0 && <span>{interrupted.length} {t('interrompue(s)', 'interrupted')}</span>}
        <span>{counts.review} {t('à vérifier', 'to review')}</span>
      </div>
      <div className="activity-filters" role="group" aria-label={t('Filtrer l’activité', 'Filter activity')}>
        {filters.map(chip => <button key={chip.id} type="button" className="activity-filter-chip" aria-pressed={filter === chip.id} onClick={() => setFilter(chip.id)}><span>{chip.label}</span>{!!chip.count && <span>({chip.count})</span>}</button>)}
      </div>

      {interrupted.length > 0 && (filter === 'all' || filter === 'interrupted' || filter === 'attention') && (
        <div className="activity-recovery-card" data-activity="interrupted">
          <RecoveryList conversations={interrupted} resuming={recovery?.resuming === true} batchProgress={recovery?.batchProgress} onOpen={open} />
        </div>
      )}
      {filter === 'interrupted' && !interrupted.length && <p className="activity-empty muted">{t('Aucune conversation interrompue.', 'No interrupted conversations.')}</p>}

      {(filter === 'all' || filter === 'active' || filter === 'attention') && (
        <>
          <h3>{t('Moteurs et messages locaux', 'Local engines and messages')}</h3>
          {!filteredLocal.length ? <p className="activity-empty muted">{t('Aucune activité locale signalée.', 'No local activity reported.')}</p> : (
            <ul className="activity-list">
              {filteredLocal.map(({ summary, activity }) => (
                <li key={summary.id}>
                  <div className="activity-row-main"><Badge account={accounts.find(a => a.id === summary.accountId)} size={18} /><button type="button" className="activity-conversation" onClick={() => open(summary.id)}>{summary.title}</button><span className={`activity-state ${activity.running ? 'working' : ''}`}>{activity.running && <AgentActivity small />}{t(...ACTIVITY_LABELS[activity.kind])}</span></div>
                  <div className="small muted">{[activity.background > 0 && `${activity.background} ${t('tâche(s) en arrière-plan', 'background task(s)')}`, activity.queued > 0 && `${activity.queued} ${t('message(s) en attente', 'queued message(s)')}`, activity.unconfirmed > 0 && `${activity.unconfirmed} ${t('état(s) non confirmé(s)', 'unconfirmed state(s)')}`, `${t('Dernier signal', 'Last signal')} : ${date(activity.lastSignalAt)}`].filter(Boolean).join(' · ')}</div>
                  {activity.kind === 'waiting' && <WaitingRequests id={summary.id} />}
                  <div className="activity-row-actions">
                    <button type="button" className="btn small" onClick={() => open(summary.id)}>{t('Ouvrir le fil', 'Open thread')}</button>
                    {activity.canStopForeground && <button type="button" className="btn small" title={t('Interrompt la réponse au premier plan. Les tâches en arrière-plan gardent leur propre suivi.', 'Interrupts the foreground response. Background tasks retain separate tracking.')} onClick={() => void interrupt(summary.id)}>{t('Arrêter la réponse', 'Stop response')}</button>}
                    {activity.canStopLocal && <LocalStopButton sessionId={summary.id} />}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {filter === 'all' && finished.length > 0 && (
        <>
          <h3>{t('Terminées dans la dernière heure', 'Finished in the last hour')}</h3>
          <ul className="activity-list" data-activity="finished">
            {visibleFinished.map(({ summary }) => (
              <li key={summary.id}>
                <div className="activity-row-main"><Badge account={accounts.find(a => a.id === summary.accountId)} size={18} /><button type="button" className="activity-conversation" onClick={() => open(summary.id)}>{summary.title}</button><span className="activity-state">{t('Terminée', 'Finished')} · {ago(summary.lastActivityAt)}</span></div>
              </li>
            ))}
          </ul>
          {finished.length > FINISHED_CAP && <button type="button" className="btn small activity-show-all" onClick={() => setShowAllFinished(v => !v)}>{showAllFinished ? t('Afficher moins', 'Show less') : t(`Afficher tout (${finished.length})`, `Show all (${finished.length})`)}</button>}
        </>
      )}

      {filter === 'load' && <LoadManagerView onOpenConversation={open} />}

      {(filter === 'cloud' || (filter === 'all' && (cloud.length > 0 || !!cloudError))) && (
        <>
          <div className="activity-section-head"><h3>{t('Sessions cloud suivies', 'Tracked cloud sessions')}</h3><button type="button" className="btn small" disabled={cloudLoading} onClick={refreshCloud}>{cloudLoading ? t('Lecture…', 'Refreshing…') : t('Actualiser', 'Refresh')}</button></div>
          <p className="small muted">{t('Sessions cloud référencées dans tes fils.', 'Cloud sessions referenced in your threads.')}</p>
          {cloudError && <p role="alert" className="notice error">{cloudError}</p>}
          {!cloud.length ? <p className="activity-empty muted">{t('Aucune session cloud suivie pour le moment.', 'No cloud sessions tracked yet.')}</p> : (
            <ul className="activity-list">
              {cloud.map(row => (
                <li key={row.conversationId}>
                  <button type="button" className="activity-conversation" onClick={() => open(row.conversationId)}>{row.title}</button>
                  <p className="small muted">{row.sessions} {t('sessions', 'sessions')} · {row.reports} {t('rapports reçus', 'reports received')} · {row.unconfirmed} {t('à vérifier', 'to verify')}<br />{t('Lecture la plus ancienne', 'Oldest read')} : {date(row.checkedAt)}</p>
                  <div className="activity-row-actions">
                    <button type="button" className="btn small" onClick={() => open(row.conversationId)}>{t('Ouvrir le fil', 'Open thread')}</button>
                    <button type="button" className="btn small" disabled={!!refreshing} onClick={() => { setRefreshing(row.conversationId); void api.cloudTasks(row.conversationId, true).then(() => api.cloudOverview()).then(setCloud).catch(e => setCloudError(errorText(e))).finally(() => setRefreshing(null)) }}>{refreshing === row.conversationId ? t('Lecture…', 'Reading…') : t('Lire les états cloud', 'Read cloud observations')}</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </dialog>
  )
}

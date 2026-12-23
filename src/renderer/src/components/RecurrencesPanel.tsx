import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { providerOf, type RecurringTask, type RoutineSnapshot } from '../../../shared/types'
import { api, useApp } from '../store'
import { IconPlus, IconX } from './icons'
import { useI18n } from '../i18n'
import type {RoutineCreateResult} from '../../../shared/routines'
import {RoutinesList} from './RoutinesList'
const RoutineCreateForm = lazy(async () => ({default: (await import('./RoutineCreateForm')).RoutineCreateForm}))

export function RecurrencesPanel({ close }: { close: () => void }) {
  const { t, language } = useI18n()
  const accounts = useApp((s) => s.accounts)
  const choices = accounts.filter((a) => providerOf(a) === 'claude' && a.loggedIn)
  const defaultAccountId = useApp((state) => state.prefs.defaultAccountId)
  const [accountId, setAccountId] = useState(choices.find((account) => account.id === defaultAccountId)?.id ?? choices[0]?.id ?? '')
  const [createOpen, setCreateOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [created, setCreated] = useState<RoutineCreateResult | null>(null)
  const [tab, setTab] = useState<'cloud' | 'local'>(useApp((state) => state.routines.routines.length + state.routines.launch.length > 0) ? 'local' : 'cloud')
  const [local, setLocal] = useState<RecurringTask[]>([])
  const [localError, setLocalError] = useState('')
  const [snapshot, setSnapshot] = useState<RoutineSnapshot | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => { dialog.current?.showModal() }, [])
  useEffect(() => {
    let active = true
    void api.localRecurrences().then((items) => { if (active) setLocal(items) }).catch((e) => { if (active) setLocalError(String(e.message)) })
    return () => { active = false }
  }, [])
  useEffect(() => {
    if (!accountId || tab !== 'cloud') return
    let active = true
    setLoading(true); setError(''); setSnapshot(null)
    void api.cloudRecurrences(accountId, revision > 0).then((result) => {
      if (active) setSnapshot(result)
    }).catch((e) => { if (active) setError(String(e.message)) }).finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [accountId, tab, revision])
  const date = (value?: string, timezone?: string) => value && Number.isFinite(Date.parse(value))
    ? new Intl.DateTimeFormat(language === 'en' ? 'en-GB' : 'fr-FR', { dateStyle: 'medium', timeStyle: 'short', ...(timezone ? {timeZone: timezone} : {}) }).format(new Date(value)) : t('Non fourni', 'Not provided')
  const tasks = tab === 'cloud' ? snapshot?.tasks ?? [] : local
  return (
    <dialog ref={dialog} className="modal recurrences-modal" aria-labelledby="recurrences-title" onCancel={(event) => {if (creating) event.preventDefault(); else close()}} onClick={(e) => { if (!creating && e.target === dialog.current) close() }}>
      <div className="modal-head">
        <h2 id="recurrences-title">{createOpen ? t('Nouvelle routine', 'New routine') : t('Tâches planifiées', 'Scheduled tasks')}</h2>
        <button type="button" className="icon-button" disabled={creating} aria-label={t('Fermer')} onClick={close}><IconX /></button>
      </div>
      {createOpen ? <>
        <button type="button" className="btn small routine-back" disabled={creating} onClick={() => setCreateOpen(false)}>← {t('Retour aux routines', 'Back to routines')}</button>
        <Suspense fallback={<p role="status" className="muted small">{t('Chargement du formulaire…', 'Loading form…')}</p>}>
          <RoutineCreateForm accounts={choices} accountId={accountId} onAccount={setAccountId} onBusy={setCreating}
            onVerify={() => {setCreateOpen(false); setRevision((revision) => revision + 1)}}
            onCreated={(result) => {
              setCreated(result); setCreateOpen(false)
              setSnapshot((previous) => ({tasks:[result.routine,...(previous?.tasks ?? []).filter((task) => task.id !== result.routine.id)],checkedAt:Date.now()}))
              setRevision((revision) => revision + 1)
            }} />
        </Suspense>
      </> : <>
      <div className="provider-tabs" aria-label={t('Origine des récurrences', 'Routine source')}>
        <button type="button" aria-pressed={tab === 'cloud'} onClick={() => setTab('cloud')}>{t('Cloud', 'Cloud')}</button>
        <button type="button" aria-pressed={tab === 'local'} onClick={() => setTab('local')}>{t('Sur ce Mac', 'On this Mac')}</button>
      </div>
      {tab === 'cloud' ? <>
        <div className="recurrences-controls">
          <label>{t('Compte')} <select aria-label={t('Compte des récurrences', 'Routine account')} value={accountId} onChange={(e) => { setAccountId(e.target.value); setRevision(0) }}>
            {choices.map((a) => <option key={a.id} value={a.id}>{a.letter} · {a.email ?? a.label}</option>)}
          </select></label>
          <button type="button" className="btn" disabled={loading || !accountId} onClick={() => setRevision((n) => n + 1)}>{t('Actualiser', 'Refresh')}</button>
          <button type="button" className="btn primary new-routine-button" disabled={!accountId} onClick={() => {setCreated(null); setCreateOpen(true)}}><IconPlus width={13} height={13} aria-hidden="true" />{t('Nouvelle routine', 'New routine')}</button>
        </div>
        <p className="small muted">{t('Routines cloud du compte choisi. Les dates affichées utilisent le fuseau de ce Mac.', 'Cloud routines for the selected account. Displayed dates use this Mac’s timezone.')}</p>
        {created && created.routine.accountId === accountId && <div className="notice info routine-created" role="status">{t('Routine créée', 'Routine created')} : {created.routine.name}{created.routine.enabled && created.routine.nextRunAt && <span> · {date(created.routine.nextRunAt, created.timezone)} ({created.timezone})</span>} <button type="button" className="btn small" onClick={() => void api.openExternal(created.url)}>{t('Ouvrir dans Claude ↗', 'Open in Claude ↗')}</button></div>}
      </> : <RoutinesList close={close} />}
      {tab === 'local' && local.length > 0 && <p className="small muted">{t('Définitions locales de Claude. Leur présence ne confirme pas qu’une programmation est active ; le planning reste géré dans Claude.', 'Local Claude definitions. Their presence does not confirm an active schedule; scheduling is still managed in Claude.')}</p>}
      {tab === 'cloud' && loading ? <div className="routine-loading" role="status" aria-live="polite">
        <p>{t('Lecture des tâches planifiées…', 'Reading scheduled tasks…')}</p>
        <div className="routine-skeleton" /><div className="routine-skeleton" />
      </div> : (tab === 'cloud' ? error : localError) ? <div role="alert" className="recurrences-empty">{tab === 'cloud' ? error : localError}</div>
        : !tasks.length ? tab === 'local' ? null : <div className="recurrences-empty">{!accountId ? t('Choisis un compte Claude connecté', 'Choose a signed-in Claude account') : t('Aucune tâche planifiée trouvée', 'No scheduled tasks found')}</div>
          : <ul className="routine-list">{tasks.map((task) => <li key={task.id} className="routine-card">
            <div className="routine-heading"><h3>{task.name}</h3><span className="pill">{task.enabled === true ? t('Active', 'Enabled') : task.enabled === false ? t('Désactivée', 'Disabled') : t('État non synchronisé', 'Status not synced')}</span></div>
            {task.description && <p className="muted">{task.description}</p>}
            {task.source === 'cloud' && <dl className="routine-details">
              <div><dt>{t('Programmation', 'Schedule')}</dt><dd><code>{task.cron ?? t('Non fournie', 'Not provided')}</code>{task.timezone && ` (${task.timezone})`}</dd></div>
              <div><dt>{t('Prochaine exécution', 'Next run')}</dt><dd>{task.enabled === false ? t('Désactivée', 'Disabled') : date(task.nextRunAt)}</dd></div>
              <div><dt>{t('Dernière exécution', 'Last run')}</dt><dd>{date(task.lastRunAt)}{task.lastStatus && ` · ${task.lastStatus}`}</dd></div>
            </dl>}
            {task.path && <button type="button" className="btn" onClick={() => { if (task.path) void api.reveal(task.path) }}>{t('Afficher dans le Finder')}</button>}
          </li>)}</ul>}
      {tab === 'cloud' && snapshot && <p className="small muted">{t('Synchronisé', 'Synced')} · {date(new Date(snapshot.checkedAt).toISOString())}</p>}
      </>}
    </dialog>
  )
}

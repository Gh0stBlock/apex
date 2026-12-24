import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { isModuleEnabled } from '../../../shared/modules'
import type {
  LoadCleaned,
  LoadCommandKind,
  LoadFinished,
  LoadJob,
  LoadMachine,
  LoadPlace,
  LoadReason,
  LoadView
} from '../../../shared/loadManager'
import { useI18n } from '../i18n'
import { api, openActivity, openSettings, refreshLoadManager, select, useApp } from '../store'
import { ipcErrorText } from './ui'
import './load-manager.css'

const FINISHED_LIMIT = 10
const GB = 1_000_000_000

type Lang = 'fr' | 'en'
type T = (fr: string, en?: string) => string

function baseName(value: string): string {
  const parts = value.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? value
}

function fmtNum(value: number, lang: Lang, decimals = 1): string {
  const text = Number.isInteger(value) ? String(value) : value.toFixed(decimals)
  return lang === 'fr' ? text.replace('.', ',') : text
}

function fmtRate(value: number, lang: Lang): string {
  const text = value.toFixed(2)
  return lang === 'fr' ? text.replace('.', ',') : text
}

function fmtDisk(bytes: number, lang: Lang, t: T): string {
  const gb = bytes / GB
  if (gb > 0 && gb < 1) return t('< 1 Go', '< 1 GB')
  const rounded = Math.round(gb)
  return lang === 'fr' ? `${rounded} Go` : `${rounded} GB`
}

function fmtElapsed(since: number, now: number, t: T): string {
  const secs = Math.max(0, Math.floor((now - since) / 1000))
  if (secs < 60) return secs < 2 ? t('à l’instant', 'just now') : `${secs} s`
  const mins = Math.floor(secs / 60)
  if (mins < 60) return `${mins} min`
  const hours = Math.floor(mins / 60)
  const rem = mins % 60
  return rem ? `${hours} h ${rem} min` : `${hours} h`
}

function fmtDuration(ms: number): string {
  const secs = Math.max(0, Math.round(ms / 1000))
  if (secs < 60) return `${secs} s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  if (mins < 60) return rem ? `${mins} min ${rem} s` : `${mins} min`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins ? `${hours} h ${remMins} min` : `${hours} h`
}

function fmtClock(at: number, lang: Lang): string {
  return new Intl.DateTimeFormat(lang === 'en' ? 'en-GB' : 'fr-FR', { hour: '2-digit', minute: '2-digit' }).format(at)
}

function cleanedKindLabel(what: LoadCleaned['what'], t: T): string {
  switch (what) {
    case 'server': return t('Serveur', 'Server')
    case 'browser': return t('Navigateur', 'Browser')
    case 'simulator': return t('Simulateur', 'Simulator')
    case 'process': return t('Processus', 'Process')
    case 'build-files': return t('Fichiers de build', 'Build files')
  }
}

function kindLabel(kind: LoadCommandKind, t: T): string {
  switch (kind) {
    case 'typecheck': return t('Vérification des types', 'Type check')
    case 'lint': return t('Analyse du code', 'Lint')
    case 'tests': return t('Tests', 'Tests')
    case 'solidity': return t('Contrats', 'Solidity')
    case 'web-build': return t('Build web', 'Web build')
    case 'browser-tests': return t('Tests navigateur', 'Browser tests')
    case 'other-build': return t('Build', 'Build')
    case 'remote': return t('Commande distante', 'Remote run')
  }
}

function placeName(place: LoadPlace | undefined, machines: readonly LoadMachine[], t: T): string {
  if (!place || place === 'mac') return t('ce Mac', 'this Mac')
  const id = place.startsWith('machine:') ? place.slice('machine:'.length) : place
  const found = machines.find(m => m.id === id)
  return found ? found.name : t('une machine distante', 'a remote machine')
}

function reasonText(reason: LoadReason | undefined, job: Pick<LoadJob, 'ahead' | 'cause'>, t: T): string {
  const aheadFr = job.ahead && job.ahead > 0 ? `, ${job.ahead} avant` : ''
  const aheadEn = job.ahead && job.ahead > 0 ? `, ${job.ahead} ahead` : ''
  switch (reason) {
    case 'mac-busy':
      return t(`Le Mac est occupé${aheadFr}.`, `This Mac is busy${aheadEn}.`)
    case 'mac-taken':
      return job.cause
        ? t(`Ce Mac est occupé par ${job.cause}. Rien de nouveau ne démarre ici.`, `${job.cause} is using this Mac. Nothing new starts here.`)
        : t('macOS ou une autre app occupe ce Mac. Rien de nouveau ne démarre ici.', 'macOS or another app is using this Mac. Nothing new starts here.')
    case 'memory':
      return t('Mémoire insuffisante sur ce Mac.', 'Not enough free memory on this Mac.')
    case 'heat':
      return t('Ce Mac est trop chaud pour démarrer une commande.', 'This Mac is too hot to start another command.')
    case 'disk':
      return t('Pas assez d’espace disque libre sur ce Mac.', 'Not enough free disk space on this Mac.')
    case 'behind-others':
      return t(`Des commandes plus anciennes passent d’abord${aheadFr}.`, `Older commands go first${aheadEn}.`)
    case 'machines-full':
      return t('Toutes les machines et ce Mac sont pleins.', 'Every machine and this Mac are full.')
    case 'project-not-allowed':
      return t('Reste sur ce Mac : projet non autorisé.', 'Stays on this Mac: project not allowed.')
    case 'kind-stays-here':
      return t('Reste sur ce Mac : ce type de commande ne quitte pas le Mac.', 'Stays on this Mac: this kind of command stays local.')
    case 'has-secret':
      return t('Reste sur ce Mac : cette commande utilise une variable privée.', 'Stays on this Mac: this command uses a private variable.')
    case 'started-in-margin':
      return t('Démarré seul après 10 min d’attente.', 'Started alone after waiting 10 min.')
    default:
      return t(`En attente d’une place libre${aheadFr}.`, `Waiting for room${aheadEn}.`)
  }
}

function conversationsLine(c: LoadView['conversations'], t: T): string {
  if (c.waiting > 0) {
    if (c.reason === 'mac-busy') {
      return t(
        `Conversations déléguées : ${c.active} actives, ${c.waiting} en attente car ce Mac est occupé`,
        `Delegated conversations: ${c.active} active, ${c.waiting} waiting because this Mac is busy`
      )
    }
    if (c.reason === 'max') {
      return t(
        `Conversations déléguées : ${c.active} actives, ${c.waiting} en attente (limite de ${c.max} atteinte)`,
        `Delegated conversations: ${c.active} active, ${c.waiting} waiting (limit of ${c.max} reached)`
      )
    }
    return t(
      `Conversations déléguées : ${c.active} actives, ${c.waiting} en attente`,
      `Delegated conversations: ${c.active} active, ${c.waiting} waiting`
    )
  }
  if (c.reason === 'mac-busy' && c.limit < c.max) {
    return t(
      `Conversations déléguées : ${c.active} actives (limite actuelle ${c.limit} sur ${c.max}, ce Mac est occupé)`,
      `Delegated conversations: ${c.active} active (current limit ${c.limit} of ${c.max}, this Mac is busy)`
    )
  }
  return t(
    `Conversations déléguées : ${c.active} actives sur ${c.max}`,
    `Delegated conversations: ${c.active} active of ${c.max}`
  )
}

export function LoadManagerView({
  view: explicitView,
  onOpenConversation
}: {
  view?: LoadView | null
  onOpenConversation?: (id: string) => void
} = {}) {
  const { t, language } = useI18n()
  const lang: Lang = language === 'en' ? 'en' : 'fr'
  const prefs = useApp(s => s.prefs)
  const storeView = useApp(s => s.loadManager)
  const sessions = useApp(s => s.sessions) ?? []
  const enabled = isModuleEnabled(prefs, 'loadManager')
  const view = explicitView !== undefined ? explicitView : storeView

  const [loadError, setLoadError] = useState<string | null>(null)
  const [allowingId, setAllowingId] = useState<string | null>(null)
  const [allowError, setAllowError] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  const mounted = useRef(true)

  const sessionTitles = useMemo(() => new Map(sessions.map(s => [s.id, s.title])), [sessions])

  const load = useCallback(() => {
    if (typeof api?.loadManager !== 'function') return
    setLoadError(null)
    const run = typeof refreshLoadManager === 'function' ? refreshLoadManager() : api.loadManager()
    void run.catch(err => { if (mounted.current) setLoadError(ipcErrorText(err)) })
  }, [])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (explicitView !== undefined || !enabled) return
    load()
  }, [explicitView, enabled, load])

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 15_000)
    return () => window.clearInterval(id)
  }, [])

  const openThread = useCallback((id: string) => {
    if (onOpenConversation) { onOpenConversation(id); return }
    openActivity(false)
    void select(id)
  }, [onOpenConversation])

  const openModuleSettings = useCallback(() => {
    openActivity?.(false)
    openSettings?.('modules', 'loadManager')
  }, [])

  const allowProject = useCallback((jobId: string) => {
    if (typeof api?.loadManagerAllowProject !== 'function' || allowingId) return
    setAllowingId(jobId)
    setAllowError(null)
    void api.loadManagerAllowProject(jobId)
      .then(allowed => { if (mounted.current && allowed && explicitView === undefined) load() })
      .catch(err => { if (mounted.current) setAllowError(ipcErrorText(err)) })
      .finally(() => { if (mounted.current) setAllowingId(null) })
  }, [allowingId, explicitView, load])

  const isOff = explicitView !== undefined ? explicitView?.status === 'off' : (!enabled || view?.status === 'off')
  if (isOff) {
    return (
      <div className="lm-root" data-load-state="off">
        <div className="lm-notice">
          <span className="lm-notice-text">
            {t(
              'Load Manager est désactivé. Active-le dans Réglages > Modules pour mettre les commandes lourdes en file et garder de la marge sur ce Mac.',
              'Load Manager is off. Turn it on in Settings > Modules to queue heavy commands and keep cores free on this Mac.'
            )}
          </span>
          <button type="button" className="btn small primary" onClick={openModuleSettings}>
            {t('Ouvrir les réglages', 'Open settings')}
          </button>
        </div>
      </div>
    )
  }

  if (!view) {
    return (
      <div className="lm-root" data-load-state="unread">
        <div className={loadError ? 'lm-notice danger' : 'lm-notice'} role={loadError ? 'alert' : 'status'}>
          <span className="lm-notice-text">
            {loadError
              ? t(`État pas encore lu : ${loadError}`, `Not read yet: ${loadError}`)
              : t('Pas encore lu. Lecture de l’état du Mac en cours…', 'Not read yet. Reading this Mac’s state…')}
          </span>
          {loadError && (
            <button type="button" className="btn small" onClick={load}>
              {t('Réessayer', 'Try again')}
            </button>
          )}
        </div>
      </div>
    )
  }

  const { mac, jobs, machines, connector, outside, conversations, spending, cleaner, cleaned } = view
  const waitingJobs = jobs.filter(j => j.state === 'waiting')
  const activeJobs = jobs.filter(j => j.state !== 'waiting')
  const macJobs = activeJobs.filter(j => !j.place || j.place === 'mac')
  const knownMachineIds = new Set(machines.map(m => m.id))
  const orphanJobs = activeJobs.filter(j => j.place && j.place !== 'mac' && !knownMachineIds.has(j.place.slice('machine:'.length)))
  const recentFinished = [...view.finished].sort((a, b) => b.finishedAt - a.finishedAt).slice(0, FINISHED_LIMIT)

  const coresText = mac.busy === null
    ? (mac.cores > 0
      ? t(`Charge du Mac pas encore lue (${mac.cores} cœurs)`, `Mac load not read yet (${mac.cores} cores)`)
      : t('Charge du Mac pas encore lue', 'Mac load not read yet'))
    : lang === 'fr'
      ? `${fmtNum(mac.busy, 'fr')} cœurs sur ${mac.cores}`
      : `${fmtNum(mac.busy, 'en')} of ${mac.cores} cores in use`
  const marginText = lang === 'fr' ? `marge ${fmtNum(mac.margin, 'fr')}` : `${fmtNum(mac.margin, 'en')} kept free`
  const diskText = mac.freeDiskBytes === null
    ? t('disque pas encore lu', 'disk not read yet')
    : lang === 'fr'
      ? `${fmtDisk(mac.freeDiskBytes, 'fr', t)} libres`
      : `${fmtDisk(mac.freeDiskBytes, 'en', t)} free`

  const readyMachines = machines.filter(m => m.state === 'ready')
  const macFull = (mac.busy !== null && mac.busy >= Math.max(0, mac.cores - mac.margin)) || mac.memory === 'critical' || mac.heat === 'critical'
  /** No room for a command that waits is not "free", even when a fraction of a core is left. */
  const macTaken = macFull || waitingJobs.some(j => j.reason === 'mac-taken' || j.reason === 'mac-busy')
  const everythingFull = waitingJobs.length > 0 && (
    waitingJobs.some(j => j.reason === 'machines-full')
    || (macFull && readyMachines.every(m => m.free <= 0))
  )
  const oldestWaiting = waitingJobs.length ? Math.min(...waitingJobs.map(j => j.since)) : null
  const lowDiskGb = mac.freeDiskBytes !== null && mac.freeDiskBytes < 20 * GB ? fmtDisk(mac.freeDiskBytes, lang, t) : null
  const nothingRunning = activeJobs.length === 0 && waitingJobs.length === 0 && outside.length === 0

  const renderConversationButton = (conversationId: string | undefined) => {
    if (!conversationId) return null
    const title = sessionTitles.get(conversationId) ?? t('Ouvrir le fil', 'Open thread')
    return (
      <button type="button" className="lm-conv-link" title={title} onClick={() => openThread(conversationId)}>
        {title}
      </button>
    )
  }

  const renderJobRow = (job: LoadJob, mode: 'active' | 'waiting') => {
    const project = baseName(job.project)
    const elapsed = fmtElapsed(job.since, now, t)
    const idleMins = Math.max(5, Math.floor((now - job.since) / 60_000))
    const canAllow = job.reason === 'project-not-allowed'

    let sub: string | null = null
    let tone: '' | 'warn' | 'danger' = ''
    if (mode === 'waiting') {
      sub = reasonText(job.reason, job, t)
      if (job.reason === 'memory' || job.reason === 'heat' || job.reason === 'disk' || job.reason === 'machines-full') tone = 'warn'
    } else if (job.state === 'unknown-end') {
      sub = t('Machine perdue : fin inconnue, pas relancé.', 'Machine lost: end unknown, not run again.')
      tone = 'warn'
    } else if (job.state === 'idle') {
      sub = t(`En cours, mais ne calcule rien depuis ${idleMins} min.`, `Running, but idle for ${idleMins} min.`)
      tone = 'warn'
    } else if (job.again) {
      const dest = placeName(job.place, machines, t)
      sub = t(`Machine perdue, relancé sur ${dest}.`, `Machine lost, run again on ${dest}.`)
    } else if (job.reason) {
      sub = reasonText(job.reason, job, t)
    }

    return (
      <li key={job.id} className="lm-row" data-job-state={job.state} data-job-reason={job.reason}>
        <div className="lm-row-main">
          <span className="lm-kind">{kindLabel(job.kind, t)}</span>
          <span className="lm-project" title={project}>{project}</span>
          {renderConversationButton(job.conversationId)}
          <span className="lm-time">{elapsed}</span>
        </div>
        {(sub || canAllow) && (
          <div className={`lm-row-sub${tone ? ` ${tone}` : ''}`}>
            {sub && <span className="lm-row-sub-text">{sub}</span>}
            {canAllow && (
              <button
                type="button"
                className="btn small"
                disabled={allowingId === job.id}
                onClick={() => allowProject(job.id)}
              >
                {allowingId === job.id ? t('Autorisation…', 'Allowing…') : t('Autoriser…', 'Allow…')}
              </button>
            )}
          </div>
        )}
      </li>
    )
  }

  const renderFinishedRow = (item: LoadFinished) => {
    const project = baseName(item.project)
    const dest = placeName(item.place, machines, t)
    const outcome = item.end === 'unseen'
      ? { text: t('Terminé', 'Finished'), cls: '' }
      : item.end === 'unknown'
        ? { text: t('Fin inconnue', 'End unknown'), cls: 'warn' }
        : item.exit === 0
          ? { text: t('Réussi', 'OK'), cls: 'ok' }
          : {
              text: item.exit !== null ? t(`Échec (${item.exit})`, `Failed (${item.exit})`) : t('Échec', 'Failed'),
              cls: 'danger'
            }
    return (
      <li key={item.id} className="lm-row" data-finished-end={item.end}>
        <div className="lm-row-main">
          <span className="lm-kind">{kindLabel(item.kind, t)}</span>
          <span className="lm-project" title={project}>{project}</span>
          {renderConversationButton(item.conversationId)}
          <span className={`lm-outcome${outcome.cls ? ` ${outcome.cls}` : ''}`}>{outcome.text}</span>
          <span className="lm-time">{fmtDuration(item.finishedAt - item.startedAt)} · {fmtElapsed(item.finishedAt, now, t)}</span>
        </div>
        <div className={`lm-row-sub${item.end === 'unknown' ? ' warn' : ''}`}>
          <span className="lm-row-sub-text">
            {item.end === 'unknown'
              ? `${dest} · ${t('Machine perdue : fin inconnue, pas relancé.', 'Machine lost: end unknown, not run again.')}`
              : item.waitedMs >= 1000
                ? `${dest} · ${t('attente', 'waited')} ${fmtDuration(item.waitedMs)}`
                : dest}
          </span>
        </div>
      </li>
    )
  }

  return (
    <div className="lm-root" data-load-state={view.status}>
      <div className="lm-summary" role="status" data-load-summary="mac">
        <span className="lm-summary-main">{`${coresText} · ${marginText} · ${diskText}`}</span>
        {mac.fast && (
          <span className="lm-summary-sub">
            {lang === 'fr'
              ? `Cœurs rapides : ${fmtNum(mac.fast.busy, 'fr')} sur ${mac.fast.cores}`
              : `Fast cores: ${fmtNum(mac.fast.busy, 'en')} of ${mac.fast.cores}`}
          </span>
        )}
      </div>

      {view.status === 'starting' && (
        <div className="lm-notice" role="status" data-load-banner="starting">
          <span className="lm-notice-text">{t('Démarrage de Load Manager…', 'Starting Load Manager…')}</span>
        </div>
      )}

      {view.status === 'stopped' && (
        <div className="lm-notice warn" role="status" data-load-banner="stopped">
          <span className="lm-notice-text">{t('File arrêtée. Les commandes tournent sur ce Mac.', 'Queue stopped. Commands run on this Mac.')}</span>
        </div>
      )}

      {view.status === 'on' && connector.state === 'none' && machines.length === 0 && (
        <div className="lm-notice" data-load-banner="unconfigured">
          <span className="lm-notice-text">
            {t('Tout tourne sur ce Mac, chacun son tour. Ajoute une machine pour aller plus vite.', 'Everything runs on this Mac, in turn. Add a machine to go faster.')}
          </span>
          <button type="button" className="btn small" onClick={openModuleSettings}>
            {t('Ajouter une machine…', 'Add a machine…')}
          </button>
        </div>
      )}

      {connector.state === 'failed' && (
        <div className="lm-notice danger" role="alert" data-load-banner="connector-failed">
          <span className="lm-notice-text">
            {connector.name
              ? t(`Le connecteur ${connector.name} ne répond pas.`, `Connector ${connector.name} failed.`)
              : t('Le connecteur des machines distantes ne répond pas.', 'The remote-machine connector failed.')}
            {connector.error ? ` ${connector.error}` : ''}
            {' '}
            {t('La suite tourne sur ce Mac.', 'Commands continue on this Mac.')}
          </span>
          <button type="button" className="btn small" onClick={openModuleSettings}>
            {t('Réglages', 'Settings')}
          </button>
        </div>
      )}

      {everythingFull && oldestWaiting !== null && (
        <div className="lm-notice warn" role="status" data-load-banner="full">
          <span className="lm-notice-text">
            {t(
              `Tout est plein. Le plus ancien attend depuis ${fmtElapsed(oldestWaiting, now, t)}.`,
              `Everything is full. The oldest has waited ${fmtElapsed(oldestWaiting, now, t)}.`
            )}
          </span>
        </div>
      )}

      {lowDiskGb && (
        <div className="lm-notice warn" role="status" data-load-banner="disk">
          <span className="lm-notice-text">
            {mac.freeDiskBytes! < 10 * GB
              ? t(`${lowDiskGb} libres sur ce Mac. Aucun build ne démarre ici.`, `${lowDiskGb} left on this Mac. No build starts here.`)
              : t(`${lowDiskGb} libres sur ce Mac. Les builds passent un par un.`, `${lowDiskGb} left on this Mac. Builds run one at a time.`)}
          </span>
        </div>
      )}

      {mac.memory === 'critical' && (
        <div className="lm-notice warn" role="status">
          <span className="lm-notice-text">{t('Mémoire saturée sur ce Mac. Rien de nouveau ne démarre ici.', 'Memory is critical on this Mac. Nothing new starts here.')}</span>
        </div>
      )}
      {mac.memory === 'warning' && (
        <div className="lm-notice" role="status">
          <span className="lm-notice-text">{t('Mémoire sous tension sur ce Mac.', 'Memory pressure is high on this Mac.')}</span>
        </div>
      )}
      {mac.heat === 'critical' && (
        <div className="lm-notice warn" role="status">
          <span className="lm-notice-text">{t('Ce Mac est trop chaud. Rien de nouveau ne démarre ici.', 'This Mac is too hot. Nothing new starts here.')}</span>
        </div>
      )}
      {mac.heat === 'serious' && (
        <div className="lm-notice warn" role="status">
          <span className="lm-notice-text">{t('Ce Mac chauffe. Une seule commande à la fois.', 'This Mac is hot. One command at a time.')}</span>
        </div>
      )}

      {spending && (
        <div className="lm-summary-sub" data-load-spending="">
          {[
            spending.perHour !== null ? `${fmtRate(spending.perHour, lang)} ${spending.unit}/h` : null,
            spending.left !== null ? t(`Reste : ${fmtNum(spending.left, 'fr')} ${spending.unit}`, `${fmtNum(spending.left, 'en')} ${spending.unit} left`) : null
          ].filter(Boolean).join(' · ')}
        </div>
      )}

      {allowError && <p className="module-error" role="alert">{allowError}</p>}

      <section className="lm-section" data-place="mac">
        <div className="lm-section-head">
          <h3 className="lm-section-title">{t('Ce Mac', 'This Mac')}</h3>
          <span className="lm-section-meta">
            {macJobs.length ? `${macJobs.length} ${t('en cours', 'running')}` : macTaken ? t('Occupé par autre chose', 'Busy with something else') : t('Libre', 'Free')}
          </span>
        </div>
        {macJobs.length > 0 ? (
          <ul className="lm-list lm-list-scroll">{macJobs.map(j => renderJobRow(j, 'active'))}</ul>
        ) : (
          <p className="lm-empty">{t('Rien en cours.', 'Nothing running.')}</p>
        )}
      </section>

      {machines.map(machine => {
        const place: LoadPlace = `machine:${machine.id}`
        const mJobs = activeJobs.filter(j => j.place === place)
        const used = Math.max(0, machine.places - machine.free)
        const isSilent = machine.state === 'silent'
        const meta = machine.state === 'ready'
          ? [
              t(`${used} sur ${machine.places} places`, `${used} of ${machine.places} slots`),
              machine.perHour !== undefined ? `${fmtRate(machine.perHour, lang)}/h` : null
            ].filter(Boolean).join(' · ')
          : machine.state === 'starting'
            ? t('Démarrage…', 'Starting…')
            : machine.state === 'silent'
              ? t('Ne répond pas', 'Not answering')
              : t('Indisponible', 'Gone')
        return (
          <section key={machine.id} className={`lm-section${isSilent ? ' warn' : ''}`} data-place={place} data-machine-state={machine.state}>
            <div className="lm-section-head">
              <h3 className="lm-section-title" title={machine.name}>{machine.name}</h3>
              <span className={`lm-section-meta${isSilent ? ' warn' : machine.state === 'gone' ? ' danger' : ''}`}>{meta}</span>
            </div>
            {isSilent && (
              <p className="lm-row-sub warn">
                <span className="lm-row-sub-text">
                  {machine.perHour !== undefined
                    ? t(
                        `${machine.name} ne répond pas. Toujours facturée : ${fmtRate(machine.perHour, 'fr')} par heure.`,
                        `${machine.name} is not answering. Still billed: ${fmtRate(machine.perHour, 'en')} an hour.`
                      )
                    : t(`${machine.name} ne répond pas.`, `${machine.name} is not answering.`)}
                </span>
              </p>
            )}
            {machine.state === 'gone' && (
              <p className="lm-empty">{t(`${machine.name} n’est plus disponible.`, `${machine.name} is no longer available.`)}</p>
            )}
            {mJobs.length > 0 ? (
              <ul className="lm-list lm-list-scroll">{mJobs.map(j => renderJobRow(j, 'active'))}</ul>
            ) : (
              machine.state === 'ready' && <p className="lm-empty">{t('Rien en cours.', 'Nothing running.')}</p>
            )}
          </section>
        )
      })}

      {orphanJobs.length > 0 && (
        <section className="lm-section warn" data-place="lost">
          <div className="lm-section-head">
            <h3 className="lm-section-title">{t('Machine perdue', 'Lost machine')}</h3>
            <span className="lm-section-meta warn">{orphanJobs.length}</span>
          </div>
          <ul className="lm-list lm-list-scroll">{orphanJobs.map(j => renderJobRow(j, 'active'))}</ul>
        </section>
      )}

      {waitingJobs.length > 0 && (
        <section className="lm-section" data-section="waiting">
          <div className="lm-section-head">
            <h3 className="lm-section-title">{t('En attente', 'Waiting')}</h3>
            <span className="lm-section-meta">{waitingJobs.length}</span>
          </div>
          <ul className="lm-list lm-list-scroll">{waitingJobs.map(j => renderJobRow(j, 'waiting'))}</ul>
        </section>
      )}

      {outside.length > 0 && (
        <section className="lm-section" data-section="outside">
          <div className="lm-section-head">
            <h3 className="lm-section-title">{t('Hors file', 'Outside the queue')}</h3>
            <span className="lm-section-meta">{outside.length}</span>
          </div>
          <ul className="lm-list lm-list-scroll">
            {outside.map((item, idx) => (
              <li key={`${item.name}-${idx}`} className="lm-row">
                <div className="lm-row-main">
                  <span className="lm-kind">
                    {item.slowed
                      ? t('Ralenti pour garder de la marge', 'Slowed to keep some room')
                      : item.system
                        ? t('Système ou autre app', 'System or other app')
                        : t('Lancé hors file', 'Started outside the queue')}
                  </span>
                  <span className="lm-project" title={item.name}>{item.name}</span>
                  {renderConversationButton(item.conversationId)}
                  <span className="lm-time">
                    {lang === 'fr' ? `${fmtNum(item.cores, 'fr')} cœurs` : `${fmtNum(item.cores, 'en')} cores`}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {nothingRunning && machines.length === 0 && view.status === 'on' && connector.state === 'ok' && (
        <p className="lm-empty" data-load-empty="all">{t('Rien en cours.', 'Nothing running.')}</p>
      )}

      <div className="lm-conversations" data-section="conversations">
        {conversationsLine(conversations, t)}
      </div>

      {cleaner && (
        <section className={`lm-section${cleaner.state === 'failed' ? ' warn' : ''}`} data-section="cleaned" data-cleaner-state={cleaner.state}>
          <div className="lm-section-head">
            <h3 className="lm-section-title">{t('Nettoyage', 'Cleaning')}</h3>
            <span className={`lm-section-meta${cleaner.state === 'failed' ? ' warn' : ''}`}>
              {cleaner.state === 'never'
                ? t('Pas encore lancé', 'Not run yet')
                : cleaner.at !== null
                  ? fmtClock(cleaner.at, lang)
                  : t('Pas encore lu', 'Not read yet')}
            </span>
          </div>
          {cleaner.state === 'never' && (
            <p className="lm-empty">{t('Pas encore lancé.', 'Not run yet.')}</p>
          )}
          {cleaner.state === 'failed' && (
            <p className="lm-row-sub warn">
              <span className="lm-row-sub-text">
                {cleaner.at !== null
                  ? t(`Le nettoyage a échoué à ${fmtClock(cleaner.at, 'fr')}.`, `Cleaning failed at ${fmtClock(cleaner.at, 'en')}.`)
                  : t('Le dernier nettoyage a échoué.', 'The last cleanup failed.')}
              </span>
            </p>
          )}
          {cleaned.length > 0 ? (
            <ul className="lm-list">
              {cleaned.slice(0, 10).map((item, idx) => (
                <li key={`${item.at}-${idx}`} className="lm-row" data-cleaned-what={item.what}>
                  <div className="lm-row-main">
                    <span className="lm-kind">{cleanedKindLabel(item.what, t)}</span>
                    <span className="lm-project" title={item.name}>{item.name}</span>
                    {item.detail && <span className="lm-project" title={item.detail}>{item.detail}</span>}
                    <span className="lm-time">{fmtElapsed(item.at, now, t)}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            cleaner.state === 'ok' && <p className="lm-empty">{t('Rien à nettoyer.', 'Nothing to clean.')}</p>
          )}
        </section>
      )}

      {recentFinished.length > 0 && (
        <section className="lm-section" data-section="finished">
          <div className="lm-section-head">
            <h3 className="lm-section-title">{t('Terminées', 'Finished')}</h3>
            <span className="lm-section-meta">{recentFinished.length}</span>
          </div>
          <ul className="lm-list">{recentFinished.map(renderFinishedRow)}</ul>
        </section>
      )}
    </div>
  )
}

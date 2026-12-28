import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ConversationTurn } from '../../../shared/process'
import { trafficMessage, trafficRuns, turnActions, type TrafficRun } from '../../../shared/traffic'
import type { TrafficMessage } from '../../../shared/userMessage'
import { useI18n } from '../i18n'
import { prettyModel } from '../util'
import { ConversationLink, ConversationText } from './ConversationLink'
import { IconChat, IconChevron, IconExternal, IconRepeat } from './icons'
import './traffic.css'

const LONG_BODY_LINES = 12

function Work({ actions, errors, title }: { actions: number; errors: number; title?: string }) {
  const { t } = useI18n()
  if (!actions) return null
  return (
    <span className="traffic-work" title={title}>
      · {actions} {actions > 1 ? t('actions', 'actions') : t('action', 'action')}
      {errors > 0 && <> · <span className="process-errors">{errors} {errors > 1 ? t('erreurs', 'errors') : t('erreur', 'error')}</span></>}
    </span>
  )
}

/** The words for a message with no sender to name. */
const NAMES: Record<'mission' | NonNullable<TrafficMessage['reason']> | 'context', [string, string]> = {
  mission: ['Mission', 'Mission'],
  interrupted: ['Reprise du travail interrompu', 'Resuming interrupted work'],
  quota: ['Reprise après la limite du compte', 'Resuming after the account limit'],
  launch: ['Relance à l’ouverture d’Apex', 'Restart when Apex opened'],
  login: ['Identifiant enregistré, reprise', 'Login saved, resuming'],
  context: ['Contexte repris', 'Context carried over']
}

/**
 * A message nobody typed (another conversation, a routine, a mission, a resume) on one muted line. `work` is its finished turn,
 * summed up at the end of the line; `delivery` says that it is still waiting. The body stays in the DOM for the search.
 */
export function TrafficLine({ id, message, work, delivery, searchHighlight = false, onInspect, onOpenChange }: {
  id: string
  message: TrafficMessage
  work?: ConversationTurn
  delivery?: ReactNode
  searchHighlight?: boolean
  onInspect?: () => void
  onOpenChange?: (id: string, open: boolean) => void
}) {
  const { t, language } = useI18n()
  const [open, setOpen] = useState(message.attention)
  const change = (next: boolean) => {
    if (next) onInspect?.()
    setOpen(next)
    onOpenChange?.(id, next)
  }
  useEffect(() => {
    if (!searchHighlight) return
    setOpen(true)
    onOpenChange?.(id, true)
  }, [searchHighlight])
  const Icon = message.kind === 'routine' || message.kind === 'resume' ? IconRepeat : IconChat
  const kind = message.kind === 'conversation' ? t('De', 'From') : message.kind === 'routine' ? 'Routine' : message.kind === 'agent-chat' ? 'Agent Chat' : ''
  const title = message.title || (message.kind === 'mission' || message.kind === 'context' ? t(...NAMES[message.kind]) : t(...NAMES[message.reason ?? 'interrupted']))
  const tokens = work?.usage?.output
  const detail = work && [
    ...(work.models?.models ?? []).map(model => prettyModel(model.split('/').at(-1)!)),
    ...(tokens ? [`${work.usage!.partial ? '≥ ' : ''}${tokens.toLocaleString(language)} tokens`] : [])
  ].join(' · ')
  return (
    <div className={`traffic${open ? ' open' : ''}`} data-user-message-kind={message.kind}>
      <div className="traffic-line">
        <button type="button" className="traffic-toggle" aria-expanded={open} onClick={() => change(!open)}>
          <IconChevron className="chev" width={12} height={12} aria-hidden="true" />
          <Icon className="traffic-icon" width={12} height={12} aria-hidden="true" />
          {kind && <span className={`traffic-kind${message.kind === 'conversation' ? ' visually-hidden' : ''}`}>{kind}</span>}
          <span className={`traffic-title${message.title ? '' : ' unnamed'}`} title={title}>{title}</span>
          <span className="traffic-preview">{open ? '' : message.preview}</span>
          {work && <Work {...turnActions(work)} title={detail || undefined} />}
        </button>
        {message.sourceUrl && (
          <span className="traffic-open">
            <ConversationLink url={message.sourceUrl}>
              <span>{t('Ouvrir', 'Open')}</span>
              <IconExternal width={11} height={11} aria-hidden="true" />
            </ConversationLink>
          </span>
        )}
        {delivery}
      </div>
      {message.body && (
        <div className="traffic-body" hidden={!open}>
          <ConversationText text={message.body} />
          {message.lineCount >= LONG_BODY_LINES && (
            <button type="button" className="traffic-less" onClick={() => change(false)}>
              <IconChevron width={11} height={11} aria-hidden="true" />
              <span>{t('Réduire', 'Collapse')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

interface RunLineProps { run: TrafficRun; open: boolean; onToggle: (run: TrafficRun, open: boolean) => void }
/** Runs are rebuilt on every update of the thread: an equal one is not drawn again. */
const sameRun = (a: RunLineProps, b: RunLineProps) => a.open === b.open && a.onToggle === b.onToggle
  && a.run.actions === b.run.actions && a.run.errors === b.run.errors && a.run.ids.join() === b.run.ids.join()

/** The line that stands for a run of messages and of the work they started. */
const TrafficRunLine = memo(function TrafficRunLine({ run, open, onToggle }: RunLineProps) {
  const { t } = useI18n()
  const count = run.ids.length
  return (
    <div className={`traffic traffic-run${open ? ' open' : ''}`} data-run-id={run.ids[0]}>
      <button type="button" className="traffic-toggle" aria-expanded={open} title={run.senders.join('\n')} onClick={() => onToggle(run, !open)}>
        <IconChevron className="chev" width={12} height={12} aria-hidden="true" />
        <IconChat className="traffic-icon" width={12} height={12} aria-hidden="true" />
        <span className="traffic-title">{run.relayed
          ? t(`${count} messages d’autres conversations`, `${count} messages from other conversations`)
          : t(`${count} messages automatiques`, `${count} automatic messages`)}</span>
        <Work actions={run.actions} errors={run.errors} />
      </button>
    </div>
  )
}, sameRun)

/**
 * What of the traffic is on screen: the runs folded into one line, and what the reader opened, which is never folded away
 * from under them. Display state only, for the time the conversation is shown. A run that began before `firstDrawn`, the
 * oldest turn on screen, has its line there. Opening it asks for all of it: `onReveal`, with its first message.
 */
export function useTraffic(turns: readonly ConversationTurn[], backgroundTurn: string | undefined, highlightId: string | undefined, onInspect: () => void, onReveal: (first: string) => void, firstDrawn?: string) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set())
  const markOpen = useCallback((key: string, open: boolean) => setOpened(prev => {
    if (prev.has(key) === open) return prev
    const next = new Set(prev)
    if (open) next.add(key); else next.delete(key)
    return next
  }), [])
  const runs = useMemo(() => trafficRuns(turns, turn => turn.active || turn.id === backgroundTurn), [turns, backgroundTurn])
  // Any member can hold its run open: a run grows at both ends, with new messages and with earlier history.
  const runOpen = (run: TrafficRun) => run.ids.some(id => opened.has(`run:${id}`))
  const toggleRun = useCallback((run: TrafficRun, open: boolean) => {
    onInspect()
    if (open) { onReveal(run.ids[0]); markOpen(`run:${run.ids[0]}`, true) }
    else for (const id of run.ids) markOpen(`run:${id}`, false)
  }, [markOpen, onInspect, onReveal])
  const folded = (id: string) => {
    const run = runs.get(id)
    return !!run && !runOpen(run) && !opened.has(id) && highlightId !== id
  }
  const className = (id: string) => [highlightId === id && 'search-message-highlight', runs.has(id) && 'in-run'].filter(Boolean).join(' ') || undefined
  const startsRun = (id: string) => runs.has(id) && (id === firstDrawn || runs.get(id)!.ids[0] === id)
  return {
    markOpen,
    folded,
    className,
    runLine: (id: string) => startsRun(id) && <TrafficRunLine run={runs.get(id)!} open={runOpen(runs.get(id)!)} onToggle={toggleRun} />,
    view: (turn: ConversationTurn) => {
      const quiet = !!trafficMessage(turn.user), processKey = `process:${turn.id}`
      const showProcess = !quiet || turn.active || turn.id === backgroundTurn || opened.has(turn.id) || opened.has(processKey)
        || (!!highlightId && turn.process.some(item => item.id === highlightId))
      const hidden = quiet && !showProcess && folded(turn.id)
      return { quiet, processKey, showProcess, folded: hidden, empty: hidden && !startsRun(turn.id) && turn.messages.every(item => folded(item.id)) }
    }
  }
}

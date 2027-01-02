import { useState } from 'react'
import { isGuardedTool } from '../../../shared/guard'
import { isGrokProvider } from '../../../shared/grok'
import { hideVaultPassword } from '../../../shared/passwordVault'
import type { PermissionRequest } from '../../../shared/types'
import { useI18n } from '../i18n'
import { respond } from '../store'
import { toolSummary } from './Items'
import { Markdown } from './Markdown'

interface Question { question: string; header?: string; multiSelect?: boolean; options?: { label: string; description?: string }[] }
const QUESTION_PROVIDER: Record<string, string> = { experiential: 'Experiential', abliteration: 'Abliteration', codex: 'Codex', grok: 'Grok', 'grok-api': 'Grok API' }

function QuestionCard({ sessionId, req }: { sessionId: string; req: PermissionRequest }) {
  const { t } = useI18n()
  const questions = (Array.isArray(req.input.questions) ? req.input.questions : []) as Question[]
  const [picked, setPicked] = useState<Record<string, string[]>>({})
  const [other, setOther] = useState<Record<string, string>>({})
  const answered = questions.every(q => (picked[q.question]?.length ?? 0) > 0 || (other[q.question] ?? '').trim())

  const toggle = (q: Question, label: string) => {
    setPicked(p => {
      const cur = p[q.question] ?? []
      return { ...p, [q.question]: q.multiSelect ? (cur.includes(label) ? cur.filter(x => x !== label) : [...cur, label]) : [label] }
    })
    if (!q.multiSelect) setOther(o => ({ ...o, [q.question]: '' }))
  }

  const submit = () => {
    const answers = Object.fromEntries(questions.map(q => {
      const free = (other[q.question] ?? '').trim(), labels = picked[q.question] ?? []
      return [q.question, free ? (labels.length && q.multiSelect ? [...labels, free].join(', ') : free) : labels.join(', ')]
    }))
    void respond(sessionId, req.requestId, { behavior: 'allow', updatedInput: { ...req.input, questions: req.input.questions, answers } })
  }

  return (
    <div className="card question">
      <div className="card-title">{QUESTION_PROVIDER[req.provider ?? ''] ?? 'Claude'} {questions.length > 1 ? t('te pose des questions', 'has some questions') : t('te pose une question', 'has a question')}</div>
      {questions.map(q => (
        <div className="q" key={q.question}>
          {q.header && <div className="q-header">{q.header}</div>}
          <div className="q-text">{q.question}</div>
          <div className="q-options">
            {(q.options ?? []).map(o => (
              <button type="button" key={o.label} className={`q-option${picked[q.question]?.includes(o.label) ? ' on' : ''}`} onClick={() => toggle(q, o.label)}>
                <span className="q-option-label">{o.label}</span>
                {o.description && <span className="q-option-desc">{o.description}</span>}
              </button>
            ))}
            <input className="q-other" placeholder={t('Autre réponse…')} value={other[q.question] ?? ''} onChange={e => {
              const v = e.target.value
              setOther(o => ({ ...o, [q.question]: v }))
              if (v && !q.multiSelect) setPicked(p => ({ ...p, [q.question]: [] }))
            }} />
          </div>
        </div>
      ))}
      <div className="card-actions">
        <button type="button" className="btn" onClick={() => void respond(sessionId, req.requestId, { behavior: 'deny', message: 'L’utilisateur a préféré ne pas répondre à ces questions.' })}>{t('Ignorer')}</button>
        <button type="button" className="btn primary" data-jarvis="never" disabled={!answered} onClick={submit}>{t('Répondre')}</button>
      </div>
    </div>
  )
}

function PlanCard({ sessionId, req }: { sessionId: string; req: PermissionRequest }) {
  const { t } = useI18n()
  const plan = typeof req.input.plan === 'string' ? req.input.plan : ''
  const [note, setNote] = useState('')
  return (
    <div className="card plan">
      <div className="card-title">{t('Plan proposé')}</div>
      {plan && <div className="plan-body"><Markdown text={plan} /></div>}
      <input className="q-other" placeholder={t('Remarque pour continuer à planifier (facultatif)…')} value={note} onChange={e => setNote(e.target.value)} />
      <div className="card-actions">
        <button type="button" className="btn" onClick={() => void respond(sessionId, req.requestId, { behavior: 'deny', message: note.trim() || 'Continue à planifier : l’utilisateur n’a pas encore approuvé ce plan.' })}>{t('Continuer à planifier')}</button>
        <button type="button" className="btn primary" data-jarvis="never" onClick={() => void respond(sessionId, req.requestId, { behavior: 'allow' })}>{t('Approuver le plan')}</button>
      </div>
    </div>
  )
}

export function PermissionCard({ sessionId, req }: { sessionId: string; req: PermissionRequest }) {
  const { t } = useI18n()
  if ((req.provider === 'antigravity' || isGrokProvider(req.provider)) && req.options?.length) {
    const detailsJson = req.input.details !== undefined ? (JSON.stringify(req.input.details, null, 2) ?? '').slice(0, 8000) : ''
    const detailsLines = detailsJson ? detailsJson.split('\n').length : 0
    const isGrok = isGrokProvider(req.provider)
    return (
      <div className="card permission" data-jarvis="never">
        <div className="card-title">{isGrok ? t('Demande Grok', 'Grok request') : t('Demande Antigravity', 'Antigravity request')}</div>
        {req.description && <div className="card-desc">{req.description}</div>}
        {detailsJson && (detailsLines > 6
          ? <details className="permission-details"><summary>{t(`Voir les détails (${detailsLines} lignes)`, `Show details (${detailsLines} lines)`)}</summary><pre className="tool-pre">{detailsJson}</pre></details>
          : <pre className="tool-pre">{detailsJson}</pre>)}
        <div className="card-actions">
          {req.options.map(option => (
            <button key={option.id} type="button" className={option.kind === 'allow_once' ? 'btn primary' : 'btn'}
              onClick={e => { if (e.nativeEvent.isTrusted) void respond(sessionId, req.requestId, { behavior: 'allow', updatedInput: { optionId: option.id } }) }}>
              {option.label}
            </button>
          ))}
        </div>
      </div>
    )
  }
  if (req.toolName === 'AskUserQuestion') return <QuestionCard sessionId={sessionId} req={req} />
  if (req.toolName === 'ExitPlanMode') return <PlanCard sessionId={sessionId} req={req} />

  const { label, detail } = toolSummary(req.toolName, req.input)
  const command = req.toolName === 'Bash' && typeof req.input.command === 'string' ? req.input.command : null
  const guarded = isGuardedTool(req.toolName)
  const canRemember = !guarded && (req.suggestions ?? []).some(s => (s as Record<string, unknown>)?.type === 'addRules')
  return (
    <div className={`card permission${guarded ? ' guarded' : ''}`}>
      <div className="card-title">
        {t('Autoriser')} : {t(label)}
        <span className="muted"> · {req.toolName.replace(/^mcp__claude_ai_/, '').replace(/__/, ' · ')}</span>
      </div>
      {guarded && <div className="card-desc">{t('Action sensible d’un connecteur : Apex la soumet toujours à ton accord. Vérifie le contenu ci-dessous.', 'Sensitive connector action: Apex asks for your approval. Review the details below.')}</div>}
      {req.description && <div className="card-desc">{req.description}</div>}
      {guarded ? <pre className="tool-pre">{JSON.stringify(hideVaultPassword(req.input), null, 2).slice(0, 4000)}</pre>
        : command ? <pre className="tool-pre">{command}</pre>
          : detail ? <div className="card-detail">{detail}</div>
            : <pre className="tool-pre">{JSON.stringify(hideVaultPassword(req.input), null, 2).slice(0, 2000)}</pre>}
      <div className="card-actions">
        <button type="button" className="btn" onClick={() => void respond(sessionId, req.requestId, { behavior: 'deny' })}>{t('Refuser')}</button>
        {canRemember && (
          <button type="button" className="btn" data-jarvis="never" onClick={() => void respond(sessionId, req.requestId, { behavior: 'allow', remember: true })}
            title={t('Ne plus demander pour ce type d’action dans ce projet', 'Do not ask again for this action type in this project')}>
            {t('Toujours autoriser')}
          </button>
        )}
        <button type="button" className="btn primary" data-jarvis="never" onClick={() => void respond(sessionId, req.requestId, { behavior: 'allow' })}>{t('Autoriser')}</button>
      </div>
    </div>
  )
}

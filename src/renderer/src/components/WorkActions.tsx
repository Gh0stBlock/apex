import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { Account } from '../../../shared/types'
import { isApiAccount, providerOf } from '../../../shared/types'
import type { CloudReceipt, ComparisonSide, ReviewResult, WorkAction } from '../../../shared/workbench'
import { textDrafts } from '../composerDrafts'
import { api, select, toast, useApp } from '../store'
import { useI18n } from '../i18n'
import { Markdown } from './Markdown'
import { MediaPreview } from './MediaPreview'
import { IconChart, IconChat, IconGlobe, IconSliders, IconX } from './icons'
import './workbench.css'

export interface WorkRequest {
  action?: WorkAction
  quote?: string
  message?: string
}
type Mark = { caught?: boolean; falseAlarms?: number }
interface Saved {
  first?: string
  second?: string
  text?: string
  environment?: string
  key?: string
  previous?: { account: string; found: number; scored: number; falseAlarms?: number; seconds: number }
  quote?: string
  answer?: string
  head?: string
  sides?: ComparisonSide[]
  cloud?: CloudReceipt
  cases?: { pr: string; expected: string }[]
  policy?: string
  results?: ReviewResult[]
  marks?: Record<string, Mark>
}
const pending = new Set<string>(),
  listeners = new Set<() => void>()
const subscribe = (cb: () => void) => {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}
function changed() {
  for (const cb of listeners) cb()
}
const memo = new Map<string, Saved>()
const blank: Saved = {}
function read(key: string): Saved {
  if (!memo.has(key)) {
    try {
      memo.set(key, JSON.parse(localStorage.getItem(key) ?? 'null') ?? blank)
    } catch {
      memo.set(key, blank)
    }
  }
  return memo.get(key)!
}
function save(key: string, next: Saved) {
  memo.set(key, next)
  try {
    localStorage.setItem(key, JSON.stringify(next))
  } catch {
    toast('Could not save this result on disk.')
  }
  changed()
}
const titles = {
  opinion: ['Deuxième avis', 'Second opinion'],
  compare: ['Comparer deux variantes', 'Compare two variants'],
  replay: ['Rejouer une revue', 'Replay a review'],
  cloud: ['Lancer dans le cloud', 'Run in the cloud']
} as const
const descriptions = {
  opinion: ['Vérifier une réponse avec un autre modèle.', 'Check a reply with another model.'],
  compare: [
    'Deux comptes, deux worktrees, un même commit.',
    'Two accounts and isolated worktrees from one commit.'
  ],
  replay: [
    'Tester les règles de revue sur des PR déjà fusionnées.',
    'Test review rules on previously merged pull requests.'
  ],
  cloud: ['Confier une tâche à Codex Cloud.', 'Send a task to Codex Cloud.']
} as const
const glyphs = { opinion: IconChat, compare: IconSliders, replay: IconChart, cloud: IconGlobe }
const actions: WorkAction[] = ['opinion', 'compare', 'replay', 'cloud']
export function WorkActions({
  session,
  request,
  close
}: {
  session: string
  request: WorkRequest
  close: () => void
}) {
  const { t } = useI18n(),
    dialog = useRef<HTMLDialogElement>(null)
  const [action, setAction] = useState(request.action)
  useEffect(() => {
    const el = dialog.current
    const trigger = document.activeElement as HTMLElement | null
    el?.showModal()
    return () => {
      if (el?.open) el.close?.()
      trigger?.focus?.({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    const target = dialog.current?.querySelector<HTMLElement>(
      action ? '.work-field textarea:not(.work-quote):enabled, .work-field input:enabled' : '.work-menu > button'
    )
    target?.focus({preventScroll:true})
  }, [action])
  return (
    <dialog
      ref={dialog}
      className={'work-dialog ' + (action === 'compare' ? 'work-wide' : '')}
      aria-labelledby="work-title"
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      onClick={(e) => {
        if (e.target === dialog.current) {
          const r = e.currentTarget.getBoundingClientRect()
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close()
        }
      }}
    >
      <header>
        {action && (
          <button
            className="work-back"
            type="button"
            aria-label={t('Retour', 'Back')}
            onClick={() => setAction(undefined)}
          >
            ‹
          </button>
        )}
        <h2 id="work-title">
          {action ? t(titles[action][0], titles[action][1]) : t('Actions du fil', 'Conversation actions')}
        </h2>
        <button className="icon-button" aria-label={t('Fermer', 'Close')} onClick={close}>
          <IconX width={16} height={16} />
        </button>
      </header>
      {action ? (
        <WorkForm key={action} mode={action} session={session} request={request} close={close} />
      ) : (
        <div className="work-menu">
          {actions.map((id) => {
            const Glyph = glyphs[id]
            return (
              <button key={id} onClick={() => setAction(id)}>
                <Glyph width={17} height={17} />
                <span>
                  <strong>{t(titles[id][0], titles[id][1])}</strong>
                  <small>{t(descriptions[id][0], descriptions[id][1])}</small>
                </span>
                <i aria-hidden="true">›</i>
              </button>
            )
          })}
        </div>
      )}
    </dialog>
  )
}
function AccountField({
  label,
  items,
  value,
  change,
  disabled
}: {
  label: string
  items: Account[]
  value: string
  change: (id: string) => void
  disabled: boolean
}) {
  const { t } = useI18n()
  return (
    <label className="work-field">
      {label}
      <select value={value} onChange={(e) => change(e.target.value)} disabled={disabled || !items.length}>
        {value && !items.some((a) => a.id === value) && (
          <option value={value} disabled>
            {t('Compte déconnecté', 'Disconnected account')}
          </option>
        )}
        {!items.length && <option value="">{t('Aucun compte disponible', 'No available account')}</option>}
        {items.map((a) => {
          const p = providerOf(a)
          const provider = p === 'antigravity' ? 'Gemini' : p === 'codex' ? 'Codex' : p === 'grok' || p === 'grok-api' ? 'Grok' : 'Claude'
          return <option key={a.id} value={a.id}>{a.label.toLowerCase() === provider.toLowerCase() ? a.label : a.label + ' · ' + provider}</option>
        })}
      </select>
    </label>
  )
}
function Variant({ side, index, close }: { side: ComparisonSide; index: number; close: () => void }) {
  const { t } = useI18n(),
    child = useApp((s) => s.sessions.find((c) => c.id === side.id)),
    account = useApp((s) => s.accounts.find((a) => a.id === side.accountId))
  const [preview, setPreview] = useState('')
  useEffect(() => {
    if (!side.id || !child) return
    let active = true
    const path = side.previewPath ?? child.cwd + '/apex-variant-preview.png'
    let timer: number | undefined
    const load = () => {
      void api
        .mediaPreview(path)
        .then((media) => {
          if (active && media.kind === 'image') setPreview(path)
        })
        .catch(() => {
          if (active && child.status !== 'idle') timer = window.setTimeout(load, 8000)
        })
    }
    load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [side.id, child?.cwd, child?.status])
  return (
    <section className="work-variant">
      <div>
        <strong>
          {index ? 'B' : 'A'} · {account?.label}
        </strong>
        <small>
          {side.state === 'unconfirmed'
            ? t('Envoi à vérifier', 'Check delivery')
            : child?.status === 'running'
              ? t('En cours', 'Running')
              : side.state === 'queued' && !child
                ? t('En attente d’une place', 'Waiting for a slot')
                : undefined}
        </small>
      </div>
      {preview ? (
        <MediaPreview target={preview} />
      ) : (
        <p className="work-hint">
          {side.error ||
            t(
              'La capture apparaîtra ici dès qu’elle sera disponible.',
              'The preview will appear here when available.'
            )}
        </p>
      )}
      {side.id && (
        <button
          className="btn small"
          onClick={() => {
            close()
            void select(side.id!)
          }}
        >
          {t('Poursuivre', 'Continue')} {index ? 'B' : 'A'} ↗
        </button>
      )}
    </section>
  )
}
function WorkForm({
  session,
  mode,
  request,
  close
}: {
  session: string
  mode: WorkAction
  request: WorkRequest
  close: () => void
}) {
  const { t } = useI18n(),
    accounts = useApp((s) => s.accounts),
    current = useApp((s) => s.sessions.find((c) => c.id === session)?.accountId)
  const key =
    'apex.work.v1.' + session + '.' + mode + (mode === 'opinion' ? '.' + (request.message ?? 'general') : '')
  const data = useSyncExternalStore(subscribe, () => read(key))
  const busy = useSyncExternalStore(subscribe, () => pending.has(key))
  const patch = (delta: Partial<Saved>) => save(key, { ...read(key), ...delta })
  const [error, setError] = useState(''),
    [loadingRules, setLoadingRules] = useState(false),
    [capability, setCapability] = useState<boolean>()
  useEffect(() => {
    if (mode !== 'cloud') return
    let live = true
    void api
      .workCloudReady()
      .then((v) => {
        if (live) setCapability(v)
      })
      .catch((e) => {
        if (live) setError(e.message)
      })
    return () => {
      live = false
    }
  }, [mode])
  useEffect(() => {
    if (
      mode !== 'cloud' ||
      !data.key ||
      (data.cloud && ['completed', 'failed', 'unconfirmed'].includes(data.cloud.state))
    )
      return
    let live = true,
      timer: number | undefined
    const load = () => {
      void api
        .workCloudStatus(session, data.key!)
        .then((result) => {
          if (!live) return
          if (result) patch({ cloud: result })
          if (result && ['submitting', 'running'].includes(result.state))
            timer = window.setTimeout(load, 2200)
        })
        .catch((e) => {
          if (live) setError(e.message)
        })
    }
    load()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [data.key, mode, session, data.cloud?.state])
  const choices = accounts.filter(
    (a) =>
      a.loggedIn &&
      !isApiAccount(a) &&
      (mode === 'cloud' ? providerOf(a) === 'codex' : mode === 'compare' || providerOf(a) !== 'antigravity')
  )
  const first =
    data.first ??
    (mode === 'opinion'
      ? choices.find((a) => a.id !== current)?.id
      : choices.find((a) => a.id === current)?.id) ??
    choices[0]?.id ??
    ''
  const second =
    data.second ??
    choices.find((a) => a.id !== first && providerOf(a) !== providerOf(choices.find((b) => b.id === first)))
      ?.id ??
    choices.find((a) => a.id !== first)?.id ??
    ''
  useEffect(() => {
    if (mode === 'opinion' && request.quote && request.quote !== read(key).quote)
      patch({ quote: request.quote, answer: undefined })
  }, [key, mode, request.quote])
  const question = data.text ?? '',
    quote = data.quote ?? request.quote ?? ''
  const cases = data.cases ?? [{ pr: '', expected: '' }],
    results = data.results ?? []
  const rubric =
    data.policy ??
    t(
      'Cherche les régressions introduites par ce diff. Pour chaque anomalie, indique le scénario, le fichier et la ligne.',
      'Find regressions introduced by this diff. For each finding, give the triggering scenario, file and line.'
    )
  const locked =
    busy ||
    loadingRules ||
    !!(
      (mode === 'compare' && data.sides) ||
      (mode === 'cloud' && data.cloud) ||
      (mode === 'replay' && results.length)
    )
  const activeFirst = choices.some((a) => a.id === first)
  const valid =
    activeFirst &&
    (mode === 'replay'
      ? !!rubric.trim() &&
        cases.every((c) => /^[1-9]\d{0,7}$/.test(c.pr) && c.expected.trim()) &&
        new Set(cases.map((c) => c.pr)).size === cases.length
      : mode === 'opinion'
        ? !!quote.trim() && !!question.trim()
        : !!question.trim() &&
          (mode === 'cloud' ? capability === true : choices.some((a) => a.id === second && a.id !== first)))
  const run = async () => {
    if (!valid || pending.has(key)) return
    pending.add(key)
    changed()
    setError('')
    try {
      const requestId = data.key ?? crypto.randomUUID()
      patch({
        key: requestId,
        first,
        ...(mode === 'compare' ? { second } : {}),
        ...(mode === 'opinion' ? { quote } : {})
      })
      if (mode === 'opinion') patch({ answer: await api.workOpinion(session, first, quote, question) })
      if (mode === 'compare') patch(await api.workCompare(session, requestId, [first, second], question))
      if (mode === 'replay') {
        const done = [...results]
        for (const entry of cases.slice(done.length)) {
          done.push(
            await api.workReplay(session, first, { pr: Number(entry.pr), expected: entry.expected }, rubric)
          )
          const newest = done[done.length - 1]
          patch({
            results: [...done],
            policy: rubric,
            marks: { ...read(key).marks, [newest.pr]: newest.suggested ?? {} }
          })
        }
      }
      if (mode === 'cloud')
        patch({ cloud: await api.workCloud(session, requestId, first, question, data.environment ?? '') })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      pending.delete(key)
      changed()
    }
  }
  const both = mode === 'compare',
    noCloud = mode === 'cloud' && capability === false
  let output: ReactNode
  if (mode === 'opinion' && data.answer)
    output = (
      <section className="work-answer">
        <Markdown text={data.answer} />
        <button
          className="btn small"
          onClick={() => {
            textDrafts.edit(session, [textDrafts.get(session).text, data.answer].filter(Boolean).join('\n\n'))
            close()
          }}
        >
          {t('Insérer dans le fil', 'Insert into conversation')}
        </button>
      </section>
    )
  if (both && data.sides)
    output = (
      <div className="work-pair">
        {data.sides.map((s, i) => (
          <Variant key={i} side={s} index={i} close={close} />
        ))}
      </div>
    )
  if (mode === 'cloud' && data.cloud) {
    const labels = {
      submitting: t('Envoi en cours', 'Submitting'),
      running: t('Tâche cloud en cours', 'Cloud task running'),
      completed: t('Terminée', 'Completed'),
      unconfirmed: t('État à vérifier dans Codex Cloud', 'Check status in Codex Cloud'),
      failed: t('Échec du lancement', 'Launch failed')
    }
    output = (
      <section className="work-answer" role="status">
        <strong>{labels[data.cloud.state]}</strong>
        {data.cloud.thread && <small>{data.cloud.thread}</small>}
        {data.cloud.report && <Markdown text={data.cloud.report} />}
        <button
          className="work-link"
          onClick={() => void api.openExternal(data.cloud?.url ?? 'https://chatgpt.com/codex/cloud')}
        >
          {data.cloud.url ? t('Ouvrir la tâche', 'Open task') : t('Ouvrir Codex Cloud', 'Open Codex Cloud')}{' '}
          ↗
        </button>
      </section>
    )
  }
  const scored = results.filter((row) => data.marks?.[row.pr]?.caught !== undefined)
  const score = {
    account: accounts.find((a) => a.id === first)?.label ?? first,
    found: scored.filter((row) => data.marks?.[row.pr]?.caught).length,
    scored: scored.length,
    falseAlarms:
      results.length && results.every((row) => data.marks?.[row.pr]?.falseAlarms !== undefined)
        ? results.reduce((n, row) => n + (data.marks?.[row.pr]?.falseAlarms ?? 0), 0)
        : undefined,
    seconds: Math.round(results.reduce((n, row) => n + row.duration, 0) / 1000)
  }
  const scoreLine = (row: NonNullable<Saved['previous']>) =>
    row.account +
    ' · ' +
    row.found +
    '/' +
    row.scored +
    ' ' +
    t('retrouvées', 'found') +
    (row.falseAlarms !== undefined
      ? ' · ' + row.falseAlarms + ' ' + t('fausses alertes', 'false positives')
      : '') +
    ' · ' +
    row.seconds +
    ' s'
  const primary =
    mode === 'opinion'
      ? t('Demander un avis', 'Ask for a review')
      : mode === 'compare'
        ? t('Lancer les deux variantes', 'Start both variants')
        : mode === 'replay'
          ? t('Tester la revue', 'Run review')
          : t('Lancer dans le cloud', 'Run in the cloud')
  const finished =
    mode === 'cloud'
      ? !!data.cloud
      : both
        ? !!data.sides?.every((s) => s.id)
        : mode === 'replay'
          ? results.length === cases.length
          : false
  return (
    <>
      <div className="work-body">
        <div className={both ? 'work-pair' : ''}>
          <AccountField
            label={both ? t('Variante A', 'Variant A') : t('Compte', 'Account')}
            items={choices}
            value={first}
            disabled={locked}
            change={(id) => patch({ first: id, second: second === id ? undefined : second })}
          />
          {both && (
            <AccountField
              label={t('Variante B', 'Variant B')}
              items={choices.filter((a) => a.id !== first)}
              value={second}
              disabled={locked}
              change={(id) => patch({ second: id })}
            />
          )}
        </div>
        {mode === 'opinion' && (
          <label className="work-field">
            {t('Passage à vérifier', 'Excerpt to check')}
            <textarea
              className="work-quote"
              rows={3}
              maxLength={16000}
              value={quote}
              onChange={(e) => patch({ quote: e.target.value, answer: undefined })}
              disabled={busy}
            />
          </label>
        )}
        {mode !== 'replay' && (
          <label className="work-field">
            {mode === 'opinion'
              ? t('Ta question', 'Your question')
              : both
                ? t('Brief commun', 'Shared brief')
                : t('Tâche', 'Task')}
            <textarea
              rows={3}
              maxLength={mode === 'opinion' ? 3000 : 12000}
              value={question}
              onChange={(e) => patch({ text: e.target.value, answer: undefined })}
              disabled={locked}
              placeholder={
                mode === 'opinion'
                  ? t('Quelle preuve trouve-t-on dans le code ?', 'What evidence is there in the code?')
                  : undefined
              }
            />
          </label>
        )}
        {both && (
          <small className="work-hint">
            {data.head
              ? t('Commit commun', 'Shared commit') + ' · ' + data.head.slice(0, 9)
              : t(
                  'Chaque variante part du dernier commit, dans son propre dossier.',
                  'Each variant starts from the latest commit in its own folder.'
                )}
          </small>
        )}
        {mode === 'cloud' && (
          <>
            <label className="work-field">
              {t('Environnement cloud (facultatif)', 'Cloud environment (optional)')}
              <input
                value={data.environment ?? ''}
                disabled={locked}
                onChange={(e) => patch({ environment: e.target.value })}
                placeholder={t('D’après le dépôt GitHub', 'From the GitHub repository')}
              />
            </label>
            {noCloud && (
              <p className="work-notice">
                {t(
                  'Ce moteur ne propose pas encore le lancement cloud. Il faut un CLI Codex compatible avec exec --cloud.',
                  'This engine does not yet support cloud launch. A Codex CLI with exec --cloud is required.'
                )}
              </p>
            )}
          </>
        )}
        {mode === 'replay' && (
          <>
            <label className="work-field">
              {t('Règles de revue', 'Review rules')}
              <textarea
                rows={3}
                value={rubric}
                maxLength={60000}
                disabled={locked}
                onChange={(e) => patch({ policy: e.target.value })}
              />
            </label>
            {!locked && (
              <button
                className="work-link"
                onClick={async () => {
                  setLoadingRules(true)
                  try {
                    const rule = await api.workRubric(session)
                    patch({ policy: rule.value })
                    setError('')
                  } catch (e) {
                    setError((e as Error).message)
                  } finally {
                    setLoadingRules(false)
                  }
                }}
              >
                {t('Charger REVIEW.md ou /ship', 'Load REVIEW.md or /ship')}
              </button>
            )}
            {cases.map((c, i) => (
              <div className="work-case" key={i}>
                <label className="work-field">
                  PR
                  <input
                    inputMode="numeric"
                    placeholder="#"
                    value={c.pr}
                    disabled={locked}
                    onChange={(e) =>
                      patch({ cases: cases.map((v, j) => (j === i ? { ...v, pr: e.target.value } : v)) })
                    }
                  />
                </label>
                <label className="work-field">
                  {t('Régression connue · cachée au modèle', 'Known regression · hidden from the model')}
                  <input
                    value={c.expected}
                    maxLength={2400}
                    disabled={locked}
                    onChange={(e) =>
                      patch({
                        cases: cases.map((v, j) => (j === i ? { ...v, expected: e.target.value } : v))
                      })
                    }
                  />
                </label>
                {i > 0 && !locked && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={t('Retirer la PR', 'Remove PR')}
                    onClick={() => patch({ cases: cases.filter((_, j) => j !== i) })}
                  >
                    <IconX width={12} />
                  </button>
                )}
              </div>
            ))}
            {!locked && cases.length < 5 && (
              <button
                className="work-link"
                onClick={() => patch({ cases: [...cases, { pr: '', expected: '' }] })}
              >
                + {t('Ajouter une PR', 'Add a PR')}
              </button>
            )}
            {data.previous && (
              <small className="work-hint">
                {t('Essai précédent', 'Previous run')} · {scoreLine(data.previous)}
              </small>
            )}
            {scored.length > 0 && <strong className="work-hint">{scoreLine(score)}</strong>}
            {results.map((r) => (
              <section className="work-answer" key={r.pr}>
                <strong>
                  PR #{r.pr} · {Math.round(r.duration / 1000)} s
                </strong>
                <Markdown text={r.findings} />
                <small>
                  {t('Attendu', 'Expected')} · {r.expected}
                </small>
                {r.suggested && (
                  <small>
                    {t(
                      'Notation suggérée, modifiable ci-dessous.',
                      'Suggested score. You can adjust it below.'
                    )}
                  </small>
                )}
                <div className="work-pair">
                  <label className="work-field">
                    {t('Régression retrouvée', 'Regression found')}
                    <select
                      value={data.marks?.[r.pr]?.caught === undefined ? '' : String(data.marks[r.pr].caught)}
                      onChange={(e) =>
                        patch({
                          marks: {
                            ...data.marks,
                            [r.pr]: {
                              ...data.marks?.[r.pr],
                              caught: e.target.value === '' ? undefined : e.target.value === 'true'
                            }
                          }
                        })
                      }
                    >
                      <option value="">{t('À évaluer', 'Unscored')}</option>
                      <option value="true">{t('Oui', 'Yes')}</option>
                      <option value="false">{t('Non', 'No')}</option>
                    </select>
                  </label>
                  <label className="work-field">
                    {t('Fausses alertes', 'False positives')}
                    <input
                      type="number"
                      min={0}
                      value={data.marks?.[r.pr]?.falseAlarms ?? ''}
                      onChange={(e) =>
                        patch({
                          marks: {
                            ...data.marks,
                            [r.pr]: {
                              ...data.marks?.[r.pr],
                              falseAlarms: e.target.value ? Math.max(0, Number(e.target.value)) : undefined
                            }
                          }
                        })
                      }
                    />
                  </label>
                </div>
              </section>
            ))}
          </>
        )}
        {output}
        {error && (
          <p className="work-error" role="alert">
            {error}
          </p>
        )}
      </div>
      <footer>
        {(finished || (mode === 'replay' && results.length > 0)) &&
          !busy &&
          !['running', 'submitting', 'unconfirmed'].includes(data.cloud?.state ?? '') && (
            <button
              className="work-link"
              onClick={() => {
                save(
                  key,
                  mode === 'replay'
                    ? { first, policy: data.policy, cases, previous: score }
                    : { first, second }
                )
                setError('')
              }}
            >
              {t('Nouvel essai', 'New run')}
            </button>
          )}
        {busy && (
          <span role="status">
            {mode === 'replay' ? results.length + '/' + cases.length + ' · ' : ''}
            {t('En cours…', 'Working…')}
          </span>
        )}
        {!finished && (
          <button
            className="btn primary"
            disabled={!valid || busy || loadingRules}
            onClick={() => void run()}
          >
            {primary}
          </button>
        )}
        {finished && (
          <button className="btn" onClick={close}>
            {t('Fermer', 'Close')}
          </button>
        )}
      </footer>
    </>
  )
}

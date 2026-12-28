import { memo, useEffect, useState, type ReactNode } from 'react'
import { withoutRoutineReceipt } from '../../../shared/localRoutines'
import type { ReceiptEngine } from '../../../shared/pendingMessages'
import type { ConversationTurn } from '../../../shared/process'
import { isTraffic, sentMessage } from '../../../shared/traffic'
import type { Item } from '../../../shared/types'
import { useI18n } from '../i18n'
import { clearSentImagePreviewAt, getSentImagePreviews } from '../sentImagePreviews'
import { toast } from '../store'
import { shortPath } from '../util'
import { FileCards } from './FileCards'
import { IconCheck, IconChevron, IconCopy } from './icons'
import { Markdown } from './Markdown'
import { MessageDelivery } from './MessageDelivery'
import { TrafficLine } from './Traffic'
import { UserMessageContent } from './UserMessageContent'

type ToolItem = Extract<Item, { kind: 'tool' }>
const str = (v: unknown): string => typeof v === 'string' ? v : ''
const countLabel = (v: unknown, unit: string) => Array.isArray(v) ? `${v.length} ${unit}` : ''

/** One line that says what a tool call does, like the collapsed view of the official app. */
export function toolSummary(name: string, input: unknown, kind?: string, location?: string): { label: string; detail: string } {
  const i = (input ?? {}) as Record<string, unknown>
  const path = shortPath(str(i.file_path) || str(i.notebook_path) || str(i.path) || str(i.AbsolutePath) || str(i.TargetFile) || str(i.Path) || str(location))
  const command = str(i.CommandLine) || str(i.command)
  const tool = name.replace(/^mcp__relais_browser__/, '')

  if (tool === 'test_wallet_request_funds') return { label: 'Demande de financement', detail: [str(i.amount), str(i.asset)].filter(Boolean).join(' ') }
  if (tool === 'test_wallet_status') return { label: 'Reçu de financement', detail: str(i.request_id) }
  if (tool === 'test_wallet_verify_return') return { label: 'Vérification du retour', detail: str(i.request_id) }
  if (tool === 'browser_vault_list') return { label: 'Coffre de mots de passe', detail: str(i.query) }
  if (tool === 'browser_vault_request') return { label: 'Demande d’identifiants', detail: str(i.label) || str(i.site) }
  if (tool === 'browser_vault_save') return { label: 'Ajout au coffre', detail: [str(i.label) || str(i.site), str(i.username)].filter(Boolean).join(' · ') }
  if (tool === 'browser_vault_fill') return { label: 'Connexion via le coffre', detail: Array.isArray(i.fields) ? i.fields.join(', ') : '' }
  if (tool === 'send_conversation_message') return { label: 'Envoi à une conversation', detail: '' }
  if (tool === 'configure_conversation') return { label: 'Réglages de conversation', detail: str(i.model) }
  if (kind === 'execute' || str(i.CommandLine)) return { label: 'Commande', detail: command || name }
  if (kind === 'read') return { label: 'Lecture', detail: path || name }
  if (kind === 'edit') return { label: 'Modification', detail: path || name }
  if (kind === 'search') return { label: 'Recherche', detail: str(i.Query) || str(i.query) || path || name }

  switch (tool) {
    case 'set_conversation_title': return { label: 'Titre', detail: str(i.title) }
    case 'set_coordinated_pull_requests': return { label: 'Regroupement', detail: countLabel(i.pull_requests, 'PR coordonnée(s)') }
    case 'search_conversations': return { label: 'Recherche de conversations', detail: str(i.query) }
    case 'list_conversations': return { label: 'Liste des conversations', detail: '' }
    case 'list_conversation_folders': return { label: 'Liste des dossiers', detail: '' }
    case 'create_conversation_folder': return { label: 'Création de dossier', detail: str(i.name) }
    case 'group_conversations': return { label: 'Regroupement', detail: countLabel(i.conversation_ids, 'conversation(s)') }
    case 'ungroup_conversations': return { label: 'Retrait du groupe', detail: countLabel(i.conversation_ids, 'conversation(s)') }
    case 'move_conversations': return { label: 'Déplacement de conversations', detail: countLabel(i.conversation_ids, 'conversation(s)') }
    case 'list_grouped_conversations': return { label: 'Suivi des conversations', detail: '' }
    case 'read_grouped_conversation': return { label: 'Lecture d’un compte rendu', detail: '' }
    case 'create_grouped_conversation': return { label: 'Nouvelle conversation de travail', detail: str(i.title) }
    case 'Bash': return { label: 'Commande', detail: str(i.description) || str(i.command) }
    case 'Read': return { label: 'Lecture', detail: path }
    case 'Edit':
    case 'MultiEdit': return { label: 'Modification', detail: path }
    case 'CodexPatch': return { label: 'Modifications Codex', detail: Array.isArray(i.changes) ? i.changes.map((c: any) => shortPath(c.path ?? '')).join(', ') : '' }
    case 'Write': return { label: 'Écriture', detail: path }
    case 'NotebookEdit': return { label: 'Notebook', detail: path }
    case 'Grep': return { label: 'Recherche', detail: `${str(i.pattern)}${path ? ' dans ' + path : ''}` }
    case 'Glob': return { label: 'Fichiers', detail: str(i.pattern) }
    case 'WebFetch': return { label: 'Page web', detail: str(i.url) }
    case 'WebSearch':
    case 'web_search': return { label: 'Recherche web', detail: str(i.query) }
    case 'Task':
    case 'Agent': return { label: 'Agent', detail: str(i.description) || str(i.subagent_type) }
    case 'TodoWrite': return { label: 'Tâches', detail: '' }
    case 'Skill': return { label: 'Skill', detail: str(i.skill) || str(i.command) }
    case 'AskUserQuestion': return { label: 'Question', detail: '' }
    case 'ExitPlanMode': return { label: 'Plan', detail: '' }
    default: {
      const mcp = name.match(/^mcp__(.+?)__(.+)$/)
      if (mcp) return { label: mcp[2].replace(/_/g, ' '), detail: mcp[1].replace(/_/g, ' ') }
      return { label: name, detail: str(i.description) || str(i.command) || str(i.url) || path }
    }
  }
}

function Diff({ oldText, newText }: { oldText: string; newText: string }) {
  return (
    <pre className="diff">
      {oldText.split('\n').map((l, i) => <div key={`o${i}`} className="del">- {l}</div>)}
      {newText.split('\n').map((l, i) => <div key={`n${i}`} className="add">+ {l}</div>)}
    </pre>
  )
}

function ToolBody({ item }: { item: ToolItem }) {
  const i = (item.input ?? {}) as Record<string, any>
  let input: ReactNode
  if (item.name === 'Bash') input = <pre className="tool-pre">{str(i.command)}</pre>
  else if (item.name === 'CodexPatch') input = <pre className="tool-pre">{(i.changes ?? []).map((c: any) => `${c.path}\n${c.diff}`).join('\n\n')}</pre>
  else if (item.name === 'Edit') input = <Diff oldText={str(i.old_string)} newText={str(i.new_string)} />
  else if (item.name === 'MultiEdit' && Array.isArray(i.edits)) input = <>{i.edits.map((e: Record<string, unknown>, k: number) => <Diff key={k} oldText={str(e.old_string)} newText={str(e.new_string)} />)}</>
  else if (item.name === 'Write') input = <pre className="tool-pre">{str(i.content)}</pre>
  else input = <pre className="tool-pre">{JSON.stringify(item.input, null, 2)}</pre>
  return (
    <div className="tool-body">
      {input}
      {item.result !== undefined && item.result !== '' && <pre className={`tool-pre result${item.isError ? ' error' : ''}`}>{item.result}</pre>}
    </div>
  )
}

function Todos({ input }: { input: unknown }) {
  const todos = ((input as Record<string, unknown>)?.todos ?? []) as { content?: string; status?: string; activeForm?: string }[]
  if (!Array.isArray(todos) || !todos.length) return null
  return (
    <ul className="todos">
      {todos.map((item, k) => (
        <li key={k} className={item.status}>
          <span className="todo-box">{item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : ''}</span>
          {item.status === 'in_progress' ? item.activeForm || item.content : item.content}
        </li>
      ))}
    </ul>
  )
}

const ToolRow = memo(function ToolRow({ item }: { item: ToolItem }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const { label, detail } = toolSummary(item.name, item.input, item.toolKind, item.location)
  if (item.name === 'TodoWrite') return <Todos input={item.input} />
  return (
    <div className={`tool${open ? ' open' : ''}${item.isError ? ' error' : ''}`}>
      <button type="button" className="tool-head" aria-expanded={open} title={detail || label} onClick={() => setOpen(o => !o)}>
        <IconChevron className="chev" width={12} height={12} />
        <span className="tool-label">{t(label)}</span>
        <span className="tool-detail">{detail}</span>
        {!item.done && <span className="spinner small" />}
        {item.isError && <span className="tool-error">{t('erreur')}</span>}
      </button>
      {open && <>{label === item.name && <div className="tool-full-label">{item.name}</div>}<ToolBody item={item} /></>}
    </div>
  )
})

const Thinking = memo(function Thinking({ text }: { text: string }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <div className={`thinking${open ? ' open' : ''}`}>
      <button type="button" className="tool-head" onClick={() => setOpen(o => !o)}>
        <IconChevron className="chev" width={12} height={12} />
        <span className="tool-label">{t('Réflexion')}</span>
      </button>
      {open && <div className="thinking-text">{text}</div>}
    </div>
  )
})

function SentAwareImage({ messageId, index, url, width, height, alt }: {
  messageId: string; index: number; url: string; width?: number; height?: number; alt: string
}) {
  const preview = getSentImagePreviews(messageId)?.[index]
  const [ready, setReady] = useState(!preview)
  useEffect(() => {
    if (!preview) { setReady(true); return }
    let cancelled = false
    const loader = new Image()
    const finish = () => { if (!cancelled) { setReady(true); clearSentImagePreviewAt(messageId, index) } }
    loader.onload = () => { if (typeof loader.decode === 'function') void loader.decode().then(finish, finish); else finish() }
    loader.src = url
    return () => { cancelled = true }
  }, [messageId, index, url, preview])
  return (
    <img src={ready || !preview ? url : preview.url} width={width ?? preview?.width} height={height ?? preview?.height}
      loading={preview && !ready ? 'eager' : 'lazy'} decoding={preview && !ready ? 'sync' : 'async'} alt={alt} />
  )
}

export const ItemView = memo(function ItemView({ item, work, engine, onCheckDelivery, searchHighlight = false, onInspect, onOpenChange }: {
  item: Item
  /** The finished turn that a message nobody typed started, to sum up at the end of its line. */
  work?: ConversationTurn
  /** What the engine is doing, for a message it has not confirmed yet. */
  engine?: ReceiptEngine
  onCheckDelivery?: () => Promise<void>
  searchHighlight?: boolean
  onInspect?: () => void
  onOpenChange?: (id: string, open: boolean) => void
}) {
  const { t, language } = useI18n()
  const [copied, setCopied] = useState(false)
  const message = sentMessage(item)
  switch (item.kind) {
    case 'user': {
      const safeAttachments = item.attachments?.filter(img => /^apex-image:\/\/local\/[a-f0-9]{64}$/.test(img.url)) ?? []
      const localPreviews = !safeAttachments.length ? getSentImagePreviews(item.id)?.filter((img): img is NonNullable<typeof img> => !!img) : undefined
      const delivery = (item.delivery === 'queued' || item.delivery === 'unconfirmed') && <MessageDelivery item={item} engine={engine} onCheck={onCheckDelivery} />
      const attached = (
        <>
          {!!item.files?.length && <FileCards files={item.files} />}
          {safeAttachments.length ? (
            <div className="message-images">
              {safeAttachments.map((img, i) => <SentAwareImage key={img.url} messageId={item.id} index={i} url={img.url} width={img.width} height={img.height} alt={`${t('Image jointe', 'Attached image')} ${i + 1}`} />)}
            </div>
          ) : localPreviews?.length ? (
            <div className="message-images">
              {localPreviews.map((img, i) => <img key={`${item.id}:local:${i}`} src={img.url} width={img.width} height={img.height} decoding="sync" alt={`${t('Image jointe', 'Attached image')} ${i + 1}`} />)}
            </div>
          ) : item.images ? <div className="attach-note">{item.images} image{item.images > 1 ? 's' : ''} jointe{item.images > 1 ? 's' : ''}</div> : null}
        </>
      )
      if (isTraffic(message)) return (
        <>
          <TrafficLine id={item.id} message={message} work={work} delivery={delivery} searchHighlight={searchHighlight} onInspect={onInspect} onOpenChange={onOpenChange} />
          {attached}
        </>
      )
      return (
        <div className="msg user">
          <div className={`bubble${message?.kind === 'long' ? ' bubble-has-long' : ''}`}>
            {attached}
            {message && <UserMessageContent key={item.id} parsed={message} searchHighlight={searchHighlight} onInspect={onInspect} />}
            {delivery}
          </div>
        </div>
      )
    }
    case 'text': {
      const text = withoutRoutineReceipt(item.text)
      if (!text.trim() && item.text.trim()) return <div className="notice info">{t('Routine terminée', 'Routine done')}</div>
      return (
        <div className="msg assistant">
          <Markdown text={text} />
          {item.phase !== 'progress' && (
            <button type="button" className="message-copy" title={t('Copier la réponse', 'Copy response')} aria-label={t('Copier la réponse', 'Copy response')}
              onClick={() => void navigator.clipboard.writeText(text).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500) }).catch(() => toast(t('Copie impossible.', 'Could not copy.')))}>
              {copied ? <IconCheck width={13} height={13} /> : <IconCopy width={13} height={13} />}
              <span>{t(copied ? 'Copié' : 'Copier', copied ? 'Copied' : 'Copy')}</span>
            </button>
          )}
        </div>
      )
    }
    case 'thinking': return <Thinking text={item.text} />
    case 'tool': return <ToolRow item={item} />
    case 'notice':
      if (isTraffic(message)) return <TrafficLine id={item.id} message={message} searchHighlight={searchHighlight} onInspect={onInspect} onOpenChange={onOpenChange} />
      if (message) {
        return (
          <div className={`notice info incoming-message${message.kind === 'long' ? ' incoming-long' : ''}`}>
            <UserMessageContent key={item.id} parsed={message} searchHighlight={searchHighlight} onInspect={onInspect} />
          </div>
        )
      }
      return (
        <div className={`notice ${item.tone}`}>
          {language === 'en' && item.text.startsWith('Suite avec ')
            ? item.text.replace(/^Suite avec /, 'Continuing with ').replace('Le contexte utile du fil sera transmis au prochain message.', 'The useful conversation context will be handed over with the next message.')
            : t(item.text)}
        </div>
      )
    default: return null
  }
})

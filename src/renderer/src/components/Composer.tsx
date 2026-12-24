import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import { accountMode, defaultAccountMode, permissionModesFor } from '../../../shared/accountModels'
import { conversationActivity } from '../../../shared/activity'
import { ANTIGRAVITY_REMOTE } from '../../../shared/antigravity'
import { fileSizeLabel, MAX_MESSAGE_FILES, type MessageFile } from '../../../shared/fileAttachments'
import { activeAccountCountsKey, isFullQuotaActive, loadManagerEnabled, parseActiveAccountCounts, routeProviderAccount, supportsAutoRouting } from '../../../shared/quota'
import {
  EFFORTS, isApiAccount, PERMISSION_MODES, providerOf,
  type AccountRouting, type Effort, type ImageAttachment, type PermissionMode
} from '../../../shared/types'
import { textDrafts } from '../composerDrafts'
import { FileDrafts } from '../fileDrafts'
import { translate, useI18n } from '../i18n'
import { ImageDraftLimit, ImageDrafts, splitDroppedFiles, type ImageDraftError } from '../imageDrafts'
import { prepareImage } from '../prepareImage'
import { rememberImageDimensions } from '../sentImagePreviews'
import { api, interrupt, pickFolder, sendMessage, setConversationFastMode, setNewDraft, toast, updateSession, useApp } from '../store'
import { EFFORT_LABELS, folderName, modelLabel, shortPath } from '../util'
import { Badge } from './Badge'
import { FastModeToggle } from './FastModeToggle'
import { IconArrowUp, IconDocument, IconFolder, IconGauge, IconImage, IconPen, IconShield, IconShieldOff, IconStop, IconX } from './icons'
import { Picker } from './Menu'
import { buildAccountPickerData, buildModelOptions, pickerValueFor } from './pickerOptions'
import { errorText } from './ui'

const imageDrafts = new ImageDrafts<File>(prepareImage)
const fileDrafts = new FileDrafts<File>(async file => {
  const imported = await api.importFiles([file])
  if (!imported[0]) throw Error(translate('Fichier non copié.', 'File could not be copied.'))
  return imported[0]
})

const previewSlots = new Map<string,Set<string>>()
async function submitExistingDraft(sessionId:string|null,interactive?:boolean) {
  const key=sessionId ?? 'new'
  const images=imageDrafts.get(key),files=fileDrafts.get(key),trimmed=textDrafts.get(key).text.trim()
  if([...images,...files].some(item=>item.status!=='ready')) return false
    const documentRefs: MessageFile[] = files.flatMap(f => f.status === 'ready' ? [f.file] : [])
    const attachments: ImageAttachment[] = images.flatMap(item => item.status === 'ready' ? [{ mediaType: item.image.mediaType, base64: item.image.base64 }] : [])
    const submission = textDrafts.begin(key)
    if (!submission) return false
    const imageSubmission = imageDrafts.begin(key, images.map(i => i.key))
    const fileSubmission = fileDrafts.begin(key, files.map(f => f.key))
    let accepted = false
    try {
      accepted = await sendMessage(trimmed, attachments, documentRefs, sessionId, ...(interactive === undefined ? [] : [interactive]))
      return accepted
    } finally {
      imageDrafts.finish(imageSubmission, accepted)
      fileDrafts.finish(fileSubmission, accepted)
      textDrafts.finish(submission, accepted)
    }
}

export async function sendPreviewVoice(session:string,text:string):Promise<boolean> {
  const slots=previewSlots.get(session)
  if(!slots || !imageDrafts.get(session).some(image=>slots.has(image.key)))return false
  if(textDrafts.get(session).pending)throw Error('The previous message is still being sent.')
  textDrafts.edit(session,[textDrafts.get(session).text,text].filter(Boolean).join('\n\n'))
  if(!await submitExistingDraft(session,true))throw Error('The annotated message is still in the composer.')
  previewSlots.delete(session)
  return true
}

export async function attachPreview(session: string, files: File[], note: string) {
  if (imageDrafts.get(session).length + fileDrafts.get(session).length + files.length > MAX_MESSAGE_FILES) throw Error('Attachment limit reached.')
  const known=new Set(imageDrafts.get(session).map(item=>item.key))
  const pending=imageDrafts.add(session,files)
  const added=imageDrafts.get(session).filter(item=>!known.has(item.key)).map(item=>item.key)
  await pending
  if(!added.length || added.some(id=>!imageDrafts.get(session).some(item=>item.key===id && item.status==='ready')))throw Error('Image attachment unavailable.')
  previewSlots.set(session,new Set(added))
  textDrafts.edit(session, [textDrafts.get(session).text, note].filter(Boolean).join('\n\n'))
}

export function Composer({ sessionId }: { sessionId: string | null }) {
  const { t, language } = useI18n()
  const accounts = useApp(s => s.accounts)
  // Subscribe only to this conversation's summary so unrelated catalog updates never rerender the composer.
  const summary = useApp(s => (sessionId ? s.sessions.find(item => item.id === sessionId) : undefined))
  const newDraft = useApp(s => s.newDraft)
  const prefs = useApp(s => s.prefs)
  const status = useApp(s => (sessionId ? s.statuses[sessionId] ?? 'idle' : 'idle'))
  const background = useApp(s => sessionId ? s.backgrounds[sessionId] : undefined)
  const stopping = useApp(s => sessionId ? s.stopping[sessionId] : undefined)
  const activeKey = useApp(s => loadManagerEnabled(s.prefs) ? activeAccountCountsKey(s.sessions, s.statuses, sessionId) : null)
  const activeAccounts = useMemo(() => parseActiveAccountCounts(activeKey), [activeKey])
  const key = sessionId ?? 'new'
  const mission = useApp(s => sessionId ? s.convs?.[sessionId]?.preparedMission : undefined)

  useEffect(() => {
    if (!mission) return
    const draft = textDrafts.get(key)
    if (!draft.text && !draft.pending && !draft.recovered) textDrafts.edit(key, mission)
  }, [key, mission])

  const { text, pending: sending, recovered } = useSyncExternalStore(textDrafts.subscribe, () => textDrafts.get(key))
  const images = useSyncExternalStore(imageDrafts.subscribe, () => imageDrafts.get(key))
  const files = useSyncExternalStore(fileDrafts.subscribe, () => fileDrafts.get(key))
  const suggestion = useApp(s => sessionId ? s.convs?.[sessionId]?.suggestion : undefined)
  const [draggingFiles, setDraggingFiles] = useState(false)
  const [fastChanging, setFastChanging] = useState<string | null>(null)
  const [slowSending, setSlowSending] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)
  const container = useRef<HTMLDivElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const dragDepth = useRef(0)

  useEffect(() => {
    if (!sending) { setSlowSending(false); return }
    const timer = window.setTimeout(() => setSlowSending(true), 400)
    return () => window.clearTimeout(timer)
  }, [sending])

  useEffect(() => { ta.current?.focus() }, [key])
  useEffect(() => {
    const el = ta.current
    if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, window.innerHeight * 0.4)}px` }
  }, [text, key])

  const rawAccountId = sessionId ? summary?.accountId ?? null : newDraft.accountId
  const rawAccount = accounts.find(a => a.id === rawAccountId)
  const rawProvider = sessionId ? (summary?.provider ?? providerOf(rawAccount)) : providerOf(rawAccount)
  const accountRouting: AccountRouting = (sessionId ? summary?.accountRouting : newDraft.accountRouting) === 'auto' && supportsAutoRouting(rawProvider) ? 'auto' : 'manual'
  const model = (sessionId ? summary?.model : newDraft.model) ?? 'default'
  // Stop/Escape interrupt the response, as before. Background tasks keep running until the user
  // chooses Stop local work, but they still prevent an account change until stopped or finished.
  const busy = status === 'running' || status === 'waiting' || status === 'starting'
  const localWork = !!summary && conversationActivity(summary, { status, background }).canStopLocal
  const fullQuota = isFullQuotaActive(prefs)
  const activeRoute = accountRouting === 'auto' && supportsAutoRouting(rawProvider)
    ? routeProviderAccount(accounts, rawProvider, model, { preferredId: rawAccountId, includeBlocked: true, active: activeAccounts, stayOnPreferred: !!sessionId, fullQuota })
    : undefined
  const account = accountRouting === 'auto' && (!sessionId || (!busy && !localWork)) ? activeRoute?.account ?? rawAccount : rawAccount
  const pendingAutoAccount = sessionId && accountRouting === 'auto' && (busy || localWork) && activeRoute && activeRoute.tier !== 'blocked' && activeRoute.account.id !== rawAccountId
    ? activeRoute.account
    : undefined
  const accountId = account?.id ?? rawAccountId
  const google = (sessionId ? (summary?.provider ?? account?.provider) : account?.provider) === 'antigravity'
  const effort = (sessionId ? summary?.effort : newDraft.effort) ?? prefs.defaultEffort
  const mode = accountMode(account, (sessionId ? summary?.permissionMode : newDraft.permissionMode) ?? defaultAccountMode(account, prefs))
  const fastMode = (sessionId ? summary?.fastMode : newDraft.fastMode) === true
  const fastPending = fastChanging === key
  const imagesPending = images.some(i => i.status === 'loading'), imagesFailed = images.some(i => i.status === 'error')
  const filesPending = files.some(f => f.status === 'loading'), filesFailed = files.some(f => f.status === 'error')

  // Accepting only fills the box: the user reads it at full size, then sends it as any message.
  const offered = suggestion && prefs.promptSuggestions !== false && !text && !busy && !sending && !stopping && !recovered && !mission ? suggestion : undefined
  const acceptSuggestion = () => { if (offered) { textDrafts.edit(key, offered); ta.current?.focus() } }

  const change = (patch: { accountId?: string; accountRouting?: AccountRouting; model?: string; effort?: Effort; permissionMode?: PermissionMode }) => {
    if (sessionId) void updateSession(sessionId, patch)
    else setNewDraft(patch)
  }

  const submit = async (interactive: boolean) => {
    const current = textDrafts.get(key), trimmed = current.text.trim()
    if ((!trimmed && !images.length && !files.length) || summary?.transition || stopping === 'local' || current.pending || fastPending || imagesPending || imagesFailed || filesPending || filesFailed) return
    await submitExistingDraft(sessionId,(interactive || mission) ? interactive : undefined)
  }

  const addFiles = async (fileList: FileList | File[]) => {
    const incoming = [...fileList]
    if (imageDrafts.get(key).length + fileDrafts.get(key).length + incoming.length > MAX_MESSAGE_FILES) {
      toast(t('Vingt pièces jointes maximum par message.', 'Up to twenty attachments per message.'))
      return
    }
    const { images: pictures, files: documents } = splitDroppedFiles(imageDrafts.get(key), incoming)
    try { await Promise.all([imageDrafts.add(key, pictures), fileDrafts.add(key, documents)]) }
    catch (error) {
      toast(error instanceof ImageDraftLimit
        ? t(error.code === 'count' ? 'Huit images maximum par message.' : 'Les images dépassent 20 Mo au total.', error.code === 'count' ? 'Up to eight images per message.' : 'Images exceed 20 MB in total.')
        : errorText(error))
    }
  }

  useEffect(() => {
    dragDepth.current = 0
    // A popup composer listens only while its panel is open; any open layer above blocks the others.
    const blocked = () => {
      const self = container.current
      if (!self?.isConnected || self.closest('.apex-chats:not([data-state="open"])')) return true
      return [...document.querySelectorAll('dialog[open], .modal-backdrop, .apex-chats[data-state="open"]')].some(layer => !layer.contains(self))
    }
    const reset = () => { dragDepth.current = 0; setDraggingFiles(false) }
    const handlers: [string, EventListener][] = [
      ['dragover', (e => { const ev = e as globalThis.DragEvent; if (ev.dataTransfer?.types.includes('Files') && !blocked()) { ev.preventDefault(); setDraggingFiles(true) } }) as EventListener],
      ['dragenter', (e => { const ev = e as globalThis.DragEvent; if (ev.dataTransfer?.types.includes('Files') && !blocked()) { dragDepth.current++; setDraggingFiles(true) } }) as EventListener],
      ['dragleave', (e => { const ev = e as globalThis.DragEvent; if (ev.dataTransfer?.types.includes('Files')) { dragDepth.current--; if (dragDepth.current <= 0) setDraggingFiles(false) } }) as EventListener],
      ['drop', (e => { const ev = e as globalThis.DragEvent; reset(); if (ev.dataTransfer?.files.length && !blocked()) { ev.preventDefault(); void addFiles(ev.dataTransfer.files) } }) as EventListener],
      ['dragend', reset],
      ['blur', reset],
      ['keydown', (e => {
        const ev = e as KeyboardEvent
        if (ev.key === 'Escape') reset()
        if (ev.metaKey && ev.key.toLowerCase() === 'o' && !blocked()) { ev.preventDefault(); fileInput.current?.click() }
      }) as EventListener]
    ]
    for (const [ev, fn] of handlers) window.addEventListener(ev, fn)
    return () => { for (const [ev, fn] of handlers) window.removeEventListener(ev, fn) }
  }, [key, language])

  const imageError = (error: ImageDraftError) => error === 'unsupported'
    ? t('Format non pris en charge : utilise PNG, JPEG, GIF ou WebP.', 'Unsupported format: use PNG, JPEG, GIF or WebP.')
    : error === 'too-large'
      ? t('Image trop lourde (40 Mo max, 5 Mo pour un GIF).', 'Image too large (40 MB max, 5 MB for a GIF).')
      : t('Image illisible, remplace-la avant l’envoi.', 'Unreadable image. Replace it before sending.')

  const modelOptions = useMemo(
    () => buildModelOptions(account, model, prefs.defaultModel, t, t('modèle actuel de la conversation', 'current conversation model')),
    [account, model, language, prefs.defaultModel]
  )
  const isCodex = providerOf(account) === 'codex', apiAccount = isApiAccount(account)
  const efforts = isCodex || google || apiAccount ? account?.models?.find(m => m.value === model)?.efforts ?? [] : EFFORTS
  const modes = permissionModesFor(providerOf(account))
  const modeLabel = t(PERMISSION_MODES.find(o => o.value === mode)?.label ?? mode)
  const ModeIcon = mode === 'plan' ? IconPen : mode === 'bypassPermissions' ? IconShieldOff : IconShield

  const { accountDisplayName, accountOptions, anyAccountEnabled, resolveAccountPick } = useMemo(
    () => buildAccountPickerData({ accounts, rawProvider, rawAccountId, model, defaultModel: prefs.defaultModel, hasSession: !!sessionId, busy, google, accountRouting, detailed: true, badgeSize: 16, active: activeAccounts, fullQuota, t }),
    [accounts, rawProvider, rawAccountId, model, prefs.defaultModel, sessionId, busy, google, accountRouting, activeAccounts, fullQuota, language]
  )
  const cloudAction = '__google_remote__'
  const openGoogleCloud = async () => {
    try {
      const draft = textDrafts.get(key).text.trim()
      if (draft) await navigator.clipboard.writeText(draft)
      await api.openExternal(ANTIGRAVITY_REMOTE)
      if (draft) toast(t('Texte copié. Colle-le dans ton projet Google distant.', 'Text copied. Paste it in your Google remote project.'), 'info')
    } catch (error) { toast(errorText(error)) }
  }

  return (
    <>
      {draggingFiles && createPortal(
        <div className="conversation-drop-overlay" aria-hidden="true">
          <IconDocument width={28} height={28} />
          <strong>{t('Dépose tes fichiers ou images ici', 'Drop files or images here')}</strong>
          <span>{t('Ils seront joints au prochain message', 'They will be attached to the next message')}</span>
        </div>,
        container.current?.closest('.conversation') ?? document.querySelector('.conversation-side') ?? document.body
      )}
      <div
        className="composer"
        ref={container}
        onDragOver={(e: DragEvent) => e.preventDefault()}
        onDrop={(e: DragEvent) => { e.preventDefault(); e.stopPropagation(); dragDepth.current = 0; setDraggingFiles(false); void addFiles(e.dataTransfer.files) }}
      >
        {images.length > 0 && (
          <>
            <div className="attachments">
              {images.map(a => (
                <span key={a.key} className="attachment">
                  {a.status === 'ready'
                    ? <img src={a.image.url} alt={a.name} onLoad={e => rememberImageDimensions(a.image.url, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)} onError={() => imageDrafts.fail(key, a.key)} />
                    : <span className="attachment-state" role={a.status === 'error' ? 'alert' : 'status'} title={a.status === 'error' ? imageError(a.error) : a.name}>{a.status === 'loading' ? t('Chargement…', 'Loading…') : imageError(a.error)}</span>}
                  <span className="attachment-name" title={a.name}>{a.name}</span>
                  <button type="button" title={t('Retirer', 'Remove')} aria-label={`${t('Retirer', 'Remove')} ${a.name}`} onClick={() => imageDrafts.remove(key, [a.key])}><IconX width={10} height={10} /></button>
                </span>
              ))}
            </div>
            <div className="attachment-summary" role="status">
              {imagesPending ? t('Chargement des images, envoi en attente…', 'Loading images, send is waiting…') : imagesFailed ? t('Retire ou remplace les images en erreur avant l’envoi.', 'Remove or replace failed images before sending.') : `${images.length} ${t('image(s) prête(s) à être jointe(s)', 'image(s) ready to attach')}`}
            </div>
          </>
        )}
        {!!files.length && (
          <div className="draft-files">
            {files.map(file => (
              <div className={`draft-file ${file.status}`} key={file.key}>
                <IconDocument width={16} height={16} />
                <div>
                  <strong title={file.name}>{file.name}</strong>
                  <small role={file.status === 'error' ? 'alert' : 'status'}>{file.status === 'loading' ? t('Copie en cours…', 'Copying…') : file.status === 'error' ? file.error : fileSizeLabel(file.file.size)}</small>
                </div>
                {file.status === 'ready' && <button type="button" className="btn small" onClick={() => void api.previewFile(file.file.id).catch(e => toast(errorText(e)))}>{t('Aperçu', 'Preview')}</button>}
                <button type="button" className="icon-button" aria-label={`${t('Retirer', 'Remove')} ${file.name}`} onClick={() => fileDrafts.remove(key, [file.key])}><IconX width={12} height={12} /></button>
              </div>
            ))}
          </div>
        )}
        <div className="composer-input">
        <textarea
          ref={ta}
          rows={1}
          value={text}
          className={offered ? 'suggested' : undefined}
          placeholder={offered ? offered : !sessionId ? t('Que veux-tu faire ?') : busy ? (google ? t('Orienter le tour en cours…', 'Steer active turn…') : t('Écrire pendant le travail…', 'Write while it works…')) : t('Répondre…')}
          onChange={e => textDrafts.edit(key, e.target.value)}
          onPaste={(e: ClipboardEvent) => { const pasted = [...e.clipboardData.files]; if (pasted.length) { e.preventDefault(); void addFiles(pasted) } }}
          onKeyDown={e => {
            if (offered && (e.key === 'Tab' || e.key === 'ArrowRight') && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && !e.nativeEvent.isComposing) { e.preventDefault(); acceptSuggestion() }
            else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (!e.repeat) void submit(e.nativeEvent.isTrusted) }
            else if (e.key === 'Escape' && sessionId && busy && !stopping && !container.current?.closest('.apex-chats')) { e.preventDefault(); void interrupt(sessionId) }
          }}
        />
        {offered && <button type="button" className="composer-suggestion" title={`${t('Reprendre cette réponse (Tab)', 'Use this reply (Tab)')}\n${offered}`} aria-label={`${t('Reprendre la réponse proposée :', 'Use the suggested reply:')} ${offered}`} onMouseDown={e => e.preventDefault()} onClick={acceptSuggestion}>Tab</button>}
        </div>
        {slowSending && <div className="composer-send-status" role="status">{t('Envoi au moteur…', 'Sending to engine…')}</div>}
        {stopping === 'local' && <div className="composer-send-status" role="status">{t('Arrêt du travail local…', 'Stopping local work…')}</div>}
        {mission && <div className="composer-send-status">{t('Mission proposée. Relis-la et envoie-la avec le compte sélectionné.', 'Proposed task. Review it and send using the selected account.')}</div>}
        {summary?.scheduledAccountId && <div className="composer-send-status" role="status">{t('Compte prévu pour le prochain message', 'Account for the next message')} · {accounts.find(a => a.id === summary.scheduledAccountId)?.label ?? summary.scheduledAccountId}</div>}
        {pendingAutoAccount && <div className="composer-send-status" role="status">{t('Passation automatique au prochain moment sûr', 'Automatic handover at the next safe moment')} · {accountDisplayName(pendingAutoAccount)}</div>}
        {summary?.pendingConfiguration && (
          <div className="composer-send-status" role="status">
            {google
              ? t('Les réglages sélectionnés prendront effet à la prochaine réponse.', 'The selected settings take effect when the next response starts.')
              : t('Les nouveaux réglages s’appliqueront au prochain message. La réponse en cours conserve ses réglages actuels.', 'The new settings will apply to the next message. The current response keeps its existing settings.')}
          </div>
        )}
        {account?.provider === 'experiential' && model.endsWith(':free') && <div className="composer-send-status">{t('Route gratuite uniquement : arrêt au quota gratuit, sans bascule sur les crédits.', 'Free-only route: stops at the free allowance, without switching to credits.')}</div>}
        {recovered && (
          <div className="composer-send-recovery" role="alert">
            <span>{t('Envoi précédent non confirmé, son texte est conservé.', 'Previous send unconfirmed; its text is retained.')}</span>
            <button type="button" className="btn small" onClick={() => textDrafts.recover(key)}>{t('Récupérer le texte', 'Recover text')}</button>
          </div>
        )}
        <div className="composer-bar">
          {!sessionId && (
            <div className="composer-folder">
              <Picker
                value={newDraft.cwd ?? ''}
                title={t('Dossier de travail')}
                valueLabel={newDraft.cwd ? shortPath(newDraft.cwd) : t('Choisir un dossier')}
                width={340}
                trigger={<span className="trigger-content"><IconFolder width={14} height={14} /><span className="composer-picker-label">{newDraft.cwd ? folderName(newDraft.cwd) : t('Choisir un dossier')}</span></span>}
                options={[...prefs.recentCwds.map(c => ({ value: c, label: folderName(c), hint: shortPath(c) })), { value: '__pick__', label: t('Autre dossier…') }]}
                onChange={v => { if (v === '__pick__') void pickFolder(); else setNewDraft({ cwd: v }) }}
              />
            </div>
          )}
          <button type="button" className="attach-button" title={t('Joindre des fichiers ou images (⌘O)', 'Attach files or images (⌘O)')} aria-label={t('Joindre des fichiers ou images', 'Attach files or images')} onClick={() => fileInput.current?.click()}>
            <IconImage width={15} height={15} />
          </button>
          <input type="file" ref={fileInput} multiple hidden onChange={e => { if (e.target.files) void addFiles(e.target.files); e.target.value = '' }} />
          <div className="composer-settings">
            <Picker
              className="composer-account"
              value={pickerValueFor(accountRouting, rawProvider, accountId)}
              title={t('Compte')}
              valueLabel={account ? (accountRouting === 'auto' ? `${rawProvider === 'antigravity' ? 'Google' : 'Claude'} (auto) · ${accountDisplayName(account)}` : account.label) : t('Aucun compte', 'No account')}
              width={340}
              align="right"
              disabled={!!sessionId && (localWork || !!stopping || !!summary?.transition || !!summary?.heldElsewhere || (busy && !google && !anyAccountEnabled))}
              trigger={
                <span className="trigger-content">
                  <Badge account={account} size={16} />
                  <span className="composer-picker-label composer-account-label">{account?.label ?? t('Compte')}</span>
                  {accountRouting === 'auto' && account && <span className="composer-account-auto" aria-hidden="true">Auto</span>}
                </span>
              }
              options={google && account?.loggedIn
                ? [...accountOptions, { value: cloudAction, section: t('Cloud Google', 'Google Cloud'), label: text.trim() ? t('Copier le texte et ouvrir Google Remote Agents', 'Copy text and open Google Remote Agents') : t('Ouvrir Google Remote Agents', 'Open Google Remote Agents'), hint: t('Choisis le dépôt et les specs dans ton projet distant.', 'Choose the repository and specs in your remote project.') }]
                : accountOptions}
              onChange={v => { if (v === cloudAction) { void openGoogleCloud(); return } const next = resolveAccountPick(v); if (next) change(next) }}
            />
            <Picker
              className="composer-model"
              value={model}
              title={google ? t('Modèles Gemini', 'Gemini models') : apiAccount ? (account?.provider === 'experiential' ? t('Modèles Experiential', 'Experiential models') : t('Modèles Abliteration', 'Abliteration models')) : t(isCodex ? 'Modèles OpenAI' : 'Modèles Claude')}
              valueLabel={modelLabel(model, account)}
              width={340}
              align="right"
              trigger={<span className="trigger-content"><span className="composer-picker-label">{modelLabel(model, account)}</span></span>}
              options={modelOptions}
              onChange={v => {
                const option = account?.models?.find(m => m.value === v)
                change({ model: v, ...(option?.efforts?.length && !option.efforts.includes(effort) ? { effort: option.defaultEffort ?? option.efforts[0] } : {}) })
              }}
            />
            <Picker
              className="composer-effort"
              value={effort}
              title={t('Effort')}
              valueLabel={t(EFFORT_LABELS[effort] ?? effort)}
              width={200}
              align="right"
              disabled={(isCodex || google || apiAccount) && !efforts.length}
              trigger={<span className="trigger-content"><IconGauge className="composer-effort-icon" width={14} height={14} aria-hidden="true" /><span className="composer-picker-label composer-effort-label">{t(EFFORT_LABELS[effort] ?? effort)}</span></span>}
              options={efforts.map(e => ({ value: e, label: t(EFFORT_LABELS[e] ?? e) }))}
              onChange={v => change({ effort: v as Effort })}
            />
            {!google && providerOf(account) === 'claude' && (
              <FastModeToggle account={account} model={model} checked={fastMode} status={summary?.fastModeStatus} pending={fastPending} onChange={enabled => {
                if (!sessionId) { setNewDraft({ fastMode: enabled }); return }
                setFastChanging(key)
                void setConversationFastMode(sessionId, enabled).catch(e => toast(errorText(e))).finally(() => setFastChanging(c => c === key ? null : c))
              }} />
            )}
            <Picker
              className="composer-permissions"
              value={mode}
              title={t('Permissions')}
              valueLabel={modeLabel}
              width={300}
              align="right"
              trigger={<span className="trigger-content"><ModeIcon className="composer-permissions-icon" width={14} height={14} aria-hidden="true" /><span className="composer-picker-label composer-permissions-label">{modeLabel}</span></span>}
              options={modes.map(m => ({ value: m.value, label: t(m.label), hint: t(m.hint) }))}
              onChange={v => change({ permissionMode: v as PermissionMode })}
            />
          </div>
          <div className="composer-actions">
            {sessionId && (busy || stopping === 'foreground') && (
              <button type="button" className="send stop" title={t('Arrêter (Échap)')} aria-label={t('Arrêter la réponse', 'Stop response')} disabled={!!stopping} aria-busy={!!stopping} onClick={() => void interrupt(sessionId)}>
                <IconStop width={14} height={14} />
              </button>
            )}
            {(!sessionId || (!busy && stopping !== 'foreground') || (busy && !stopping && (!!text.trim() || !!images.length || !!files.length))) && (
              <button type="button" className="send" data-jarvis-action="composer-send" title={t('Envoyer (Entrée)')} aria-label={t('Envoyer le message', 'Send message')} disabled={sending || stopping === 'local' || fastPending || imagesPending || imagesFailed || filesPending || filesFailed || (!text.trim() && !images.length && !files.length)} onClick={e => void submit(e.nativeEvent.isTrusted)}>
                <IconArrowUp width={15} height={15} />
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  )
}

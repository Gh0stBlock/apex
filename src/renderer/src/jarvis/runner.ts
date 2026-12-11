// Executes validated plans with the same store functions as clicks (spec 5.3 to 5.10).
// Exactly-once: utterances are processed in arrival order, one card at a time, the target and
// new-conversation input are captured at command time, and a `dispatched` latch guards the single send.
import { conversationActivity } from '../../../shared/activity'
import { conversationFolder, conversationFolderLabel, conversationFolders, type ConversationFolderId } from '../../../shared/categories'
import type { JarvisApi } from '../../../shared/jarvis/api'
import { groundedMessage } from '../../../shared/jarvis/cloud'
import { filterSpeech, fold, speechTitle } from '../../../shared/jarvis/fold'
import { parse } from '../../../shared/jarvis/grammar'
import { caption, planUtterance, SAY, type Card, type Plan, type PlanContext, type PlanSession } from '../../../shared/jarvis/plan'
import type { JarvisMessage, JarvisOutcome, JarvisUtteranceContext, JarvisView } from '../../../shared/jarvis/types'
import type { BrowserAction, InterruptScope, NewSessionInput, PermissionDecision, SessionPatch } from '../../../shared/types'
import type { AppState, NewDraft } from '../store'
import { clickAllowed, clickLabel, findClickTargets, refusedClick } from './click'
import { statusGroups, statusLine } from './digest'
import { jarvisState, setJarvis, type PendingCard } from './state'

export interface RunnerActions {
  revealConversation(id: string): Promise<void>
  select(id: string | null): Promise<void>
  newSession(folder?: ConversationFolderId): void
  setNewDraft(patch: Partial<NewDraft>): void
  updateSessionStrict(id: string, patch: SessionPatch): Promise<void>
  placeInFolderStrict(id: string, folder: ConversationFolderId): Promise<void>
  respondStrict(id: string, requestId: string, decision: PermissionDecision): Promise<void>
  forkSessionStrict(id: string): Promise<string>
  interruptStrict(id: string, scope: InterruptScope): Promise<void>
  setSearch(text: string): void
  toggleArchived(): void
  openConversations(): void
  openProjects(id?: string | null): void
  setCategoryCollapsed(folder: ConversationFolderId, value: boolean): Promise<void>
  openAccounts(open: boolean): void
  openActivity(open: boolean): void
  openDesignPalette(open: boolean): void
  toggleBrowser(): void
  openLocalServer(id: string, port: number): Promise<void>
  loadEarlier(id: string): Promise<void>
}
export interface RunnerApi {
  send(id: string, text: string, images: [], files: []): Promise<void>
  start(input: NewSessionInput, text: string, images: [], files: []): Promise<string>
  browserCommand(id: string, action: BrowserAction): Promise<unknown>
  setUnread(id: string, unread: boolean): Promise<void>
  detach(id: string): Promise<void>
  openArtifacts(url?: string): Promise<void>
  localServers(id: string): Promise<{ servers?: { port: number; listening?: boolean }[] } | unknown>
}
export interface RunnerDom {
  visibleOrder(): string[]
  scroll(where: 'top' | 'bottom'): boolean
  clickMarker(name: string): boolean
  revealFolder(id: string): void
  document(): Document | null
}
export interface RunnerDeps {
  jarvis: Pick<JarvisApi, 'outcome' | 'speak' | 'summary' | 'interpret' | 'focusWindow' | 'sessionWaiting'> & Partial<Pick<JarvisApi, 'understand'>>
  api: RunnerApi
  app(): AppState
  actions: RunnerActions
  drafts: { get(owner: string): string; edit(owner: string, text: string): void }
  dom: RunnerDom
  listeningPorts(snapshot: unknown): number[]
  timers?: { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(handle: unknown): void; now(): number }
  uuid?(): string
}

const OK: JarvisOutcome = { say: 'OK', followUp: true }
const INACTIVE = new Set(['off', 'error', 'paused', 'call'])
/** The only actions a cloud (Claude) interpretation may trigger: read-only navigation inside Apex. */
const CLOUD_NAV = new Set<string>([
  'openConversation', 'showFolder', 'status', 'digest', 'summarize', 'next', 'previous', 'scrollTop', 'scrollBottom',
  'search', 'clearSearch', 'backToConversations', 'closePanel', 'showArchived', 'hideArchived', 'openActivity', 'openProjects', 'openProject', 'loadEarlier'
])
const DRAFT_REST_KEYS = ['model', 'effort', 'permissionMode', 'fastMode', 'cwd', 'projectId'] as const
const BROWSER_ACTIONS: Record<string, (plan: Extract<Plan, { kind: 'nav' }>) => BrowserAction> = {
  browserNewTab: () => ({ kind: 'new' }),
  browserBack: () => ({ kind: 'back' }),
  browserForward: () => ({ kind: 'forward' }),
  browserReload: () => ({ kind: 'reload' }),
  browserZoomIn: () => ({ kind: 'zoom', direction: 1 }),
  browserZoomOut: () => ({ kind: 'zoom', direction: -1 }),
  browserFind: p => ({ kind: 'find', query: (p.text ?? '').slice(0, 200) }),
  browserNavigate: p => ({ kind: 'navigate', url: p.url ?? '' })
}

const isInactive = (view: JarvisView | null | undefined) => !view || INACTIVE.has(view.status)
const isSendConfirm = (parsed: ReturnType<typeof parse>) => (parsed.kind === 'control' && parsed.control === 'confirm') || (parsed.kind === 'nav' && parsed.action === 'sendDraft')
const pickDraft = (d: NewDraft): Partial<NewDraft> => ({
  accountId: d.accountId, model: d.model, effort: d.effort, permissionMode: d.permissionMode,
  fastMode: d.fastMode, cwd: d.cwd, projectId: d.projectId, categoryOverride: d.categoryOverride
})

export class JarvisRunner {
  private chain: Promise<void> = Promise.resolve()
  private cardTimer: unknown = null
  private captionId = 0
  /** When the last card was sent, cancelled or expired: a late "envoie" then does nothing. */
  private lastCardEnd = Number.NEGATIVE_INFINITY
  /** Draft as it was before a new-conversation card changed it (restored if the card is cancelled). */
  private draftBeforeCard: Partial<NewDraft> | undefined
  /** Context of the utterance being processed (focus decides where the card is visible). */
  private current: JarvisUtteranceContext | undefined
  private suggestion: { plan: Plan; message: JarvisUtteranceContext; expires: number } | undefined
  private lifecycleEpoch = 0
  private utteranceEpoch = 0
  private lastVoiceTarget: string | null = null
  private pendingQuestion: { text: string; expires: number } | undefined
  private readonly timers: NonNullable<RunnerDeps['timers']>
  private readonly uuid: () => string

  constructor(private readonly deps: RunnerDeps) {
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: h => window.clearTimeout(h as number), now: () => Date.now() }
    this.uuid = deps.uuid ?? (() => crypto.randomUUID())
  }

  /** Messages from main, strictly in arrival order. */
  receive(message: JarvisMessage): Promise<void> {
    if (message.kind === 'view') {
      setJarvis({ view: message.view })
      if (INACTIVE.has(message.view.status)) { this.lifecycleEpoch++; this.suggestion = undefined; this.pendingQuestion = undefined; this.cancelCard(false) }
      return this.chain
    }
    if (message.kind === 'announced') return this.chain
    const lifecycle = this.lifecycleEpoch, utterance = ++this.utteranceEpoch
    this.chain = this.chain
      .then(() => lifecycle === this.lifecycleEpoch ? this.process(message.text, message.context, lifecycle, utterance) : undefined)
      .catch(() => this.outcome({ say: 'Pas compris.' }))
    return this.chain
  }

  private outcome(outcome: JarvisOutcome): Promise<void> { return this.deps.jarvis.outcome(outcome).catch(() => undefined) }
  private focus(): Promise<void> { return this.deps.jarvis.focusWindow().catch(() => undefined) }
  private speak(text: string): Promise<void> { return this.deps.jarvis.speak(text).catch(() => undefined) }
  private clearCard(cardId: string): void { setJarvis(c => c.card?.id === cardId ? { card: undefined } : {}) }
  private clearCardTimer(): void { if (this.cardTimer !== null) { this.timers.clearTimeout(this.cardTimer); this.cardTimer = null } }
  private appendDraft(owner: string, text: string, sep = '\n'): void {
    const current = this.deps.drafts.get(owner)
    this.deps.drafts.edit(owner, current ? `${current.replace(/\s+$/, '')}${sep}${text}` : text)
  }
  private showCaption(text: string | undefined): void {
    if (!text) return
    const id = ++this.captionId
    setJarvis({ caption: { text, id } })
    this.timers.setTimeout(() => { if (jarvisState().caption?.id === id) setJarvis({ caption: undefined }) }, 3000)
  }

  // ---- context ----

  context(message: JarvisUtteranceContext, overrides: Record<string, string> = {}): PlanContext {
    const s = this.deps.app()
    const folders = conversationFolders(s.prefs.customFolders).map(f => ({ id: f.id, label: f.name }))
    const sessions: PlanSession[] = s.sessions.map(summary => {
      const status = s.statuses[summary.id] ?? summary.status
      const folderId = conversationFolder(summary, s.prefs.customFolders)
      return {
        id: summary.id, title: summary.title, cwd: summary.cwd, archived: summary.archived, lastActivityAt: summary.lastActivityAt,
        accountId: summary.accountId, model: summary.model, effort: summary.effort, permissionMode: summary.permissionMode,
        fastMode: summary.fastMode, provider: summary.provider, projectId: summary.projectId, status, folderId,
        folderLabel: conversationFolderLabel(folderId, s.prefs.customFolders),
        projectName: s.projects.find(p => p.id === summary.projectId)?.name,
        busy: status === 'running' || status === 'waiting' || status === 'starting'
          || conversationActivity(summary, { status, background: s.backgrounds[summary.id] }).canStopLocal || !!s.stopping[summary.id]
      }
    })
    const detached = message.appFocused && !message.mainFocused && message.focusedSessionId
    const shownId = detached ? message.focusedSessionId : s.activeId
    const shown: PlanContext['shown'] = shownId && sessions.some(item => item.id === shownId) ? { kind: 'session', id: shownId } : { kind: 'draft' }
    return {
      now: this.timers.now(), wake: message.wake, followUp: message.followUp, alwaysListening: message.alwaysListening,
      announcedSessionId: message.announcedSessionId, appFocused: message.appFocused, mainFocused: message.mainFocused,
      sessions, accounts: s.accounts, defaultModel: s.prefs.defaultModel, folders,
      projects: s.projects.map(p => ({ id: p.id, name: p.name, ...(p.cwd ? { cwd: p.cwd } : {}) })),
      recentCwds: s.prefs.recentCwds ?? [], shown, draft: pickDraft(s.newDraft) as PlanContext['draft'],
      pendingRequest: id => { const req = s.convs[id]?.pending?.at(-1); return req ? { requestId: req.requestId, toolName: req.toolName } : undefined },
      countdownSeconds: jarvisState().view?.prefs.countdownSeconds ?? 3,
      overrides
    }
  }

  // ---- processing ----

  private async process(text: string, message: JarvisUtteranceContext, lifecycle: number, utterance: number): Promise<void> {
    this.current = message
    const ui = jarvisState()
    const parsed = parse(text, { wake: message.wake || message.alwaysListening === true })
    if (this.suggestion) {
      const suggestion = this.suggestion
      this.suggestion = undefined
      if (this.timers.now() < suggestion.expires && parsed.kind === 'control' && parsed.control === 'confirm') return this.run(suggestion.plan, suggestion.message, {})
      if (parsed.kind === 'control' && parsed.control === 'cancel') return this.outcome({ say: 'Annulé.' })
    }
    // A pending card: "envoie" / "vas-y" sends now, "annule" cancels, another instruction waits.
    if (ui.card && !ui.card.dispatched) {
      if (isSendConfirm(parsed)) return this.dispatch(ui.card.id)
      if ((parsed.kind === 'control' && parsed.control === 'cancel') || ui.card.askedConfirm) { this.cancelCard(true); return }
      return this.outcome({ say: 'Une à la fois.', followUp: true })
    }
    // Spec 5.9: a second "envoie" after the card went out (or was cancelled) does nothing.
    if (this.timers.now() - this.lastCardEnd < 10_000 && isSendConfirm(parsed)) return
    // A pending choice: "la deuxième", a distinguishing word, or "annule".
    if (ui.choice) {
      const pending = ui.choice
      if (parsed.kind === 'control' && parsed.control === 'cancel') { setJarvis({ choice: undefined }); return this.outcome({ say: 'Annulé.' }) }
      const idx = parsed.kind === 'choice' ? parsed.index : distinguishingOption(text, pending.choice.options.map(o => o.label))
      const option = parsed.kind === 'choice' ? (idx === -1 ? pending.choice.options.at(-1) : pending.choice.options[idx]) : idx >= 0 ? pending.choice.options[idx] : undefined
      setJarvis({ choice: undefined })
      if (parsed.kind === 'choice' || option) {
        if (!option) return
        if (pending.choice.slot === 'click' && pending.clickTargets) {
          const target = pending.clickTargets[pending.choice.options.indexOf(option)]
          if (target && clickAllowed(target)) { (target as HTMLElement).click(); return this.outcome(OK) }
          return this.outcome({ say: 'Pas trouvé.' })
        }
        const overrides = { ...pending.overrides, [pending.choice.slot]: option.id }
        return this.run(planUtterance(pending.text, this.context(pending.context, overrides)), pending.context, overrides)
      }
    }
    // "La deuxième" on the digest list opens that conversation.
    if (parsed.kind === 'choice' && ui.digest?.length) {
      const row = parsed.index === -1 ? ui.digest.at(-1) : ui.digest[parsed.index]
      if (row) { await this.openConversation(row.sessionId, true); return this.outcome(OK) }
    }
    const context = this.context(message)
    // A spoken cancel while Jarvis waits for a clarification stays on this Mac: nothing goes to Claude.
    if (this.pendingQuestion && parsed.kind === 'control' && parsed.control === 'cancel') { this.pendingQuestion = undefined; return this.outcome({ say: 'Annulé.' }) }
    const uncertain = !message.wake && (
      (parsed.kind === 'compound' && !!parsed.message && !parsed.explicitSend)
      || (parsed.kind === 'unknown' && !!message.announcedSessionId && !/^(?:merge|relance|corrige|continue|reprends|verifie|lance|ajoute|fais)\b/.test(fold(text)))
      || /^mais\b/.test(fold(text))
    )
    // The deterministic local grammar always runs first; Claude only helps with what it did not understand.
    const plan: Plan = uncertain ? { kind: 'ignore' } : planUtterance(text, context)
    const understoodLocally = !(plan.kind === 'ignore' || (plan.kind === 'say' && (plan.say === SAY.notUnderstood || plan.say === SAY.notFound)))
    const clarifying = !!this.pendingQuestion && this.timers.now() < this.pendingQuestion.expires
    if (this.deps.jarvis.understand && parsed.kind !== 'never' && (clarifying || (!understoodLocally && parsed.kind !== 'control'))) {
      const pending = this.pendingQuestion
      this.pendingQuestion = undefined
      const input = pending && this.timers.now() < pending.expires ? `${pending.text}\nRéponse : ${text}` : text
      const answer = await this.deps.jarvis.understand({
        text: input, shownId: context.shown.kind === 'session' ? context.shown.id : null,
        announcedId: message.announcedSessionId ?? null, lastId: this.lastVoiceTarget
      }).catch(() => null)
      if (lifecycle !== this.lifecycleEpoch || isInactive(jarvisState().view)) return
      if (!answer) return this.outcome({ say: 'Je n’ai pas pu traiter la demande. Vérifie le compte Claude et la connexion.', followUp: true })
      if (answer.kind === 'ask') {
        this.pendingQuestion = { text: input, expires: this.timers.now() + 20_000 }
        return this.outcome({ say: filterSpeech(answer.question, 'Laquelle ?'), followUp: true })
      }
      if (answer.kind === 'open') {
        if (!context.sessions.some(s => s.id === answer.id)) return
        this.lastVoiceTarget = answer.id
        return this.run({ kind: 'nav', action: 'openConversation', sessionId: answer.id }, message, {})
      }
      if (answer.kind === 'send') {
        const target = context.sessions.find(s => s.id === answer.id)
        if (!target || target.archived || !groundedMessage(input, answer.text)) return
        this.lastVoiceTarget = target.id
        // A cloud interpretation never sends on its own: the card always waits for a spoken "envoie".
        return this.apply({ kind: 'apply', target: { kind: 'session', id: target.id }, labels: [], text: input, card: { target: { kind: 'session', id: target.id, title: target.title }, notes: [], labels: [], message: answer.text, countdown: this.countdown(message), confirm: true } })
      }
      // Claude may only steer read-only navigation; every mutation needs the local grammar.
      const proposed = parse(answer.command, { wake: message.wake || message.alwaysListening === true })
      const planned = proposed.kind === 'nav' && CLOUD_NAV.has(proposed.action) ? planUtterance(answer.command, context) : undefined
      if (!planned || planned.kind !== 'nav' || !CLOUD_NAV.has(planned.action)) return this.outcome({ say: 'Ça, je ne le fais pas à la voix.' })
      return this.run(planned, message, {})
    }
    if (plan.kind === 'ignore' || (plan.kind === 'say' && plan.say === SAY.notUnderstood)) {
      const candidate = message.localInterpretation ?? await this.deps.jarvis.interpret(text).catch(() => null)
      if (lifecycle !== this.lifecycleEpoch || utterance !== this.utteranceEpoch || !candidate || isInactive(jarvisState().view)) return
      const interpreted = parse(candidate, { wake: true })
      // The model suggests a command; it never executes or grants permissions.
      if (interpreted.kind !== 'nav' && interpreted.kind !== 'compound') return
      if (interpreted.kind === 'nav' && ['click', 'sendDraft', 'deny', 'stopLocal'].includes(interpreted.action)) return
      if (interpreted.kind === 'compound' && interpreted.message && !fold(text).includes(fold(interpreted.message))) return
      const proposed = planUtterance(candidate, { ...context, wake: true })
      if (proposed.kind !== 'nav' && proposed.kind !== 'apply' && proposed.kind !== 'choice') return
      this.suggestion = { plan: proposed, message, expires: this.timers.now() + 12_000 }
      this.showCaption(`Proposition : ${candidate}`)
      return this.outcome({ say: `Tu veux : ${filterSpeech(candidate, 'cette action')} ?`, followUp: true })
    }
    await this.run(plan, message, {})
  }

  private async run(plan: Plan, message: JarvisUtteranceContext, overrides: Record<string, string>): Promise<void> {
    switch (plan.kind) {
      case 'ignore': return
      case 'say': return this.outcome({ say: plan.say, followUp: true })
      case 'control':
        if (plan.control === 'close') return this.outcome({ closeFollowUp: true })
        if (plan.control === 'cancel' && jarvisState().card) this.cancelCard(true)
        return
      case 'pick': if (message.wake) await this.outcome({ say: 'Pas compris.' }); return
      case 'choice': {
        const options = plan.choice.options.slice(0, 3)
        setJarvis({ choice: { choice: { ...plan.choice, options }, text: plan.text, context: message, overrides } })
        return this.outcome({ say: `Laquelle ? ${options.map(o => speechTitle(o.label)).join(' ou ')} ?`, followUp: true })
      }
      case 'nav': return this.nav(plan, message)
      case 'apply': return this.apply(plan)
    }
  }

  private async openConversation(id: string, focus: boolean): Promise<void> {
    await this.deps.actions.revealConversation(id)
    if (focus) await this.focus()
  }

  private async nav(plan: Extract<Plan, { kind: 'nav' }>, message: JarvisUtteranceContext): Promise<void> {
    const a = this.deps.actions, s = this.deps.app(), id = plan.sessionId
    const done = () => this.outcome(OK), fail = (say: string) => this.outcome({ say, followUp: true })
    try {
      switch (plan.action) {
        case 'openConversation': if (!id) return fail('Pas trouvé.'); await this.openConversation(id, true); return done()
        case 'next': case 'previous': {
          const order = this.deps.dom.visibleOrder(), index = s.activeId ? order.indexOf(s.activeId) : -1
          const next = order[plan.action === 'next' ? index + 1 : index < 0 ? order.length - 1 : index - 1]
          if (!next) return fail('Pas trouvé.')
          await this.openConversation(next, false); return done()
        }
        case 'newConversation':
          a.newSession(plan.folderId as ConversationFolderId | undefined)
          if (plan.text) this.appendDraft('new', plan.text)
          return done()
        case 'showFolder': {
          const folder = plan.folderId as ConversationFolderId
          a.setSearch(''); if (s.showArchived) a.toggleArchived(); a.openConversations()
          await a.setCategoryCollapsed(folder, false)
          this.deps.dom.revealFolder(folder)
          if (plan.focus) await this.focus()
          return done()
        }
        case 'foldFolder': await a.setCategoryCollapsed(plan.folderId as ConversationFolderId, true); return done()
        case 'search': a.setSearch(plan.text ?? ''); return done()
        case 'clearSearch': a.setSearch(''); return done()
        case 'showArchived': if (!s.showArchived) a.toggleArchived(); return done()
        case 'hideArchived': if (s.showArchived) a.toggleArchived(); return done()
        case 'openProjects': a.openProjects(null); await this.focus(); return done()
        case 'openProject': a.openProjects(plan.projectId ?? null); await this.focus(); return done()
        case 'backToConversations': a.openConversations(); return done()
        case 'openSettings': a.openAccounts(true); await this.focus(); return done()
        case 'openActivity': a.openActivity(true); await this.focus(); return done()
        case 'openArtifacts': await this.deps.api.openArtifacts(); return done()
        case 'openDesign': a.openDesignPalette(true); await this.focus(); return done()
        case 'closePanel':
          if (s.accountsOpen) a.openAccounts(false)
          else if (s.activityOpen) a.openActivity(false)
          else if (s.designPaletteOpen) a.openDesignPalette(false)
          else if (s.browserOpen) a.toggleBrowser()
          else return fail('Pas trouvé.')
          return done()
        case 'browserOpen': if (!s.browserOpen) a.toggleBrowser(); await this.focus(); return done()
        case 'browserClose': if (s.browserOpen) a.toggleBrowser(); return done()
        case 'browserNewTab': case 'browserBack': case 'browserForward': case 'browserReload':
        case 'browserZoomIn': case 'browserZoomOut': case 'browserFind': case 'browserNavigate':
          if (!s.browserOpen) a.toggleBrowser()
          await this.deps.api.browserCommand(s.activeId ?? 'workspace', BROWSER_ACTIONS[plan.action](plan))
          return done()
        case 'openLocalServer': {
          if (!s.activeId) return fail('Pas trouvé.')
          const ports = this.deps.listeningPorts(await this.deps.api.localServers(s.activeId))
          if (!ports.length) return fail('Pas trouvé.')
          await a.openLocalServer(s.activeId, ports[0]); return done()
        }
        case 'scrollTop': return this.deps.dom.scroll('top') ? done() : fail('Pas trouvé.')
        case 'scrollBottom': return this.deps.dom.scroll('bottom') ? done() : fail('Pas trouvé.')
        case 'loadEarlier': if (!s.activeId) return fail('Pas trouvé.'); await a.loadEarlier(s.activeId); return done()
        case 'markAllSeen': return this.deps.dom.clickMarker('mark-all-seen') ? done() : fail('Rien à marquer.')
        case 'markRead': case 'markUnread': await this.deps.api.setUnread(id!, plan.action === 'markUnread'); return done()
        case 'detach': await this.deps.api.detach(id!); return done()
        case 'write': {
          const addition = (plan.text ?? '').trim()
          if (!addition) return fail('Pas compris.')
          this.appendDraft(s.activeId ?? 'new', addition, ' ')
          return done()
        }
        case 'sendDraft': return this.deps.dom.clickMarker('composer-send') ? done() : fail('Rien à envoyer.')
        case 'stopResponse': await a.interruptStrict(id!, 'foreground'); return done()
        case 'stopLocal':
          return this.showCard({ target: { kind: 'session', id: id!, title: s.sessions.find(x => x.id === id)?.title ?? 'Conversation' }, notes: ['Arrêt du travail local'], labels: ['Arrêter le travail local'], countdown: this.countdown(message), confirm: !message.wake && !message.appFocused, stopLocal: true })
        case 'deny': await a.respondStrict(id!, plan.text!, { behavior: 'deny' }); return done()
        case 'pin': case 'unpin': await a.updateSessionStrict(id!, { pinned: plan.action === 'pin' }); return done()
        case 'archive': case 'unarchive': await a.updateSessionStrict(id!, { archived: plan.action === 'archive' }); return done()
        case 'rename': if (!plan.text) return fail('Pas compris.'); await a.updateSessionStrict(id!, { title: plan.text }); return done()
        case 'placeFolder': await a.placeInFolderStrict(id!, plan.folderId as ConversationFolderId); return done()
        case 'autoFolder': await a.updateSessionStrict(id!, { categoryOverride: null }); return done()
        case 'fork': await a.forkSessionStrict(id!); return done()
        case 'status':
          await this.speak(statusLine(statusGroups(s.sessions, s.statuses, s.unread, s.attentionErrors)))
          return this.outcome({ followUp: true })
        case 'digest': return this.digest()
        case 'summarize': {
          const summary = await this.deps.jarvis.summary(id!).catch(() => null)
          const title = speechTitle(s.sessions.find(x => x.id === id)?.title ?? 'Conversation')
          await this.speak(summary ? `${title} : ${summary}` : `${title} : rien à résumer.`)
          return this.outcome({ followUp: true })
        }
        case 'click': {
          const doc = this.deps.dom.document()
          if (!doc) return fail('Pas trouvé.')
          if (refusedClick(doc, plan.text ?? '')) return fail('Ça, je ne le fais pas à la voix.')
          const targets = findClickTargets(doc, plan.text ?? '')
          if (!targets.length) return fail('Pas trouvé.')
          if (targets.length === 1) { (targets[0] as HTMLElement).click(); return done() }
          const options = targets.slice(0, 3).map((el, i) => ({ id: String(i), label: clickLabel(el) }))
          setJarvis({ choice: { choice: { slot: 'click', options }, text: '', context: message, overrides: {}, clickTargets: targets.slice(0, 3) } })
          return this.outcome({ say: `Laquelle ? ${options.map(o => o.label).join(' ou ')} ?`, followUp: true })
        }
        default: { const exhaustive: never = plan.action; void exhaustive; return fail('Pas compris.') }
      }
    } catch (error) {
      await this.outcome({ say: shortError(error), followUp: true })
    }
  }

  private countdown(message: JarvisUtteranceContext): number {
    const seconds = jarvisState().view?.prefs.countdownSeconds ?? 3
    return !message.wake && seconds === 0 ? 3 : seconds
  }

  private async apply(plan: Extract<Plan, { kind: 'apply' }>): Promise<void> {
    const a = this.deps.actions
    // The engine can approve a newly pending request while switching to bypass mode.
    // A renderer-side waiting check cannot close that race across IPC and engine awaits.
    // Never by voice: switching a conversation, a draft or a new conversation to bypass mode.
    if (plan.patch?.permissionMode === 'bypassPermissions' || plan.card?.patch?.permissionMode === 'bypassPermissions' || plan.draft?.permissionMode === 'bypassPermissions') {
      return this.outcome({ say: 'Choisis le mode sans permission manuellement.', followUp: true })
    }
    this.showCaption(caption(plan))
    if (plan.target.kind === 'draft') {
      const snapshot = pickDraft(this.deps.app().newDraft)
      if (plan.newConversation) a.newSession(plan.draft?.categoryOverride as ConversationFolderId | undefined)
      const draft = plan.draft ?? {}
      // An account change resets model and effort (store.ts setNewDraft): account first, then the rest.
      if (draft.accountId) a.setNewDraft({ accountId: draft.accountId })
      const rest: Partial<NewDraft> = {}
      for (const k of DRAFT_REST_KEYS) if (draft[k] !== undefined) (rest as Record<string, unknown>)[k] = draft[k]
      if (Object.keys(rest).length) a.setNewDraft(rest)
      const result = this.deps.app().newDraft
      const mismatch = (Object.keys(rest) as (keyof NewDraft)[]).some(k => result[k] !== rest[k]) || (draft.accountId !== undefined && result.accountId !== draft.accountId)
      if (mismatch) return this.outcome({ say: 'Réglage refusé pour ce compte.', followUp: true })
      if (!plan.card) return this.outcome(OK)
      // The new-conversation input is captured now, from the draft exactly as the pickers show it.
      if (!result.cwd || !result.accountId) return this.outcome({ say: result.cwd ? 'Aucun compte choisi.' : 'Dossier introuvable.', followUp: true })
      const input: NewSessionInput = {
        cwd: result.cwd, accountId: result.accountId, model: result.model, effort: result.effort, permissionMode: result.permissionMode, fastMode: result.fastMode === true,
        ...(result.projectId ? { projectId: result.projectId } : {}), ...(result.categoryOverride ? { categoryOverride: result.categoryOverride } : {})
      }
      if (plan.card.target.kind === 'new' && input.permissionMode === 'bypassPermissions') {
        // A voice-started conversation never runs without permissions, even when the draft already says so.
        this.draftBeforeCard = snapshot; this.restoreDraft()
        return this.outcome({ say: 'Choisis le mode sans permission manuellement.', followUp: true })
      }
      const card: Card = { ...plan.card, target: plan.card.target.kind === 'new' ? { kind: 'new', input, label: plan.card.target.label } : plan.card.target }
      if (jarvisState().card && !jarvisState().card!.dispatched) return this.outcome({ say: 'Une à la fois.', followUp: true })
      this.draftBeforeCard = snapshot
      return this.showCard(card)
    }
    if (plan.patch && Object.keys(plan.patch).length) {
      try { await a.updateSessionStrict(plan.target.id, plan.patch) }
      catch (error) { return this.outcome({ say: shortError(error), followUp: true }) }
    }
    if (plan.card) return this.showCard(plan.card)
    await this.outcome(OK)
  }

  // ---- the pending card ----

  private async showCard(card: Card): Promise<void> {
    if (jarvisState().card && !jarvisState().card!.dispatched) return this.outcome({ say: 'Une à la fois.', followUp: true })
    const id = this.uuid()
    // The card shows in the main window: bring it forward when an addressed command came from elsewhere.
    if (!card.confirm && this.current && !this.current.mainFocused) await this.focus()
    const pending: PendingCard = { id, card, deadline: card.confirm ? null : this.timers.now() + card.countdown * 1000, dispatched: false, askedConfirm: card.confirm }
    setJarvis({ card: pending })
    if (card.confirm) {
      const words = (card.message ?? (card.stopLocal ? 'Arrêter le travail local' : '')).split(/\s+/).slice(0, 6).join(' ')
      await this.outcome({ say: `Envoyer : « ${filterSpeech(words, 'ce message')} » ?`, followUp: true })
      // No answer inside the window: nothing is sent.
      this.cardTimer = this.timers.setTimeout(() => { if (jarvisState().card?.id === id && !jarvisState().card!.dispatched) this.cancelCard(false) }, 12_000)
      return
    }
    await this.outcome({ sound: 'pending', followUp: true })
    if (card.countdown <= 0) return this.dispatch(id)
    this.cardTimer = this.timers.setTimeout(() => { void this.dispatch(id) }, card.countdown * 1000)
  }

  /** Esc, "annule", "Annuler", Jarvis off: nothing is sent. */
  cancelCard(say: boolean): void {
    const card = jarvisState().card
    if (!card || card.dispatched) return
    this.clearCardTimer()
    setJarvis({ card: undefined })
    this.lastCardEnd = this.timers.now()
    this.restoreDraft()
    if (say) void this.outcome({ say: 'Annulé.' })
  }

  private restoreDraft(): void {
    const before = this.draftBeforeCard
    this.draftBeforeCard = undefined
    if (!before) return
    if (before.accountId) this.deps.actions.setNewDraft({ accountId: before.accountId })
    const { accountId: _account, ...rest } = before
    void _account
    this.deps.actions.setNewDraft(rest)
  }

  /** "Modifier": stops the countdown, opens the target and appends the text to its composer draft. */
  async editCard(): Promise<void> {
    const pending = jarvisState().card
    if (!pending || pending.dispatched) return
    this.cancelCard(false)
    const owner = pending.card.target.kind === 'session' ? pending.card.target.id : 'new'
    if (pending.card.target.kind === 'session') await this.deps.actions.revealConversation(pending.card.target.id).catch(() => undefined)
    else this.deps.actions.select(null)
    if (pending.card.message) this.appendDraft(owner, pending.card.message)
  }

  /** Exactly one send or start per card, never retried. */
  async dispatch(cardId: string): Promise<void> {
    const pending = jarvisState().card
    if (!pending || pending.id !== cardId || pending.dispatched) return
    this.clearCardTimer()
    const s = this.deps.app(), view = jarvisState().view, card = pending.card
    const abort = (say: string) => { setJarvis({ card: undefined }); this.lastCardEnd = this.timers.now(); this.restoreDraft(); void this.outcome({ say }) }
    if (!view || view.status === 'off' || view.status === 'error') return abort('Annulé.')
    let accountId: string | null | undefined
    if (card.target.kind === 'session') {
      const targetId = card.target.id, summary = s.sessions.find(x => x.id === targetId)
      if (!summary) return abort('Pas trouvé.')
      if (summary.heldElsewhere) return abort('Ouverte ailleurs.')
      accountId = card.patch?.accountId ?? summary.accountId
      if (card.patch?.permissionMode === 'bypassPermissions' && ((s.statuses[targetId] ?? summary.status) === 'waiting' || s.convs[targetId]?.pending?.length)) {
        return abort('Pas avec une demande en attente.')
      }
    } else accountId = card.target.input.accountId
    const account = s.accounts.find(x => x.id === accountId)
    if (!account?.loggedIn) return abort(`Compte ${account?.label ?? ''} déconnecté.`.replace('  ', ' '))

    // The latch is set before any await: a second "envoie" or a late timer does nothing.
    setJarvis({ card: { ...pending, dispatched: true } })
    this.lastCardEnd = this.timers.now()
    this.draftBeforeCard = undefined
    try {
      // Main-process check right before switching to "Sans permission" (it would approve pending requests).
      if (card.target.kind === 'session' && card.patch?.permissionMode === 'bypassPermissions' && await this.deps.jarvis.sessionWaiting(card.target.id).catch(() => true)) {
        this.clearCard(cardId)
        return this.outcome({ say: 'Pas avec une demande en attente.' })
      }
      if (card.target.kind === 'session') {
        if (card.patch && Object.keys(card.patch).length) await this.deps.actions.updateSessionStrict(card.target.id, card.patch)
        if (card.stopLocal) await this.deps.actions.interruptStrict(card.target.id, 'local')
        if (card.message) await this.deps.api.send(card.target.id, card.message, [], [])
      } else if (card.message) {
        const id = this.uuid()
        await this.deps.api.start({ ...card.target.input, id }, card.message, [], [])
        void this.deps.actions.select(id)
      }
      this.clearCard(cardId)
      this.lastCardEnd = this.timers.now()
      await this.outcome({ sound: 'ack' })
    } catch {
      this.clearCard(cardId)
      await this.outcome({ say: 'Échec de l’envoi.' })
    }
  }

  // ---- digest ----

  private async digest(): Promise<void> {
    const s = this.deps.app(), groups = statusGroups(s.sessions, s.statuses, s.unread, s.attentionErrors)
    const rows = groups.done.slice(0, 5).map(x => ({ sessionId: x.id, title: x.title, summary: undefined as string | null | undefined }))
    setJarvis({ digest: rows })
    await this.speak(statusLine(groups))
    for (const row of rows) {
      if (jarvisState().digest !== undefined && !jarvisState().digest!.some(x => x.sessionId === row.sessionId)) break
      const summary = await this.deps.jarvis.summary(row.sessionId).catch(() => null)
      setJarvis(cur => ({ digest: cur.digest?.map(x => x.sessionId === row.sessionId ? { ...x, summary } : x) }))
      await this.speak(`${speechTitle(row.title)} : ${summary ?? 'terminé'}.`)
    }
    await this.outcome({ followUp: true })
  }
}

/** A spoken word that names exactly one option ("checkout" among "Fix Stripe checkout" / "Stripe webhook"). */
export function distinguishingOption(text: string, labels: string[]): number {
  const filler = new Set(['la', 'le', 'les', 'l', 'de', 'du', 'des', 'celle', 'celui', 'sur', 'dans', 'pour', 'conversation', 'jarvis', 'jarvi', 'ouvre', 'prends', 'choisis', 'avec'])
  const words = fold(text).split(' ').filter(w => w && !filler.has(w))
  if (!words.length) return -1
  const matches = labels.map((l, index) => ({ index, tokens: fold(l).split(' ') }))
    .filter(({ tokens }) => words.every(w => tokens.some(tok => tok === w || (w.length >= 4 && tok.startsWith(w)))))
  return matches.length === 1 ? matches[0].index : -1
}

function shortError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  if (/navigation/i.test(text)) return 'Navigation changée.'
  if (/réponse en cours|pendant une réponse|busy|occupée|en cours/i.test(text)) return 'Pas pendant une réponse.'
  if (/déconnect|logged out|reconnect/i.test(text)) return 'Compte déconnecté.'
  const short = filterSpeech(text, 'Échec.').split(/(?<=[.!?])\s/)[0]
  return short.length > 90 ? 'Échec.' : short
}

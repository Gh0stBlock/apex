// A fake Apex for tests and for developing the iPhone app: fake engines that answer like Claude,
// stream a draft, ask for approvals on demand, and emit the same events as the real Apex.
// Never touches real accounts or conversations.

import { randomUUID } from 'node:crypto'
import type { Account, ConversationSnapshot, ImageAttachment, Item, ItemPatch, NewSessionInput, PermissionDecision, PermissionRequest, Prefs, RelaisEvent, SessionEvent, SessionPatch, SessionStatus, SessionSummary } from '../../../src/shared/types'
import { applyPatches, buildIndex } from '../../../src/shared/transcript'
import type { ApexPort } from '../src/core'
import type { FolderChange, OrganizeChange } from '../src/validate'
import { conversationFolderName, conversationFolders, folderNameKey, isCustomFolderId, type CustomFolderId } from '../../../src/shared/categories'
import { conversationOrderKey, moveConversationOrder } from '../../../src/shared/conversationOrder'

interface Conv {
  summary: SessionSummary
  items: Item[]
  index: Map<string, number>
  pending: Map<string, PermissionRequest>
  draft: string | null
  limit: { accountId: string; message: string; resetsAt?: number } | null
  failedPrompt: string | null
}

const MODELS = [
  { value: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] as const },
  { value: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'] as const }
]

export class FakeApex implements ApexPort {
  excluded: string[]
  emit: (e: RelaisEvent) => void = () => undefined
  delayMs = 40
  private convs = new Map<string, Conv>()
  private switching = new Set<string>()
  calls: string[] = []
  unguardedIds = new Set<string>()
  account_list: Account[]
  prefs_: Prefs

  constructor(public home: string, opts: { delayMs?: number } = {}) {
    this.excluded = [`${home}/Library`, `${home}/Private/claude-settings`]
    if (opts.delayMs !== undefined) this.delayMs = opts.delayMs
    const usage = { status: 'allowed', fiveHour: { utilization: 0.32, resetsAt: Math.floor(Date.now() / 1000) + 7200 }, sevenDay: { utilization: 0.58, resetsAt: Math.floor(Date.now() / 1000) + 3 * 86400 }, updatedAt: Date.now() }
    this.account_list = [
      { id: 'acct-j', provider: 'claude', label: 'Gmail', letter: 'A', color: '#d97757', kind: 'cli', configDir: null, email: 'alex.test@example.com', loggedIn: true, models: MODELS.map((m) => ({ ...m, efforts: [...m.efforts] })), usage },
      { id: 'acct-n', provider: 'claude', label: 'Work', letter: 'W', color: '#7c9a5c', kind: 'profile', configDir: '/tmp/x', email: 'alex@example.test', loggedIn: true, models: MODELS.map((m) => ({ ...m, efforts: [...m.efforts] })), usage: { ...usage, fiveHour: { utilization: 1, resetsAt: Math.floor(Date.now() / 1000) + 3600 } } },
      { id: 'acct-g', provider: 'codex', label: 'ChatGPT', letter: 'G', color: '#4a7fc1', kind: 'profile', configDir: '/tmp/y', loggedIn: true, models: [{ value: 'gpt-6-astra', label: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] }], defaultModel: 'gpt-6-astra', defaultEffort: 'xhigh' }
    ]
    this.prefs_ = { defaultModel: 'claude-opus-5-5', defaultEffort: 'xhigh', defaultMode: 'bypassPermissions', recentCwds: [], autoSwitch: false, guardConnectors: true, language: 'fr', defaultAccountId: 'acct-j' }
  }

  /** Seeds a conversation with a few turns of realistic content. */
  seed(cwd: string, title: string, accountId = 'acct-j', turns = 3, minutesAgo = 5): string {
    const id = randomUUID()
    const items: Item[] = []
    for (let t = 0; t < turns; t++) {
      items.push({ kind: 'user', id: `${id}-u${t}`, text: t === 0 ? title : `Point ${t + 1} : peux-tu vérifier aussi les tests ?` })
      items.push({ kind: 'thinking', id: `${id}-th${t}`, text: 'Je regarde le code concerné et les tests existants avant de répondre.' })
      items.push({ kind: 'tool', id: `${id}-tl${t}`, name: 'Bash', input: { command: 'npm test -- --run src/main' }, result: '✓ 131 tests passed', done: true })
      items.push({ kind: 'tool', id: `${id}-rd${t}`, name: 'Read', input: { file_path: `${cwd}/src/index.ts` }, result: 'export function main() {}', done: true })
      items.push({ kind: 'text', id: `${id}-a${t}`, text: SAMPLE_ANSWERS[t % SAMPLE_ANSWERS.length] })
    }
    const at = Date.now() - minutesAgo * 60_000
    this.convs.set(id, {
      summary: { id, provider: this.provider(accountId), title, cwd, accountId, model: accountId === 'acct-g' ? 'gpt-6-astra' : 'claude-opus-5-5', effort: 'xhigh', permissionMode: 'bypassPermissions', pinned: false, archived: false, lastActivityAt: at, createdAt: at, source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false },
      items, index: buildIndex(items), pending: new Map(), draft: null, limit: null, failedPrompt: null
    })
    return id
  }

  private provider(accountId: string) {
    return this.account_list.find((a) => a.id === accountId)?.provider ?? 'claude'
  }

  summaries(): SessionSummary[] {
    return [...this.convs.values()].map((c) => ({ ...c.summary })).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }
  accounts(): Account[] {
    return this.account_list.map((a) => ({ ...a }))
  }
  prefs(): Prefs {
    return { ...this.prefs_ }
  }

  async snapshot(id: string): Promise<ConversationSnapshot> {
    const c = this.conv(id)
    return { id, items: c.items.map((x) => ({ ...x })), hiddenBefore: 0, status: c.summary.status, draft: c.draft, pending: [...c.pending.values()], limit: c.limit }
  }

  private conv(id: string): Conv {
    const c = this.convs.get(id)
    if (!c) throw new Error('Conversation introuvable')
    return c
  }

  private ev(id: string, event: SessionEvent): void {
    this.emit({ type: 'session', sessionId: id, event })
  }

  private items(id: string, patches: ItemPatch[]): void {
    const c = this.conv(id)
    applyPatches(c.items, c.index, patches)
    this.ev(id, { type: 'items', patches })
  }

  private status(id: string, status: SessionStatus): void {
    this.conv(id).summary.status = status
    this.ev(id, { type: 'status', status })
    this.catalog()
  }

  private catalog(): void {
    this.emit({ type: 'catalog', sessions: this.summaries() })
  }

  async start(input: NewSessionInput, text: string, images: ImageAttachment[]): Promise<string> {
    this.calls.push(`start ${input.cwd}`)
    const id = randomUUID()
    const now = Date.now()
    this.convs.set(id, {
      summary: { id, provider: this.provider(input.accountId), title: text.slice(0, 60) || 'Image', cwd: input.cwd, accountId: input.accountId, model: input.model, effort: input.effort, permissionMode: input.permissionMode, pinned: false, archived: false, lastActivityAt: now, createdAt: now, source: 'relais', hasTranscript: false, status: 'idle', heldElsewhere: false, ...(input.accountRouting ? { accountRouting: input.accountRouting } : {}), ...(input.categoryOverride ? { categoryOverride: input.categoryOverride } : {}), ...(input.projectId ? { projectId: input.projectId } : {}) },
      items: [], index: new Map(), pending: new Map(), draft: null, limit: null, failedPrompt: null
    })
    this.catalog()
    void this.turn(id, text, images)
    return id
  }

  async send(id: string, text: string, images: ImageAttachment[]): Promise<void> {
    this.calls.push(`send ${id}`)
    const c = this.conv(id)
    if (c.summary.status !== 'idle' && c.summary.status !== 'error') throw new Error('Une réponse est déjà en cours')
    void this.turn(id, text, images)
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms))
  }

  private async turn(id: string, text: string, images: ImageAttachment[]): Promise<void> {
    const c = this.conv(id)
    const turnId = randomUUID()
    this.items(id, [{ id: `${turnId}-u`, kind: 'user', text, ...(images.length ? { images: images.length } : {}) }])
    c.summary.lastActivityAt = Date.now()
    this.status(id, 'running')
    const lower = text.toLowerCase()
    if (lower.includes('limit')) {
      c.limit = { accountId: c.summary.accountId!, message: 'Limite de 5 heures atteinte sur ce compte.', resetsAt: Math.floor(Date.now() / 1000) + 3600 }
      c.failedPrompt = text
      this.ev(id, { type: 'limit', limit: c.limit })
      this.status(id, 'idle')
      this.ev(id, { type: 'turn-done', isError: true })
      return
    }
    this.items(id, [{ id: `${turnId}-th`, kind: 'thinking', text: 'Je regarde ce qui est demandé.' }])
    await this.sleep(this.delayMs)
    this.items(id, [{ id: `${turnId}-t1`, kind: 'tool', name: 'Bash', input: { command: 'git status --short' }, done: false }])
    await this.sleep(this.delayMs)
    this.items(id, [{ id: `${turnId}-t1`, result: ' M src/main/index.ts', done: true }])
    const ask = lower.includes('gmail') ? { toolName: 'mcp__claude_ai_Gmail__send_message', input: { to: ['teammate@example.test'], subject: 'Point du jour', body: 'Salut, voici le point du jour.' } }
      : lower.includes('question') ? { toolName: 'AskUserQuestion', input: { questions: [{ question: 'Quelle option préfères-tu ?', header: 'Choix', options: [{ label: 'Option A', description: 'La plus simple' }, { label: 'Option B', description: 'La plus complète' }], multiSelect: false }] } }
      : lower.includes('plan') ? { toolName: 'ExitPlanMode', input: { plan: '1. Lire le code\n2. Écrire le correctif\n3. Lancer les tests' } }
      : lower.includes('approval') || lower.includes('autoris') ? { toolName: 'Bash', input: { command: 'rm -rf build && npm run build', description: 'Rebuild' } }
      : null
    let answer = `Fait. ${SAMPLE_ANSWERS[0]}`
    if (ask) {
      const req: PermissionRequest = { requestId: randomUUID(), ...ask, provider: c.summary.provider === 'codex' ? 'codex' : undefined }
      c.pending.set(req.requestId, req)
      this.status(id, 'waiting')
      this.ev(id, { type: 'permission', request: req })
      const decision = await new Promise<PermissionDecision>((resolve) => { this.waiters.set(req.requestId, resolve) })
      this.status(id, 'running')
      answer = decision.behavior === 'allow'
        ? `Accordé.${decision.updatedInput?.answers ? ` Réponses : ${JSON.stringify(decision.updatedInput.answers)}` : ''} ${SAMPLE_ANSWERS[1]}`
        : `Refusé${decision.message ? ` : « ${decision.message} »` : ''}. Je m'arrête là.`
    }
    let draft = ''
    for (const word of answer.split(/(\s+)/)) {
      draft += word
      c.draft = draft
      this.ev(id, { type: 'draft', text: draft, thinking: false })
      await this.sleep(Math.max(1, this.delayMs / 8))
    }
    c.draft = null
    this.ev(id, { type: 'draft', text: null, thinking: false })
    this.items(id, [{ id: `${turnId}-a`, kind: 'text', text: answer }])
    c.summary.lastActivityAt = Date.now()
    this.status(id, 'idle')
    this.ev(id, { type: 'turn-done', isError: false })
    this.notified.push(id)
  }

  private waiters = new Map<string, (d: PermissionDecision) => void>()
  notified: string[] = []

  async interrupt(id: string): Promise<void> {
    this.calls.push(`interrupt ${id}`)
    const c = this.conv(id)
    for (const [rid] of c.pending) {
      c.pending.delete(rid)
      this.ev(id, { type: 'permission-cleared', requestId: rid })
      this.waiters.get(rid)?.({ behavior: 'deny', message: 'interrupted' })
    }
    this.status(id, 'idle')
  }

  respond(id: string, requestId: string, decision: PermissionDecision): void {
    this.calls.push(`respond ${id} ${decision.behavior}${decision.behavior === 'deny' && decision.message ? ' msg' : ''}`)
    const c = this.conv(id)
    if (!c.pending.has(requestId)) throw new Error('Cette demande n’est plus en attente')
    c.pending.delete(requestId)
    this.ev(id, { type: 'permission-cleared', requestId })
    this.waiters.get(requestId)?.(decision)
    this.waiters.delete(requestId)
  }

  async update(id: string, patch: SessionPatch): Promise<void> {
    this.calls.push(`update ${id} ${JSON.stringify(patch)}`)
    const c = this.conv(id)
    Object.assign(c.summary, patch)
    if (patch.accountId) {
      c.summary.provider = this.provider(patch.accountId)
      if (c.limit) {
        c.limit = null
        this.ev(id, { type: 'limit', limit: null })
      }
    }
    this.catalog()
  }

  async continueOn(id: string, accountId: string): Promise<void> {
    this.calls.push(`continueOn ${id} ${accountId}`)
    const c = this.conv(id)
    const failed = c.failedPrompt
    await this.update(id, { accountId })
    if (failed) {
      c.failedPrompt = null
      void this.turn(id, failed.replace(/limit/gi, ''), [])
    }
  }

  pendingRequest(id: string, requestId: string): PermissionRequest | undefined {
    return this.convs.get(id)?.pending.get(requestId)
  }
  isSwitching(id: string): boolean {
    return this.switching.has(id)
  }
  unguarded(id: string): boolean {
    return this.unguardedIds.has(id)
  }
  async refresh(): Promise<void> {
    this.calls.push('refresh')
    this.catalog()
  }
  /** One known image (a 1x1 PNG) for tests and the development server. */
  static readonly IMAGE_SHA = 'a'.repeat(64)
  static readonly IMAGE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

  async image(url: string, _maxSide: number): Promise<{ data: Buffer; type: string } | null> {
    return url === `apex-image://local/${FakeApex.IMAGE_SHA}` ? { data: FakeApex.IMAGE_PNG, type: 'image/png' } : null
  }

  /** Adds a user message with attached images (tests). */
  addUserImages(id: string, shas: string[]): void {
    this.items(id, [{ id: `${id}-img`, kind: 'user', text: 'Regarde', images: shas.length, attachments: shas.map((s) => ({ url: `apex-image://local/${s}`, width: 1, height: 1 })) } as ItemPatch])
  }

  projectList: { id: string; name: string; cwd?: string }[] = [{ id: '11111111-2222-4333-8444-555555555555', name: 'Garden' }]

  projects(): { id: string; name: string; cwd?: string }[] {
    return this.projectList
  }

  aiSearch?: ApexPort['aiSearch']
  textSearch?: ApexPort['textSearch']
  agentChatState?: ApexPort['agentChatState']
  agentChatAction?: ApexPort['agentChatAction']

  /** Tests: as when a turn ends with no Mac window showing it. */
  setUnread(id: string, unread: boolean): void {
    const c = this.conv(id)
    c.summary = { ...c.summary, unread }
  }

  markRead(id: string): void {
    this.calls.push(`read ${id}`)
    const c = this.conv(id)
    if (c.summary.unread) {
      c.summary = { ...c.summary, unread: false }
      this.catalog()
    }
  }

  /** The Mac's organizing rules: a move outside the folder or group throws, like Apex. */
  organize(id: string, change: OrganizeChange): void {
    this.calls.push(`organize ${id} ${change.action}`)
    const c = this.conv(id)
    if (change.action === 'move') {
      this.prefs_ = { ...this.prefs_, conversationOrders: moveConversationOrder(this.summaries(), this.prefs_.conversationOrders ?? {}, id, change.targetId, change.placement, this.prefs_.customFolders) }
      this.emit({ type: 'prefs', prefs: this.prefs() })
      return
    }
    // Like Coordination.place: only a placement under a conversation unpins it.
    if (change.action === 'group') c.summary = { ...c.summary, coordinatorId: change.organizerId ?? undefined, ...(change.organizerId ? { pinned: false } : {}) }
    else if (change.action === 'folder') c.summary = { ...c.summary, categoryOverride: change.folder, pinned: false, coordinatorId: undefined }
    else if (change.action === 'autoFolder') { const { categoryOverride: _drop, ...rest } = c.summary; c.summary = rest }
    else if (change.action === 'pin') c.summary = { ...c.summary, pinned: true, pinnedInFolder: false, coordinatorId: undefined }
    else if (change.action === 'unpin') c.summary = { ...c.summary, pinned: false }
    else if (change.action === 'pinInFolder' || change.action === 'unpinInFolder') c.summary = { ...c.summary, pinnedInFolder: change.action === 'pinInFolder' }
    else if (change.action === 'archive') c.summary = { ...c.summary, archived: true }
    else if (change.action === 'unarchive') c.summary = { ...c.summary, archived: false }
    else if (change.action === 'rename') c.summary = { ...c.summary, title: change.title }
    else c.summary = { ...c.summary, unread: change.action === 'unread' }
    this.catalog()
  }

  manageFolder(change: FolderChange): { id: string; name: string } | void {
    this.calls.push(`folder ${change.action}`)
    const folders = this.prefs_.customFolders ?? []
    const checkUnique = (raw: string, except?: string) => {
      const name = conversationFolderName(raw)
      const key = folderNameKey(name)
      if (conversationFolders(folders).some((f) => f.id !== except && folderNameKey(f.name) === key)) throw new Error('Un dossier porte déjà ce nom.')
      return name
    }
    if (change.action === 'create') {
      if (folders.length >= 50) throw new Error('La limite de 50 dossiers personnalisés est atteinte.')
      const folder = { id: `folder:${randomUUID()}` as CustomFolderId, name: checkUnique(change.name) }
      this.prefs_ = { ...this.prefs_, customFolders: [...folders, folder], collapsedCategories: { ...this.prefs_.collapsedCategories, [folder.id]: false } }
      this.emit({ type: 'prefs', prefs: this.prefs() })
      this.catalog()
      return folder
    }
    if (change.action === 'rename') {
      if (!isCustomFolderId(change.folderId) || !folders.some((f) => f.id === change.folderId)) throw new Error('Dossier personnalisé introuvable.')
      const folder = { id: change.folderId, name: checkUnique(change.name, change.folderId) }
      this.prefs_ = { ...this.prefs_, customFolders: folders.map((f) => (f.id === change.folderId ? folder : f)) }
      this.emit({ type: 'prefs', prefs: this.prefs() })
      return folder
    }
    if (change.action === 'remove') {
      if (!isCustomFolderId(change.folderId) || !folders.some((f) => f.id === change.folderId)) throw new Error('Dossier personnalisé introuvable.')
      for (const c of this.convs.values()) {
        if (c.summary.categoryOverride === change.folderId) {
          const { categoryOverride: _drop, ...rest } = c.summary
          c.summary = rest
        }
      }
      const orders = { ...this.prefs_.conversationOrders }
      delete orders[conversationOrderKey(change.folderId, false)]
      delete orders[conversationOrderKey(change.folderId, true)]
      const collapsed = { ...this.prefs_.collapsedCategories }
      delete collapsed[change.folderId]
      this.prefs_ = { ...this.prefs_, customFolders: folders.filter((f) => f.id !== change.folderId), conversationOrders: orders, collapsedCategories: collapsed }
      this.emit({ type: 'prefs', prefs: this.prefs() })
      this.catalog()
      return
    }
    const orders = { ...this.prefs_.conversationOrders }
    delete orders[conversationOrderKey(change.folderId, change.archived)]
    this.prefs_ = { ...this.prefs_, conversationOrders: orders }
    this.emit({ type: 'prefs', prefs: this.prefs() })
  }

  async remove(id: string): Promise<void> {
    this.calls.push(`remove ${id}`)
    if (this.switching.has(id)) throw new Error('Attends la fin du changement de moteur.')
    this.conv(id)
    this.convs.delete(id)
    this.emit({ type: 'session-removed', sessionId: id })
    this.catalog()
  }

  wallet(): { address: string } | null {
    return { address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' }
  }

  async refreshUsage(): Promise<void> {
    this.calls.push('refreshUsage')
  }
}

const SAMPLE_ANSWERS = [
  `Voici ce que j'ai trouvé.

## Résumé

- Le bandeau se recalcule à chaque tick, ce qui force un **re-render** complet.
- Le correctif garde la valeur dans un \`useRef\` et ne met à jour que le texte.

\`\`\`ts
const ref = useRef(0)
useEffect(() => {
  const id = setInterval(() => { ref.current += 1 }, 1000)
  return () => clearInterval(id)
}, [])
\`\`\`

| Mesure | Avant | Après |
|---|---|---|
| Rendu | 12 ms | 1 ms |
| CPU | 9 % | 1 % |

> Les tests passent : 131 sur 131.`,
  `C'est fait. J'ai lancé la suite complète, tout est vert, et j'ai laissé le serveur local arrêté.

1. Correctif appliqué dans \`src/main/index.ts\`.
2. Test ajouté pour le cas limite.
3. Rien n'a été poussé.`,
  `Pas de changement nécessaire ici : la valeur vient déjà du cache, et la requête n'est faite qu'une fois par minute. Je peux quand même ajouter un test si tu veux.`
]

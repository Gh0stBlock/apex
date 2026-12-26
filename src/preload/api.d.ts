import type {
  BootState,
  BrowserState,
  BrowserAction,
  ConversationSnapshot,
  ImageAttachment,
  InterruptScope,
  NewSessionInput,
  PermissionDecision,
  Prefs,
  RelaisEvent,
  SessionPatch,
  SessionSummary
} from '../shared/types'
import type { Appearance, Provider,PermissionMode } from '../shared/types'
import type { RecurringTask, RoutineSnapshot } from '../shared/types'
import type {DesignInput, DesignPreset} from '../shared/design'
import type {RoutineCreateInput, RoutineCreateOptions, RoutineCreateResponse} from '../shared/routines'
import type {PullRequestSnapshot} from '../shared/pullRequests'
import type {RecoveryDismissScope,RecoveryResult} from '../shared/recovery'
import type {ServiceView} from '../shared/localRoutines'
import type {UpdateView} from '../shared/updates'
import type {ArtifactNavigation} from '../shared/artifacts'
import type {DropPlacement} from '../shared/conversationOrder'
import type {ConversationFolder,ConversationFolderId} from '../shared/categories'
import type {CloudTaskSnapshot,CloudConversationOverview} from '../shared/cloudTasks'
import type {ApexProject,ProjectInput,ProjectContextView} from '../shared/projects'
import type {SetupSnapshot,AccountSetupCheck} from '../shared/onboarding'
import type {MessageFile} from '../shared/fileAttachments'
import type {ConversationOpenOptions} from '../shared/history'
import type {LocalServerSnapshot} from '../shared/localServers'
import type {DeliveryRepository,DeliverySnapshot} from '../shared/delivery'
import type {GroupStatusSnapshot} from '../shared/groupStatus'
import type {LocalMediaPreview} from '../shared/localMedia'
import type {AiConversationSearchOptions,AiConversationSearchResult,ConversationSearchPage} from '../shared/conversationSearch'
import type {OutputFileAction} from '../shared/outputFiles'
import type {
  VaultEntryInput,
  VaultEntrySummary,
  VaultFillField,
  VaultFillResult,
  VaultRequestAnswer,
  VaultImportResult,
  VaultRevealResult,
  VaultStatus,
  VaultTotpCode
} from '../shared/passwordVault'
import type {BrowserViewportLease} from '../shared/browser'
import type {EngineKind} from '../shared/managedRuntimes'
import type {GitHubBridgeAcceptInput,GitHubBridgeAttachment,GitHubBridgeAttachmentInput,GitHubBridgeAttachRoomInput,GitHubBridgeConfigInput,GitHubBridgeCreateInput,GitHubBridgeEntry,GitHubBridgeInviteResult,GitHubBridgeOpenThreadInput,GitHubBridgePreparedAttachment,GitHubBridgeQuickCreateInput,GitHubBridgeSnapshot,GitHubBridgeUpdateInput,GitHubOpenThread} from '../shared/githubBridge'
import type {PrefModuleId} from '../shared/modules'
import type {LoadSettings,LoadView} from '../shared/loadManager'
import type {PublicUpdateStatus,TelemetryPrefs,TelemetryPreview,TelemetryStateView} from '../shared/telemetry'

export interface RelaisApi {
  apexChat(target: import('../shared/apexChats').ApexChatTarget, preferredAccountId?: string): Promise<SessionSummary>
  boot(): Promise<BootState>
  setupState(refresh?:boolean):Promise<SetupSnapshot>
  installEngine(engine:EngineKind):Promise<void>
  cancelEngine(engine:EngineKind):Promise<void>
  inspectSetupAccount(id:string):Promise<AccountSetupCheck>
  selectCloudEnvironment(id:string):Promise<void>
  cancelCloudEnvironment(id:string):Promise<void>
  completeSetup(cwd:string,mode?:PermissionMode,accountId?:string):Promise<void>
  resumeInterrupted(target?:string | string[],interactive?:boolean,allowMissing?:boolean):Promise<RecoveryResult>
  forgetInterrupted(id:string):Promise<void>
  dismissInterrupted(scope?:RecoveryDismissScope):Promise<void>
  cancelInterrupted():Promise<void>
  checkUpdates():Promise<UpdateView>
  installUpdate(version?:string):Promise<void>
  moveConversation(id:string,targetId:string,placement:DropPlacement):Promise<void>
  resetConversationOrder(category:ConversationFolderId,archived:boolean):Promise<void>
  createFolder(name:string):Promise<ConversationFolder>
  renameFolder(id:string,name:string):Promise<ConversationFolder>
  removeFolder(id:string):Promise<void>
  placeInFolder(id:string,folder:ConversationFolderId):Promise<void>
  setUnread(id:string,unread:boolean):Promise<void>
  /** Relaunch this conversation every time Apex opens. */
  setLaunchRelaunch(id:string,enabled:boolean):Promise<void>
  /** The user's switch or Run now, for a routine Apex sends itself. */
  routineAction(id:string,action:'on'|'off'|'run'):Promise<void>
  launchdJobs():Promise<ServiceView[]>
  setCoordinator(id:string,organizerId:string|null):Promise<void>
  resolveConversationLink(id:string):Promise<SessionSummary|null>
  copyConversationLink(id:string):Promise<void>
  setOrganizerExpanded(id:string,expanded:boolean):Promise<Prefs>
  openArtifacts(url?:string):Promise<void>
  navigateArtifacts(input:ArtifactNavigation):Promise<BrowserState>
  handoffArtifact(brief:string):Promise<void>
  copyArtifactLink():Promise<void>
  openDesign(preset: DesignPreset): Promise<void>
  handoffDesign(input: DesignInput): Promise<void>
  refresh(): Promise<void>
  /** The next list event for this window is the whole list. */
  resendCatalog(): Promise<void>
  /** The conversations whose messages this window holds: the text of the others is not sent to it. */
  holdsConversations(ids: string[]): Promise<void>
  searchConversations(query:string,options?:{archived?:boolean;cursor?:string}):Promise<ConversationSearchPage>
  aiSearchConversations(query:string,options?:AiConversationSearchOptions):Promise<AiConversationSearchResult>
  localRecurrences(): Promise<RecurringTask[]>
  cloudRecurrences(accountId: string, refresh?: boolean): Promise<RoutineSnapshot>
  routineCreateOptions(accountId: string): Promise<RoutineCreateOptions>
  createRoutine(input: RoutineCreateInput): Promise<RoutineCreateResponse>
  /** One call for every visible sidebar row; null marks a failed read for that id. */
  pullRequestsBatch(ids: string[]): Promise<[string, PullRequestSnapshot | null][]>
  githubBridgeState(): Promise<GitHubBridgeSnapshot>
  githubBridgeConfigure(patch: GitHubBridgeConfigInput): Promise<GitHubBridgeSnapshot>
  githubBridgeQuickCreate(input?: GitHubBridgeQuickCreateInput): Promise<GitHubBridgeSnapshot>
  githubBridgeInvite(username: string): Promise<GitHubBridgeInviteResult>
  githubBridgeAttachRoom(input: GitHubBridgeAttachRoomInput): Promise<GitHubBridgeSnapshot>
  githubBridgeAskAgent(instruction: string, attachments?: GitHubBridgeAttachmentInput[], attentionId?: string): Promise<void>
  githubBridgeClearAttention(id: string, attentionId?: string): Promise<void>
  githubBridgeSetDefaultRepo(repo: string): Promise<GitHubBridgeSnapshot>
  githubBridgeListThreads(repo?: string): Promise<GitHubOpenThread[]>
  githubBridgeAcceptIncoming(input: GitHubBridgeAcceptInput): Promise<GitHubBridgeEntry>
  githubBridgeOpenThread(input: GitHubBridgeOpenThreadInput): Promise<GitHubBridgeEntry>
  githubBridgeCreate(input: GitHubBridgeCreateInput): Promise<GitHubBridgeEntry>
  githubBridgeUpdate(id: string, patch: GitHubBridgeUpdateInput): Promise<GitHubBridgeEntry>
  githubBridgeRemove(id: string): Promise<void>
  githubBridgeReply(id: string, text: string, attachments?: GitHubBridgeAttachmentInput[]): Promise<void>
  githubBridgePrepareAttachment(attachment: GitHubBridgeAttachment): Promise<GitHubBridgePreparedAttachment>
  githubBridgeOpenAttachment(attachment: GitHubBridgeAttachment): Promise<void>
  githubBridgeMarkRead(id?: string): Promise<void>
  githubBridgeRefresh(id?: string): Promise<GitHubBridgeSnapshot>
  localServers(id:string):Promise<LocalServerSnapshot>
  localServersBatch(ids:string[]):Promise<[string,LocalServerSnapshot|null][]>
  deliveryRepositories(force?:boolean):Promise<{repos:DeliveryRepository[];partial:boolean}>
  deliverySnapshot(id:string,force?:boolean):Promise<DeliverySnapshot>
  groupStatus(id:string):Promise<GroupStatusSnapshot>
  readCode(id: string, path: string): Promise<import('../shared/codeReader').CodeResult>
  mediaPreview(path:string):Promise<LocalMediaPreview>
  outputFileAction(path:string,action:OutputFileAction):Promise<boolean>
  cloudTasks(id:string,refresh?:boolean):Promise<CloudTaskSnapshot>
  cloudOverview():Promise<CloudConversationOverview[]>
  loadManager():Promise<LoadView>
  loadManagerSettings(patch:Partial<LoadSettings>):Promise<LoadSettings>
  loadManagerChooseConnector():Promise<string|null>
  /** The project of a command shown in the queue. */
  loadManagerAllowProject(jobId:string):Promise<boolean>
  createProject(input:ProjectInput):Promise<ApexProject>
  updateProject(id:string,input:ProjectInput,revision:number):Promise<ApexProject>
  removeProject(id:string):Promise<void>
  moveProject(id:string,targetId:string,placement:'before'|'after'):Promise<void>
  projectContext(id:string):Promise<ProjectContextView>
  attachProject(id:string,projectId:string|null):Promise<void>
  copyTestWalletAddress(): Promise<void>
  openTestWalletPortfolio(): Promise<void>
  setActive(id: string | null): Promise<void>
  open(id: string,options?:ConversationOpenOptions): Promise<ConversationSnapshot>
  start(input: NewSessionInput, text: string, images: ImageAttachment[],files?:MessageFile[],messageId?:string): Promise<string>
  send(id: string, text: string, images: ImageAttachment[],files?:MessageFile[],interactive?:boolean,messageId?:string): Promise<void>
  importFiles(files:File[]):Promise<MessageFile[]>
  previewFile(id:string):Promise<void>
  revealFile(id:string):Promise<void>
  interrupt(id: string, scope?: InterruptScope): Promise<void>
  /** What a conversation is waiting for, open in a window or not. */
  pendingRequests(id: string): Promise<import('../shared/types').PermissionRequest[]>
  respond(id: string, requestId: string, decision: PermissionDecision): Promise<void>
  update(id: string, patch: SessionPatch): Promise<void>
  continueOn(id: string, accountId: string): Promise<void>
  cancelLimitPause(id: string): Promise<void>
  overrideReserve(id: string): Promise<void>
  fork(id: string): Promise<string>
  detach(id: string): Promise<void>
  closeWindow(): Promise<void>
  removeSession(id: string, options?: { confirm?: boolean }): Promise<void>
  addAccount(input: { label: string; letter: string; color: string; provider?: Provider;expectedEmail?:string;apiKey?:string }): Promise<string>
  setAbliterationKey(id:string,key:string):Promise<void>
  setExperientialKey(id:string,key:string):Promise<void>
  submitAccountLoginCode(id:string,code:string):Promise<void>
  loginAccount(id: string): Promise<void>
  cancelAccountLogin(id: string): Promise<void>
  checkAccount(id: string): Promise<void>
  refreshUsage(): Promise<void>
  /** Spends one free ChatGPT limit reset; the outcome is ChatGPT's own. */
  useResetCredit(id: string): Promise<'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'>
  moveAccount(id: string, targetId: string, placement: 'before' | 'after'): Promise<void>
  updateAccount(id: string, patch: { label?: string; letter?: string; color?: string; cloudEnvId?: string;expectedEmail?:string }): Promise<void>
  logoutAccount(id: string): Promise<void>
  removeAccount(id: string): Promise<void>
  setPrefs(patch: Partial<Prefs>): Promise<Prefs>
  setModuleEnabled(id: PrefModuleId, enabled: boolean): Promise<Prefs>
  moduleInvoke<R = unknown>(moduleId: string, action: string, ...args: unknown[]): Promise<R>
  onModuleEvent(moduleId: string, cb: (payload: unknown) => void): () => void
  telemetryState(): Promise<TelemetryStateView>
  telemetrySetPrefs(patch: Partial<TelemetryPrefs>): Promise<TelemetryStateView>
  telemetryPreview(): Promise<TelemetryPreview>
  publicUpdateStatus(): Promise<PublicUpdateStatus>
  checkPublicUpdates(): Promise<PublicUpdateStatus>
  /** Resolves with the effective dark state once applied. */
  setAppearance(value: Appearance): Promise<boolean>
  pickFolder(): Promise<string | null>
  reveal(path: string): Promise<void>
  openExternal(url: string): Promise<void>
  /** Registers a rich view's HTML and returns the id served as apex-view://v/<id>. */
  registerApexView(html: string): Promise<string>
  previewPoint(session: string, tab: string, selector?: string): Promise<import('../shared/workbench').PreviewCapture | null>
  workOpinion(session: string, account: string, quote: string, question: string): Promise<string>
  workCompare(session: string, key: string, accounts: string[], brief: string): Promise<{head:string;sides:import('../shared/workbench').ComparisonSide[]}>
  workRubric(id:string):Promise<{name:string;value:string}>
  workReplay(session: string, account: string, entry: import('../shared/workbench').ReviewCase, rubric: string): Promise<import('../shared/workbench').ReviewResult>
  workCloudReady(): Promise<boolean>
  workCloud(session: string, key: string, account: string, task: string, env: string): Promise<import('../shared/workbench').CloudReceipt>
  workCloudStatus(session:string,key:string):Promise<import('../shared/workbench').CloudReceipt|null>
  browserState(id: string): Promise<BrowserState>
  browserCommand(id: string, action: BrowserAction): Promise<BrowserState>
  browserControlsFocused(id:string,focused:boolean):Promise<void>
  browserViewport(id: string, bounds: { x: number; y: number; width: number; height: number } | null,lease?:BrowserViewportLease): Promise<void>
  vaultStatus(): Promise<VaultStatus>
  vaultList(query?: string): Promise<VaultEntrySummary[]>
  vaultMatchUrl(url: string): Promise<VaultEntrySummary[]>
  vaultAdd(input: VaultEntryInput): Promise<VaultEntrySummary>
  vaultUpdate(id: string, patch: Partial<VaultEntryInput>): Promise<VaultEntrySummary>
  vaultRemove(id: string): Promise<boolean>
  vaultReveal(id: string): Promise<VaultRevealResult>
  vaultCopy(id: string, field: 'username' | 'password' | 'totp' | 'totpSecret'): Promise<{ copied: boolean; autoClearSeconds: number; totp?: VaultTotpCode }>
  /** Saves the login typed in an agent's pop-up. */
  vaultAnswer(requestId: string, input: VaultRequestAnswer): Promise<VaultEntrySummary>
  vaultDismiss(requestId: string): Promise<void>
  /** Brings the keyboard back from a web page to the pop-up that just opened over it. */
  vaultFocus(): Promise<void>
  vaultTotp(id: string): Promise<VaultTotpCode | null>
  vaultImportCsv(): Promise<VaultImportResult | null>
  vaultFillTab(sessionId: string, entryId: string, fields?: VaultFillField[], submit?: boolean): Promise<VaultFillResult>
  onEvent(cb: (e: RelaisEvent) => void): () => void
}

declare global {
  interface Window {
    relais: RelaisApi
    apexRemote: import('../shared/remote').RemoteApi
    apexJarvis: import('../shared/jarvis/api').JarvisApi
  }
}

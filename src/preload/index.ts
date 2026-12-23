import { contextBridge, ipcRenderer,webUtils, type IpcRendererEvent } from 'electron'
import type { RelaisEvent } from '../shared/types'
import type { RelaisApi } from './api'
import type { RemoteApi, RemoteView } from '../shared/remote'
import type { JarvisApi } from '../shared/jarvis/api'
import type { JarvisMessage } from '../shared/jarvis/types'

/** ipcRenderer.invoke wraps errors as "Error invoking remote method 'x': Error: msg": keep only msg. */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T
  } catch (e) {
    const msg = String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    throw new Error(msg)
  }
}

/** Subscribes `cb` to a main-process channel and returns the unsubscribe function. */
function listen<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => cb(...(args as A))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: RelaisApi = {
  boot: () => call('boot'),
  setupState:refresh=>call('setup:state',refresh),
  installEngine:engine=>call('setup:installEngine',engine),
  cancelEngine:engine=>call('setup:cancelEngine',engine),
  inspectSetupAccount:id=>call('setup:inspect',id),
  selectCloudEnvironment:id=>call('setup:cloud',id),
  cancelCloudEnvironment:id=>call('setup:cloudCancel',id),
  completeSetup:(cwd,mode,accountId)=>call('setup:complete',cwd,mode,accountId),
  resumeInterrupted:(target,interactive,allowMissing)=>call('recovery:resume',target,interactive,allowMissing),
  forgetInterrupted:id=>call('recovery:forget',id),
  dismissInterrupted:scope=>call('recovery:dismiss',scope),
  cancelInterrupted:()=>call('recovery:cancel'),
  checkUpdates:()=>call('updates:check'),
  installUpdate:version=>call('updates:install',version),
  moveConversation:(id,targetId,placement)=>call('sessions:move',id,targetId,placement),
  resetConversationOrder:(category,archived)=>call('sessions:resetOrder',category,archived),
  createFolder:name=>call('folders:create',name),
  renameFolder:(id,name)=>call('folders:rename',id,name),
  removeFolder:id=>call('folders:remove',id),
  placeInFolder:(id,folder)=>call('folders:place',id,folder),
  setUnread:(id,unread)=>call('sessions:unread',id,unread),
  setLaunchRelaunch:(id,enabled)=>call('sessions:launchRelaunch',id,enabled),
  routineAction:(id,action)=>call('routines:action',id,action),
  launchdJobs:()=>call('routines:services'),
  setCoordinator:(id,organizerId)=>call('sessions:coordinator',id,organizerId),
  resolveConversationLink:id=>call('sessions:resolveLink',id),
  copyConversationLink:id=>call('sessions:copyLink',id),
  setOrganizerExpanded:(id,expanded)=>call('sessions:groupExpanded',id,expanded),
  openArtifacts:url=>call('artifacts:open',url),
  navigateArtifacts:input=>call('artifacts:navigate',input),
  handoffArtifact:brief=>call('artifacts:handoff',brief),
  copyArtifactLink:()=>call('artifacts:copy'),
  openDesign: (preset) => call('design:open', preset),
  handoffDesign: (input) => call('design:handoff', input),
  refresh: () => call('refresh'),
  searchConversations:(query,options)=>call('conversations:search',query,options),
  aiSearchConversations:(query,options)=>call('conversations:aiSearch',query,options),
  localRecurrences: () => call('recurrences:local'),
  cloudRecurrences: (id, refresh) => call('recurrences:cloud', id, refresh),
  routineCreateOptions: (id) => call('recurrences:options', id),
  createRoutine: (input) => call('recurrences:create', input),
  pullRequestsBatch: (ids) => call('pullRequests:batch', ids),
  githubBridgeState: () => call('githubBridge:state'),
  githubBridgeConfigure: (patch) => call('githubBridge:configure', patch),
  githubBridgeQuickCreate: (input) => call('githubBridge:quickCreate', input),
  githubBridgeInvite: (username) => call('githubBridge:invite', username),
  githubBridgeAttachRoom: (input) => call('githubBridge:attachRoom', input),
  githubBridgeAskAgent: (instruction, attachments, attentionId) => call('githubBridge:askAgent', instruction, attachments, attentionId),
  githubBridgeClearAttention: (id, attentionId) => call('githubBridge:clearAttention', id, attentionId),
  githubBridgeSetDefaultRepo: (repo) => call('githubBridge:setDefaultRepo', repo),
  githubBridgeListThreads: (repo) => call('githubBridge:listThreads', repo),
  githubBridgeAcceptIncoming: (input) => call('githubBridge:acceptIncoming', input),
  githubBridgeOpenThread: (input) => call('githubBridge:openThread', input),
  githubBridgeCreate: (input) => call('githubBridge:create', input),
  githubBridgeUpdate: (id, patch) => call('githubBridge:update', id, patch),
  githubBridgeRemove: (id) => call('githubBridge:remove', id),
  githubBridgeReply: (id, text, attachments) => call('githubBridge:reply', id, text, attachments),
  githubBridgePrepareAttachment: (attachment) => call('githubBridge:prepareAttachment', attachment),
  githubBridgeOpenAttachment: (attachment) => call('githubBridge:openAttachment', attachment),
  githubBridgeMarkRead: (id) => call('githubBridge:markRead', id),
  githubBridgeRefresh: (id) => call('githubBridge:refresh', id),
  localServers:id=>call('localServers',id),
  localServersBatch:ids=>call('localServers:batch',ids),
  deliveryRepositories:force=>call('delivery:repositories',force),
  deliverySnapshot:(id,force)=>call('delivery:snapshot',id,force),
  groupStatus:id=>call('groupStatus',id),
  readCode: (id, path) => call('code:read', id, path),
  mediaPreview:path=>call('media:preview',path),
  outputFileAction:(path,action)=>call('outputs:action',path,action),
  cloudTasks:(id,refresh)=>call('cloudTasks',id,refresh),
  cloudOverview:()=>call('cloud:overview'),
  createProject:input=>call('projects:create',input),
  updateProject:(id,input,revision)=>call('projects:update',id,input,revision),
  removeProject:id=>call('projects:remove',id),
  moveProject:(id,targetId,placement)=>call('projects:move',id,targetId,placement),
  projectContext:id=>call('projects:context',id),
  attachProject:(id,projectId)=>call('projects:attach',id,projectId),
  copyTestWalletAddress: () => call('wallet:copy'),
  openTestWalletPortfolio: () => call('wallet:portfolio'),
  apexChat: (target, preferredAccountId) => call('apexChat', target, preferredAccountId),
  setActive: (id) => call('setActive', id),
  open: (id,options) => call('open', id,options),
  start: (input, text, images,files,messageId) => call('start', input, text, images,files,messageId),
  send: (id, text, images,files,interactive,messageId) => call('send', id, text, images,files,interactive,messageId),
  importFiles:files=>call('attachments:import',files.map(file=>webUtils.getPathForFile(file))),
  previewFile:id=>call('attachments:preview',id),
  revealFile:id=>call('attachments:reveal',id),
  interrupt: (id, scope) => call('interrupt', id, scope),
  pendingRequests: id => call('pendingRequests', id),
  respond: (id, requestId, decision) => call('respond', id, requestId, decision),
  update: (id, patch) => call('update', id, patch),
  continueOn: (id, accountId) => call('continueOn', id, accountId),
  cancelLimitPause: (id) => call('limit:cancel', id),
  overrideReserve: (id) => call('limit:override', id),
  fork: (id) => call('fork', id),
  detach: (id) => call('detach', id),
  closeWindow: () => call('closeWindow'),
  removeSession: (id, options) => call('removeSession', id, options),
  addAccount: (input) => call('accounts:add', input),
  loginAccount: (id) => call('accounts:login', id),
  setAbliterationKey:(id,key)=>call('accounts:abliterationKey',id,key),
  setExperientialKey:(id,key)=>call('accounts:experientialKey',id,key),
  submitAccountLoginCode:(id,code)=>call('accounts:loginCode',id,code),
  cancelAccountLogin: (id) => call('accounts:cancelLogin', id),
  checkAccount: (id) => call('accounts:check', id),
  refreshUsage: () => call('accounts:refreshUsage'),
  useResetCredit: (id) => call('accounts:useResetCredit', id),
  moveAccount: (id, targetId, placement) => call('accounts:move', id, targetId, placement),
  updateAccount: (id, patch) => call('accounts:update', id, patch),
  logoutAccount: (id) => call('accounts:logout', id),
  removeAccount: (id) => call('accounts:remove', id),
  setPrefs: (patch) => call('prefs', patch),
  setModuleEnabled: (id, enabled) => call('modules:set', id, enabled),
  moduleInvoke: (moduleId, action, ...args) => call('mod:invoke', moduleId, action, ...args),
  onModuleEvent: (moduleId, cb) => listen('mod:event', (sourceId: string, payload: unknown) => {
    if (sourceId === moduleId) cb(payload)
  }),
  telemetryState: () => call('telemetry:state'),
  telemetrySetPrefs: (patch) => call('telemetry:setPrefs', patch),
  telemetryPreview: () => call('telemetry:preview'),
  publicUpdateStatus: () => call('publicUpdates:status'),
  checkPublicUpdates: () => call('publicUpdates:check'),
  setAppearance: (value) => call('appearance:set', value),
  pickFolder: () => call('pickFolder'),
  reveal: (path) => call('reveal', path),
  openExternal: (url) => call('openExternal', url),
  registerApexView: (html) => call('apexView:register', html),
  previewPoint:(...args)=>call('preview:point',...args),
  workOpinion:(...args)=>call('work:opinion',...args),
  workCompare:(...args)=>call('work:compare',...args),
  workRubric:id=>call('work:rubric',id),
  workReplay:(...args)=>call('work:replay',...args),
  workCloudReady:()=>call('work:cloud-ready'),
  workCloud:(...args)=>call('work:cloud',...args),
  workCloudStatus:(...args)=>call('work:cloud-status',...args),
  browserState: (id) => call('browser:state', id),
  browserCommand: (id, action) => call('browser:command', id, action),
  browserControlsFocused:(id,focused)=>call('browser:controls',id,focused),
  browserViewport: (id, bounds,lease) => call('browser:viewport', id, bounds,lease),
  vaultStatus: () => call('vault:status'),
  vaultList: (query) => call('vault:list', query),
  vaultMatchUrl: (url) => call('vault:matchUrl', url),
  vaultAdd: (input) => call('vault:add', input),
  vaultUpdate: (id, patch) => call('vault:update', id, patch),
  vaultRemove: (id) => call('vault:remove', id),
  vaultReveal: (id) => call('vault:reveal', id),
  vaultCopy: (id, field) => call('vault:copy', id, field),
  vaultTotp: (id) => call('vault:totp', id),
  vaultImportCsv: () => call('vault:importCsv'),
  vaultFillTab: (sessionId, entryId, fields, submit) => call('vault:fillTab', sessionId, entryId, fields, submit),
  onEvent: (cb) => listen('relais:event', (payload: RelaisEvent) => cb(payload))
}

contextBridge.exposeInMainWorld('relais', api)

const remote: RemoteApi = {
  state: () => call('remote:state'),
  setEnabled: (on) => call('remote:setEnabled', on),
  startPairing: () => call('remote:pair:start'),
  endPairing: () => call('remote:pair:end'),
  decidePairing: (allow) => call('remote:pair:decide', allow),
  revoke: (id) => call('remote:revoke', id),
  revokeAll: () => call('remote:revokeAll'),
  reset: () => call('remote:reset'),
  chooseApnsKey: () => call('remote:apnsKey'),
  tailscaleAction: (action) => call('remote:tailscaleAction', action),
  onChange: (cb) => listen('apex:remote', (view: RemoteView) => cb(view))
}

contextBridge.exposeInMainWorld('apexRemote', remote)

const jarvis: JarvisApi = {
  view: () => call('jarvis:view'),
  setEnabled: (on) => call('jarvis:setEnabled', on),
  setPrefs: (patch) => call('jarvis:prefs', patch),
  ready: () => call('jarvis:ready'),
  outcome: (outcome) => call('jarvis:outcome', outcome),
  speak: (text) => call('jarvis:speak', text),
  summary: (id) => call('jarvis:summary', id),
  interpret: (text) => call('jarvis:interpret', text),
  understand: (request) => call('jarvis:understand', request),
  focusWindow: () => call('jarvis:focusWindow'),
  sessionWaiting: (id) => call('jarvis:sessionWaiting', id),
  typed: () => call('jarvis:typed'),
  testVoice: () => call('jarvis:testVoice'),
  installModels: () => call('jarvis:installModels'),
  installVoice: () => call('jarvis:installVoice'),
  cancelInstall: () => call('jarvis:cancelInstall'),
  deleteModels: () => call('jarvis:deleteModels'),
  onMessage: (cb) => listen('apex:jarvis', (message: JarvisMessage) => cb(message))
}

contextBridge.exposeInMainWorld('apexJarvis', jarvis)

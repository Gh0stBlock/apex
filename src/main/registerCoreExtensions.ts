// Centralized registration for fork-friendly core extensions:
// ModuleRegistry (mod:invoke), ethical Telemetry (Tier 0/1), and Public GitHub Releases updates.

import { release } from 'node:os'
import { join } from 'node:path'
import { MainModuleRegistry } from '../modules/registry'
import type { ModuleStorage } from '../modules/types'
import {
  sanitizeTelemetryPrefs,
  type CrashCounts,
  type OnboardingStage,
  type TelemetryPrefs,
  type TelemetryProvider,
  type TelemetrySignals
} from '../shared/telemetry'
import { isApiAccount, providerOf, type Account, type Prefs, type SessionSummary } from '../shared/types'
import { readJsonFile, writeJsonAtomic } from './atomicFile'
import { PublicUpdateChecker } from './publicUpdates'
import { TelemetryManager } from './telemetry'

export interface CoreExtensionsDeps {
  dataDir: string
  appVersion: string
  handle: <A extends unknown[], R>(channel: string, fn: (...args: A) => R | Promise<R>) => void
  getPrefs: () => Prefs
  getAccounts: () => Account[]
  getSessions: () => SessionSummary[]
  getRemoteStatus: () => { enabled: boolean; paired: boolean }
  getAgentChatPeopleCount: () => number
  emitModuleEvent?: (moduleId: string, payload: unknown) => void
}

export interface CoreExtensions {
  readonly registry: MainModuleRegistry
  readonly telemetry: TelemetryManager
  readonly publicUpdates: PublicUpdateChecker
  syncEnabledModules(): Promise<void>
  dispose(): Promise<void>
}

function createFileModuleStorage(baseDir: string): (moduleId: string) => ModuleStorage {
  const modulesDir = join(baseDir, 'modules')
  return (moduleId: string) => {
    const safeId = moduleId.replace(/[^a-zA-Z0-9._-]/g, '_')
    const filePath = join(modulesDir, `${safeId}.json`)
    return {
      path: filePath,
      read<T>(fallback: T): T {
        const value = readJsonFile(filePath)
        return value === undefined ? fallback : (value as T)
      },
      write(data: unknown): void {
        writeJsonAtomic(filePath, data, { mkdir: true })
      }
    }
  }
}

function macOsMajor(): string {
  const darwinMajor = Number(release().split('.')[0])
  if (!Number.isFinite(darwinMajor)) return '0'
  // Darwin 24 = macOS 15, Darwin 25 = macOS 26 (Apple numbering jump), Darwin 23 = macOS 14.
  if (darwinMajor >= 25) return String(darwinMajor + 1)
  return String(Math.max(10, darwinMajor - 9))
}

/** Enabled optional modules, plus 'remote' (iPhone access has its own switch outside prefs.modules). */
function enabledModuleIds(deps: CoreExtensionsDeps): string[] {
  const enabled = Object.entries(deps.getPrefs().modules ?? {}).filter(([, on]) => on).map(([id]) => id)
  return deps.getRemoteStatus().enabled ? [...enabled, 'remote'] : enabled
}

function collectTelemetrySignals(deps: CoreExtensionsDeps, crashes: CrashCounts): TelemetrySignals {
  const prefs = deps.getPrefs()
  const accounts = deps.getAccounts()
  const sessions = deps.getSessions()
  const remote = deps.getRemoteStatus()
  const now = Date.now()
  const dayAgo = now - 86_400_000

  const providers: TelemetryProvider[] = []
  const models: string[] = []
  let cloudCount = 0
  for (const account of accounts) {
    if (!account.loggedIn) continue
    if (isApiAccount(account)) providers.push('api')
    else providers.push(providerOf(account) as TelemetryProvider)
    if (account.defaultModel) models.push(account.defaultModel)
    if (account.cloudEnvId) cloudCount++
  }

  const activeToday = sessions.filter((s) => !s.archived && s.lastActivityAt >= dayAgo).length
  const onboarding: OnboardingStage = prefs.setupCompleted
    ? 'done'
    : accounts.some((a) => a.loggedIn)
      ? 'workspace'
      : 'account'

  return {
    version: deps.appVersion,
    osMajor: macOsMajor(),
    arch: process.arch,
    channel: deps.appVersion.includes('-') ? 'beta' : 'stable',
    lang: prefs.language === 'en' ? 'en' : 'fr',
    providers,
    accountCount: accounts.filter((a) => a.loggedIn).length,
    models: models.length ? models : [prefs.defaultModel],
    modules: enabledModuleIds(deps),
    iphone: remote.paired ? 'paired' : remote.enabled ? 'enabled' : 'off',
    agentChatPeopleCount: deps.getAgentChatPeopleCount(),
    cloudCount,
    autoSwitch: prefs.autoSwitch === true,
    permDefault: prefs.defaultMode,
    activeConversationsToday: activeToday,
    onboarding,
    crashes
  }
}

export function registerCoreExtensions(deps: CoreExtensionsDeps): CoreExtensions {
  const registry = new MainModuleRegistry({
    storageFactory: createFileModuleStorage(deps.dataDir),
    emitModuleEvent: deps.emitModuleEvent
  })

  const telemetry = new TelemetryManager({
    dataDir: deps.dataDir,
    getSignals: (crashes) => collectTelemetrySignals(deps, crashes)
  })

  const publicUpdates = new PublicUpdateChecker({
    currentVersion: deps.appVersion,
    enabled: () => telemetry.getState().prefs.updateCheckEnabled
  })

  deps.handle('mod:invoke', async (moduleId: unknown, action: unknown, ...args: unknown[]) => {
    if (typeof moduleId !== 'string' || !moduleId || typeof action !== 'string' || !action) {
      throw new Error('Invalid module invocation.')
    }
    return registry.invokeIpc(moduleId, action, ...args)
  })

  deps.handle('telemetry:state', () => telemetry.getState())
  deps.handle('telemetry:setPrefs', (patch: unknown) => {
    const clean = sanitizeTelemetryPrefs(patch, telemetry.getState().prefs)
    return telemetry.setPrefs(clean as Partial<TelemetryPrefs>)
  })
  deps.handle('telemetry:preview', () => telemetry.preview())

  deps.handle('publicUpdates:status', () => publicUpdates.getStatus())
  deps.handle('publicUpdates:check', () => publicUpdates.checkNow())

  const syncEnabledModules = (): Promise<void> => registry.sync(enabledModuleIds(deps))

  telemetry.start()
  publicUpdates.start()

  return {
    registry,
    telemetry,
    publicUpdates,
    syncEnabledModules,
    async dispose(): Promise<void> {
      telemetry.dispose()
      publicUpdates.dispose()
      await registry.disposeAll()
    }
  }
}

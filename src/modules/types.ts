// Stable contracts for optional Apex modules (builtin and fork-local).

export type SlotName =
  | 'topBanner'
  | 'conversationHeader'
  | 'sidebarHeader'
  | 'sidebarTools'
  | 'settingsBody'
  | 'globalOverlay'
  | 'windowRoute'

export type ModuleCategory =
  | 'collaboration'
  | 'mobile'
  | 'developer'
  | 'voice'
  | 'experimental'

export interface LocalizedText {
  en: string
  fr: string
}

export interface ApexModuleManifest {
  /** Stable identifier (e.g. 'githubBridge', 'remote', 'custom-analytics'). */
  id: string
  name: LocalizedText
  tagline: LocalizedText
  where?: LocalizedText
  category: ModuleCategory
  /** Enforced at the type level: all non-core modules start disabled on a fresh installation. */
  defaultEnabled: false
  /** Whether shown during first-run onboarding; defaults to false. */
  showInSetup?: boolean
  /** Hidden from voice control and unattended automation. */
  sensitive?: boolean
  /** Marked as developer-only in Settings > Modules. */
  developerOnly?: boolean
  /** Marked as experimental in Settings > Modules. */
  experimental?: boolean
  requirements?: LocalizedText
  /** Declarative UI slots this module renders when active. */
  slots?: readonly SlotName[]
}

export type Disposable = () => void | Promise<void>

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export type McpToolExecutor = (
  name: string,
  args: Record<string, unknown>,
  meta?: { conversationId?: string }
) => Promise<unknown>

export interface ModuleStorage {
  readonly path: string
  read<T>(fallback: T): T
  write(data: unknown): void
}

export interface MainModuleContext {
  readonly moduleId: string
  ipc: {
    handle(action: string, fn: (...args: unknown[]) => unknown | Promise<unknown>): Disposable
  }
  mcp: {
    registerTools(definitions: readonly McpToolDefinition[], execute: McpToolExecutor): Disposable
  }
  instructions: {
    contribute(provider: () => string | undefined): Disposable
  }
  events: {
    subscribe(handler: (event: unknown) => void): Disposable
  }
  storage: ModuleStorage
  emit(payload: unknown): void
  onDispose(fn: Disposable): void
}

export interface MainModule {
  activate(ctx: MainModuleContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}

export type SlotRenderer = (props: Record<string, unknown>) => unknown

export interface RendererModule {
  slots: Partial<Record<SlotName, SlotRenderer>>
}

export interface ApexModuleBundle {
  manifest: ApexModuleManifest
  loadMain?: () => Promise<MainModule>
  loadRenderer?: () => Promise<RendererModule>
}

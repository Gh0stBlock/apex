import { BUILTIN_MODULES } from './builtin'
import { LOCAL_MODULES } from './local'
import type {
  ApexModuleBundle,
  ApexModuleManifest,
  Disposable,
  MainModule,
  MainModuleContext,
  McpToolDefinition,
  McpToolExecutor,
  ModuleStorage,
  RendererModule,
  SlotName
} from './types'

interface ActiveEntry {
  bundle: ApexModuleBundle
  instance?: MainModule
  disposables: Disposable[]
  ipcHandlers: Map<string, (...args: unknown[]) => unknown | Promise<unknown>>
  mcpTools: Map<string, { definition: McpToolDefinition; execute: McpToolExecutor }>
  instructionProviders: Set<() => string | undefined>
  eventSubscribers: Set<(event: unknown) => void>
}

export interface MainModuleRegistryOptions {
  bundles?: readonly ApexModuleBundle[]
  storageFactory?: (moduleId: string) => ModuleStorage
  emitModuleEvent?: (moduleId: string, payload: unknown) => void
  onMcpChanged?: () => void
  onInstructionsChanged?: () => void
}

function createMemoryStorage(moduleId: string): ModuleStorage {
  let value: unknown = undefined
  return {
    path: `memory://modules/${moduleId}.json`,
    read<T>(fallback: T): T {
      return value === undefined ? fallback : (structuredClone(value) as T)
    },
    write(data: unknown): void {
      value = structuredClone(data)
    }
  }
}

/**
 * Main-process module registry with strict zero-footprint guarantees:
 * inactive modules are never imported, never instantiated, and register zero IPC/MCP/event hooks.
 */
export class MainModuleRegistry {
  private readonly bundles = new Map<string, ApexModuleBundle>()
  private readonly active = new Map<string, ActiveEntry>()
  private readonly storageFactory: (moduleId: string) => ModuleStorage
  private readonly emitModuleEvent: (moduleId: string, payload: unknown) => void
  private readonly onMcpChanged?: () => void
  private readonly onInstructionsChanged?: () => void

  constructor(options: MainModuleRegistryOptions = {}) {
    this.storageFactory = options.storageFactory ?? createMemoryStorage
    this.emitModuleEvent = options.emitModuleEvent ?? (() => undefined)
    this.onMcpChanged = options.onMcpChanged
    this.onInstructionsChanged = options.onInstructionsChanged
    for (const bundle of options.bundles ?? [...BUILTIN_MODULES, ...LOCAL_MODULES]) this.register(bundle)
  }

  register(bundle: ApexModuleBundle): void {
    const id = bundle.manifest.id
    if (this.bundles.has(id)) throw new Error(`Duplicate Apex module id: ${id}`)
    this.bundles.set(id, bundle)
  }

  listManifests(): ApexModuleManifest[] {
    return [...this.bundles.values()].map((bundle) => bundle.manifest)
  }

  getManifest(id: string): ApexModuleManifest | undefined {
    return this.bundles.get(id)?.manifest
  }

  isActive(id: string): boolean {
    return this.active.has(id)
  }

  activeIds(): string[] {
    return [...this.active.keys()]
  }

  async activate(id: string): Promise<boolean> {
    if (this.active.has(id)) return true
    const bundle = this.bundles.get(id)
    if (!bundle) return false

    const entry: ActiveEntry = {
      bundle,
      disposables: [],
      ipcHandlers: new Map(),
      mcpTools: new Map(),
      instructionProviders: new Set(),
      eventSubscribers: new Set()
    }

    /** Every registration returns its own undo, also run (in reverse order) when the module deactivates. */
    const tracked = (dispose: Disposable): Disposable => {
      entry.disposables.push(dispose)
      return dispose
    }
    const ctx: MainModuleContext = {
      moduleId: id,
      ipc: {
        handle: (action, fn) => {
          entry.ipcHandlers.set(action, fn)
          return tracked(() => {
            if (entry.ipcHandlers.get(action) === fn) entry.ipcHandlers.delete(action)
          })
        }
      },
      mcp: {
        registerTools: (definitions, execute) => {
          const names = definitions.map((definition) => definition.name)
          for (const definition of definitions) entry.mcpTools.set(definition.name, { definition, execute })
          this.onMcpChanged?.()
          return tracked(() => {
            const removed = names.filter((name) => entry.mcpTools.delete(name))
            if (removed.length) this.onMcpChanged?.()
          })
        }
      },
      instructions: {
        contribute: (provider) => {
          entry.instructionProviders.add(provider)
          this.onInstructionsChanged?.()
          return tracked(() => {
            if (entry.instructionProviders.delete(provider)) this.onInstructionsChanged?.()
          })
        }
      },
      events: {
        subscribe: (handler) => {
          entry.eventSubscribers.add(handler)
          return tracked(() => {
            entry.eventSubscribers.delete(handler)
          })
        }
      },
      storage: this.storageFactory(id),
      emit: (payload) => {
        if (this.active.has(id)) this.emitModuleEvent(id, payload)
      },
      onDispose: (fn) => {
        entry.disposables.push(fn)
      }
    }

    this.active.set(id, entry)
    try {
      if (bundle.loadMain) {
        const instance = await bundle.loadMain()
        entry.instance = instance
        await instance.activate(ctx)
      }
      return true
    } catch (error) {
      await this.deactivate(id)
      throw error
    }
  }

  async deactivate(id: string): Promise<void> {
    const entry = this.active.get(id)
    if (!entry) return
    this.active.delete(id)
    try {
      await entry.instance?.deactivate?.()
    } finally {
      for (const dispose of entry.disposables.splice(0).reverse()) {
        try {
          await dispose()
        } catch {
          /* Best-effort teardown so one faulty disposable never blocks others. */
        }
      }
      entry.ipcHandlers.clear()
      entry.mcpTools.clear()
      entry.instructionProviders.clear()
      entry.eventSubscribers.clear()
    }
  }

  /** Synchronizes active modules to match enabledIds without ever importing disabled modules. */
  async sync(enabledIds: Iterable<string>): Promise<void> {
    const desired = new Set(enabledIds)
    for (const id of [...this.active.keys()]) {
      if (!desired.has(id)) await this.deactivate(id)
    }
    for (const id of desired) {
      if (this.bundles.has(id) && !this.active.has(id)) await this.activate(id)
    }
  }

  async invokeIpc(moduleId: string, action: string, ...args: unknown[]): Promise<unknown> {
    const entry = this.active.get(moduleId)
    if (!entry) throw new Error(`Module "${moduleId}" is not active.`)
    const handler = entry.ipcHandlers.get(action)
    if (!handler) throw new Error(`Unknown action "${action}" on module "${moduleId}".`)
    return handler(...args)
  }

  listMcpTools(): McpToolDefinition[] {
    return [...this.active.values()].flatMap((entry) => [...entry.mcpTools.values()].map((item) => item.definition))
  }

  async executeMcpTool(name: string, args: Record<string, unknown>, meta?: { conversationId?: string }): Promise<unknown> {
    for (const entry of this.active.values()) {
      const tool = entry.mcpTools.get(name)
      if (tool) return tool.execute(name, args, meta)
    }
    throw new Error(`Unknown module MCP tool: ${name}`)
  }

  collectInstructions(): string[] {
    const lines: string[] = []
    for (const entry of this.active.values()) {
      for (const provider of entry.instructionProviders) {
        try {
          const text = provider()
          if (text && text.trim()) lines.push(text.trim())
        } catch {
          /* Faulty instruction provider must not break core prompts. */
        }
      }
    }
    return lines
  }

  dispatchEvent(event: unknown): void {
    for (const entry of this.active.values()) {
      for (const subscriber of entry.eventSubscribers) {
        try {
          subscriber(event)
        } catch {
          /* Faulty subscriber must not disrupt core event delivery. */
        }
      }
    }
  }

  async disposeAll(): Promise<void> {
    for (const id of [...this.active.keys()]) await this.deactivate(id)
  }
}

/**
 * Renderer-process module registry: resolves slot bundles only for active modules
 * and lazily loads renderer chunks on demand (zero imports for OFF modules).
 */
export class RendererModuleRegistry {
  private readonly bundles = new Map<string, ApexModuleBundle>()
  private readonly loaded = new Map<string, Promise<RendererModule>>()

  constructor(bundles: readonly ApexModuleBundle[] = [...BUILTIN_MODULES, ...LOCAL_MODULES]) {
    for (const bundle of bundles) this.register(bundle)
  }

  register(bundle: ApexModuleBundle): void {
    const id = bundle.manifest.id
    if (this.bundles.has(id)) throw new Error(`Duplicate renderer module id: ${id}`)
    this.bundles.set(id, bundle)
  }

  listManifests(): ApexModuleManifest[] {
    return [...this.bundles.values()].map((bundle) => bundle.manifest)
  }

  /** Returns only active bundles that declare the given slot and provide a renderer loader. */
  forSlot(slot: SlotName, enabledIds: ReadonlySet<string>): ApexModuleBundle[] {
    return [...this.bundles.values()].filter(
      (bundle) => enabledIds.has(bundle.manifest.id) && !!bundle.loadRenderer && !!bundle.manifest.slots?.includes(slot)
    )
  }

  loadRenderer(id: string): Promise<RendererModule> {
    const existing = this.loaded.get(id)
    if (existing) return existing
    const bundle = this.bundles.get(id)
    if (!bundle?.loadRenderer) return Promise.reject(new Error(`Module "${id}" has no renderer entry.`))
    const promise = bundle.loadRenderer()
    this.loaded.set(id, promise)
    promise.catch(() => {
      if (this.loaded.get(id) === promise) this.loaded.delete(id)
    })
    return promise
  }
}

export const rendererModuleRegistry = new RendererModuleRegistry()

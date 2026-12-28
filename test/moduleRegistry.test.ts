import { describe, expect, it, vi } from 'vitest'
import { CORE_CONFIG, resolveCoreConfig } from '../src/core/config'
import { BUILTIN_MODULES } from '../src/modules/builtin'
import { MainModuleRegistry, RendererModuleRegistry } from '../src/modules/registry'
import type { ApexModuleBundle } from '../src/modules/types'
import { APEX_MODULES } from '../src/shared/modules'

describe('CORE_CONFIG & fork overrides', () => {
  it('defaults to safe open-source settings with officialBuild=false and showDeliveryAutofix=false', () => {
    expect(CORE_CONFIG.appName).toBe('Apex')
    expect(CORE_CONFIG.officialBuild).toBe(false)
    expect(CORE_CONFIG.showDeliveryAutofix).toBe(false)
    expect(CORE_CONFIG.extraCategories).toEqual([])
    expect(CORE_CONFIG.extraWalletTokens).toEqual([])
  })

  it('merges fork LOCAL_CONFIG overrides cleanly without mutating defaults', () => {
    const custom = resolveCoreConfig({
      appName: 'Acme Apex',
      githubReleasesRepo: 'acme/apex-fork',
      showDeliveryAutofix: true,
      extraCategories: [{ id: 'acme', label: { en: 'Acme', fr: 'Acme' } }]
    })
    expect(custom.appName).toBe('Acme Apex')
    expect(custom.githubReleasesRepo).toBe('acme/apex-fork')
    expect(custom.showDeliveryAutofix).toBe(true)
    expect(custom.extraCategories).toHaveLength(1)
    expect(CORE_CONFIG.appName).toBe('Apex')
  })
})

describe('MainModuleRegistry lifecycle and zero-footprint guarantees', () => {
  it('enforces defaultEnabled=false across all builtin modules and matches APEX_MODULES', () => {
    for (const bundle of BUILTIN_MODULES) {
      expect(bundle.manifest.defaultEnabled).toBe(false)
    }
    expect(BUILTIN_MODULES.map(b => b.manifest.id).sort()).toEqual(APEX_MODULES.map(m => m.id).sort())
  })

  it('never imports or activates OFF modules and rejects IPC calls to inactive modules', async () => {
    const loadMain = vi.fn(async () => ({ activate: vi.fn() }))
    const bundle: ApexModuleBundle = {
      manifest: {
        id: 'fork-demo',
        name: { en: 'Fork Demo', fr: 'Démo Fork' },
        tagline: { en: 'Demo', fr: 'Démo' },
        category: 'developer',
        defaultEnabled: false,
        slots: ['topBanner']
      },
      loadMain
    }

    const registry = new MainModuleRegistry({ bundles: [bundle] })
    await registry.sync([])
    expect(loadMain).not.toHaveBeenCalled()
    expect(registry.isActive('fork-demo')).toBe(false)
    expect(registry.listMcpTools()).toEqual([])
    expect(registry.collectInstructions()).toEqual([])
    await expect(registry.invokeIpc('fork-demo', 'ping')).rejects.toThrow('not active')
  })

  it('activates, routes IPC/MCP/instructions/events/storage, and auto-disposes everything on deactivate', async () => {
    const onMcpChanged = vi.fn()
    const onInstructionsChanged = vi.fn()
    const emitted: unknown[] = []
    const receivedEvents: unknown[] = []
    const cleanupSpy = vi.fn()
    const deactivateSpy = vi.fn()

    const bundle: ApexModuleBundle = {
      manifest: {
        id: 'demo-mod',
        name: { en: 'Demo', fr: 'Démo' },
        tagline: { en: 'Demo module', fr: 'Module démo' },
        category: 'developer',
        defaultEnabled: false
      },
      loadMain: async () => ({
        activate(ctx) {
          ctx.ipc.handle('echo', (value) => ({ echoed: value, saved: ctx.storage.read({ count: 0 }) }))
          ctx.ipc.handle('save', (count) => {
            ctx.storage.write({ count })
            ctx.emit({ count })
            return true
          })
          ctx.mcp.registerTools(
            [{ name: 'demo_tool', description: 'Demo tool', inputSchema: { type: 'object' } }],
            async (_name, args) => ({ ok: true, args })
          )
          ctx.instructions.contribute(() => 'Demo module prompt guidance.')
          ctx.events.subscribe((event) => receivedEvents.push(event))
          ctx.onDispose(cleanupSpy)
        },
        deactivate: deactivateSpy
      })
    }

    const registry = new MainModuleRegistry({
      bundles: [bundle],
      emitModuleEvent: (id, payload) => emitted.push({ id, payload }),
      onMcpChanged,
      onInstructionsChanged
    })

    await registry.activate('demo-mod')
    expect(registry.isActive('demo-mod')).toBe(true)
    expect(onMcpChanged).toHaveBeenCalledTimes(1)
    expect(onInstructionsChanged).toHaveBeenCalledTimes(1)

    await registry.invokeIpc('demo-mod', 'save', 42)
    expect(await registry.invokeIpc('demo-mod', 'echo', 'hi')).toEqual({ echoed: 'hi', saved: { count: 42 } })
    expect(emitted).toEqual([{ id: 'demo-mod', payload: { count: 42 } }])

    expect(registry.listMcpTools().map((t) => t.name)).toEqual(['demo_tool'])
    expect(await registry.executeMcpTool('demo_tool', { x: 1 })).toEqual({ ok: true, args: { x: 1 } })
    expect(registry.collectInstructions()).toEqual(['Demo module prompt guidance.'])

    registry.dispatchEvent({ type: 'ping' })
    expect(receivedEvents).toEqual([{ type: 'ping' }])

    // Deactivation clears all resources automatically.
    await registry.deactivate('demo-mod')
    expect(deactivateSpy).toHaveBeenCalledTimes(1)
    expect(cleanupSpy).toHaveBeenCalledTimes(1)
    expect(registry.isActive('demo-mod')).toBe(false)
    expect(registry.listMcpTools()).toEqual([])
    expect(registry.collectInstructions()).toEqual([])
    await expect(registry.invokeIpc('demo-mod', 'echo', 'hi')).rejects.toThrow('not active')
    registry.dispatchEvent({ type: 'after-stop' })
    expect(receivedEvents).toHaveLength(1)
  })
})

describe('RendererModuleRegistry slot resolution', () => {
  it('returns only enabled bundles declaring the requested slot and never imports disabled ones', () => {
    const loadActive = vi.fn(async () => ({ slots: {} }))
    const loadInactive = vi.fn(async () => ({ slots: {} }))
    const reg = new RendererModuleRegistry([
      {
        manifest: {
          id: 'active-mod',
          name: { en: 'A', fr: 'A' },
          tagline: { en: 'A', fr: 'A' },
          category: 'developer',
          defaultEnabled: false,
          slots: ['settingsBody']
        },
        loadRenderer: loadActive
      },
      {
        manifest: {
          id: 'inactive-mod',
          name: { en: 'B', fr: 'B' },
          tagline: { en: 'B', fr: 'B' },
          category: 'developer',
          defaultEnabled: false,
          slots: ['settingsBody']
        },
        loadRenderer: loadInactive
      }
    ])

    const matched = reg.forSlot('settingsBody', new Set(['active-mod']))
    expect(matched.map((b) => b.manifest.id)).toEqual(['active-mod'])
    expect(loadInactive).not.toHaveBeenCalled()
  })
})

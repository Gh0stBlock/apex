import { Component, useEffect, useMemo, useState, type ReactNode } from 'react'
import { rendererModuleRegistry, type RendererModuleRegistry } from '../../../modules/registry'
import type { RendererModule, SlotName } from '../../../modules/types'
import { useApp } from '../store'

/** Isolates a faulty fork/optional module so it can never crash core Apex UI. */
export class ModuleErrorBoundary extends Component<{ moduleId: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error: Error): void { console.error(`[apex-module:${this.props.moduleId}]`, error) }
  render(): ReactNode {
    return this.state.failed ? <span className="visually-hidden" data-module-error={this.props.moduleId} /> : this.props.children
  }
}

function LoadedSlotItem({ moduleId, slot, props, registry }: {
  moduleId: string; slot: SlotName; props: Record<string, unknown>; registry: RendererModuleRegistry
}) {
  const [mod, setMod] = useState<RendererModule | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let active = true
    setFailed(false)
    void registry.loadRenderer(moduleId).then(
      loaded => { if (active) setMod(loaded) },
      () => { if (active) setFailed(true) }
    )
    return () => { active = false }
  }, [moduleId, registry])

  if (failed) return <span className="visually-hidden" data-module-error={moduleId} />
  const renderSlot = mod?.slots[slot]
  return renderSlot ? <>{renderSlot(props) as ReactNode}</> : null
}

export interface ModuleSlotProps {
  name: SlotName
  props?: Record<string, unknown>
  /** Optional explicit list of active module IDs (defaults to enabled modules from app prefs). */
  enabledIds?: readonly string[]
  registry?: RendererModuleRegistry
}

export function ModuleSlot({ name, props = {}, enabledIds, registry = rendererModuleRegistry }: ModuleSlotProps) {
  const prefModules = useApp(s => s.prefs?.modules)
  const activeSet = useMemo(() => {
    if (enabledIds) return new Set(enabledIds)
    return new Set(Object.entries(prefModules ?? {}).filter(([, on]) => on).map(([id]) => id))
  }, [enabledIds, prefModules])

  const bundles = useMemo(() => registry.forSlot(name, activeSet), [registry, name, activeSet])
  if (!bundles.length) return null

  return (
    <>
      {bundles.map(b => (
        <ModuleErrorBoundary key={b.manifest.id} moduleId={b.manifest.id}>
          <LoadedSlotItem moduleId={b.manifest.id} slot={name} props={props} registry={registry} />
        </ModuleErrorBoundary>
      ))}
    </>
  )
}

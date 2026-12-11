// @vitest-environment jsdom
import { act } from 'react'
import { useDomHost } from './helpers'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RendererModuleRegistry } from '../../src/modules/registry'
import { ModuleSlot } from '../../src/renderer/src/components/ModuleSlot'

const mocks = vi.hoisted(() => ({ state: { prefs: { modules: {} as Record<string, boolean> } } }))
vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (s: typeof mocks.state) => unknown) => select(mocks.state)
}))

const dom = useDomHost({ restoreMocks: true })

beforeEach(() => {mocks.state.prefs.modules = {}})


describe('ModuleSlot', () => {
  it('renders only active modules for a slot and isolates crashes in an ErrorBoundary', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const inactiveLoader = vi.fn(async () => ({ slots: { topBanner: () => <span>Never</span> } }))

    const registry = new RendererModuleRegistry([
      {
        manifest: {
          id: 'broken-fork-mod',
          name: { en: 'Broken', fr: 'Cassé' },
          tagline: { en: 'Throws on render', fr: 'Plante au rendu' },
          category: 'experimental',
          defaultEnabled: false,
          slots: ['topBanner']
        },
        loadRenderer: async () => ({
          slots: {
            topBanner: () => {
              const Crasher = () => { throw new Error('boom') }
              return <Crasher />
            }
          }
        })
      },
      {
        manifest: {
          id: 'healthy-fork-mod',
          name: { en: 'Healthy', fr: 'Sain' },
          tagline: { en: 'Renders fine', fr: 'OK' },
          category: 'developer',
          defaultEnabled: false,
          slots: ['topBanner']
        },
        loadRenderer: async () => ({
          slots: {
            topBanner: (props) => <div data-testid="healthy-slot">Hello {String(props.user)}</div>
          }
        })
      },
      {
        manifest: {
          id: 'disabled-mod',
          name: { en: 'Off', fr: 'Off' },
          tagline: { en: 'Off', fr: 'Off' },
          category: 'developer',
          defaultEnabled: false,
          slots: ['topBanner']
        },
        loadRenderer: inactiveLoader
      }
    ])

    await act(async () => {
      dom.root.render(
        <div data-testid="core-shell">
          <span>Core UI</span>
          <ModuleSlot
            name="topBanner"
            props={{ user: 'Apex' }}
            enabledIds={['broken-fork-mod', 'healthy-fork-mod']}
            registry={registry}
          />
        </div>
      )
    })

    // Core UI and healthy sibling survive the broken fork module crash.
    expect(dom.host.querySelector('[data-testid="core-shell"]')?.textContent).toContain('Core UI')
    expect(dom.host.querySelector('[data-testid="healthy-slot"]')?.textContent).toBe('Hello Apex')
    expect(dom.host.querySelector('[data-module-error="broken-fork-mod"]')).not.toBeNull()
    expect(inactiveLoader).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalled()
  })
})

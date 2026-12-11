import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, vi } from 'vitest'

export interface DomHost {
  readonly host: HTMLDivElement
  readonly root: Root
  render: (node: ReactNode) => Promise<void>
  remount: () => Promise<void>
}

export interface DomHostOptions {
  fakeTimers?: boolean
  restoreMocks?: boolean
  stubDialog?: boolean
  resizeObserver?: boolean
  observers?: boolean
  intersectionObserver?: unknown
  afterUnmount?: () => void
}

const NoopObserver = class { observe() {} disconnect() {} }

export function useDomHost(opts: DomHostOptions = {}): DomHost {
  let host!: HTMLDivElement
  let root!: Root
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    if (opts.fakeTimers) vi.useFakeTimers()
    if (opts.resizeObserver || opts.observers) vi.stubGlobal('ResizeObserver', NoopObserver)
    if (opts.observers) vi.stubGlobal('IntersectionObserver', NoopObserver)
    if ('intersectionObserver' in opts) vi.stubGlobal('IntersectionObserver', opts.intersectionObserver)
    if (opts.stubDialog) {
      Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
        configurable: true,
        value: function (this: HTMLDialogElement) { this.open = true }
      })
    }
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    opts.afterUnmount?.()
    if (opts.fakeTimers) vi.useRealTimers()
    if (opts.restoreMocks) vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  return {
    get host() { return host },
    get root() { return root },
    render: (node: ReactNode) => act(async () => root.render(node)),
    remount: async () => { await act(async () => root.unmount()); root = createRoot(host) }
  }
}

export const click = (el: Element): Promise<void> => act(async () => { (el as HTMLElement).click() })
export const submit = (form: HTMLFormElement): Promise<void> =>
  act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
export const nextFrame = (): Promise<void> => new Promise(r => requestAnimationFrame(() => r(undefined)))

export async function setField(field: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!
  await act(async () => {
    setter.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

export function resetMockFns(bag: Record<string, unknown>): void {
  for (const fn of Object.values(bag)) if (vi.isMockFunction(fn)) fn.mockReset()
}

export function mockTelemetryState(patch: Record<string, unknown> = {}) {
  return {
    prefs: { updateCheckEnabled: true, anonymousInstallCount: true, usageSummaryOptIn: false, silenceEngineTelemetry: false, ...(patch.prefs as Record<string, unknown> | undefined) },
    officialBuild: false,
    dntEnabled: false,
    apexTelemetryDisabled: false,
    envBlocked: false,
    endpoint: 'https://t.apex.app',
    log: [],
    ...patch
  }
}

export function mockTelemetryPreview(onboarding = 'done', accounts = '1', providers: string[] = ['claude'], models: string[] = ['claude-opus']) {
  return {
    endpoint: 'https://t.apex.app',
    tier0Url: 'https://t.apex.app/v1/update?v=0.5.133&arch=arm64&os=26&ch=stable&d=1&w=1&m=1&c=2026-12',
    tier0Query: { v: '0.5.133', arch: 'arm64', os: '26', ch: 'stable', d: '1', w: '1', m: '1', c: '2026-12' },
    tier1Payload: {
      schema: 1, v: '0.5.133', os: '26', arch: 'arm64', lang: 'en', c: '2026-12', d: 1, w: 1, m: 1,
      providers, accounts, models, modules: [], iphone: 'off', agentChatPeople: '0', cloud: '0',
      autoSwitch: false, permDefault: 'manual', activity: '0', onboarding,
      crashes: { renderer: 0, main: 0, engineExit: 0, bridge: 0 }
    }
  }
}

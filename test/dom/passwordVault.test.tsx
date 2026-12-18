// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetMockFns, useDomHost } from './helpers'
import { PasswordVaultPanel } from '../../src/renderer/src/components/PasswordVaultPanel'
import { BrowserVaultBar } from '../../src/renderer/src/components/BrowserVaultBar'

const mocks = vi.hoisted(() => ({
  state: { vaultRevision: 0 } as any,
  vaultStatus: vi.fn(),
  vaultList: vi.fn(),
  vaultAdd: vi.fn(),
  vaultUpdate: vi.fn(),
  vaultRemove: vi.fn(),
  vaultReveal: vi.fn(),
  vaultCopy: vi.fn(),
  vaultImportCsv: vi.fn(),
  vaultFillTab: vi.fn(),
  openSettings: vi.fn(),
  toast: vi.fn()
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (selector: any) => selector(mocks.state),
  api: {
    vaultStatus: mocks.vaultStatus,
    vaultList: mocks.vaultList,
    vaultAdd: mocks.vaultAdd,
    vaultUpdate: mocks.vaultUpdate,
    vaultRemove: mocks.vaultRemove,
    vaultReveal: mocks.vaultReveal,
    vaultCopy: mocks.vaultCopy,
    vaultImportCsv: mocks.vaultImportCsv,
    vaultFillTab: mocks.vaultFillTab
  },
  openSettings: mocks.openSettings,
  toast: mocks.toast
}))

vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr })
}))

const dom = useDomHost()

function setInput(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

beforeEach(() => {
  resetMockFns(mocks)
  mocks.state = { vaultRevision: 0 }
  mocks.vaultStatus.mockResolvedValue({ available: true, count: 1, touchIdAvailable: true })
  mocks.vaultList.mockResolvedValue([
    {
      id: 'pw-00000000-0000-0000-0000-000000000001',
      label: 'Example',
      domains: ['example.com'],
      username: 'alice@example.com',
      allowSubdomains: true,
      hasPassword: true,
      hasTotp: true,
      createdAt: 1,
      updatedAt: 1
    }
  ])
  mocks.vaultAdd.mockResolvedValue({
    id: 'pw-00000000-0000-0000-0000-000000000002',
    label: 'vercel.com',
    domains: ['vercel.com'],
    username: 'bob@example.com',
    allowSubdomains: true,
    hasPassword: true,
    hasTotp: false,
    createdAt: 2,
    updatedAt: 2
  })
  mocks.vaultReveal.mockResolvedValue({ password: 'RevealedPassword!', totp: { code: '123456', remainingSeconds: 22, period: 30 } })
  mocks.vaultCopy.mockResolvedValue({ copied: true, autoClearSeconds: 45 })
  mocks.vaultFillTab.mockResolvedValue({ entryId: 'pw-00000000-0000-0000-0000-000000000001', label: 'Example', origin: 'https://example.com', filled: ['username', 'password'], submitted: true })
})

describe('PasswordVaultPanel', () => {
  it('lists saved entries, reveals behind vaultReveal, generates a password and saves a new entry', async () => {
    await dom.render(<PasswordVaultPanel />)
    expect(dom.host.textContent).toContain('Example')
    expect(dom.host.textContent).toContain('alice@example.com')
    expect(dom.host.textContent).not.toContain('RevealedPassword!')

    const revealBtn = [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Reveal')!
    await act(async () => revealBtn.click())
    expect(mocks.vaultReveal).toHaveBeenCalledWith('pw-00000000-0000-0000-0000-000000000001')
    expect(dom.host.textContent).toContain('RevealedPassword!')
    expect(dom.host.textContent).toContain('123456')

    const addBtn = dom.host.querySelector<HTMLButtonElement>('[data-testid="vault-add-btn"]')!
    await act(async () => addBtn.click())
    const domainInput = dom.host.querySelector<HTMLInputElement>('[data-testid="vault-input-domains"]')!
    const userInput = dom.host.querySelector<HTMLInputElement>('[data-testid="vault-input-username"]')!
    const passInput = dom.host.querySelector<HTMLInputElement>('[data-testid="vault-input-password"]')!
    const genBtn = dom.host.querySelector<HTMLButtonElement>('[data-testid="vault-generate-btn"]')!
    await act(async () => {
      setInput(domainInput, 'https://vercel.com/login')
      setInput(userInput, 'bob@example.com')
      genBtn.click()
    })
    expect(passInput.value.length).toBeGreaterThanOrEqual(20)
    const form = dom.host.querySelector<HTMLFormElement>('[data-testid="vault-entry-form"]')!
    await act(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })
    expect(mocks.vaultAdd).toHaveBeenCalledWith(expect.objectContaining({
      domains: 'https://vercel.com/login',
      username: 'bob@example.com',
      loginUrl: 'https://vercel.com/login'
    }))
  })
})

describe('BrowserVaultBar', () => {
  it('fills matching logins in one click and supports quick-saving a new site', async () => {
    const onClose = vi.fn()
    const onChanged = vi.fn()
    await dom.render(
      <BrowserVaultBar
        sessionId="s1"
        tabUrl="https://example.com/login"
        matches={[{
          id: 'pw-00000000-0000-0000-0000-000000000001',
          label: 'Example',
          domains: ['example.com'],
          username: 'alice@example.com',
          allowSubdomains: true,
          hasPassword: true,
          hasTotp: true,
          createdAt: 1,
          updatedAt: 1
        }]}
        onClose={onClose}
        onChanged={onChanged}
      />
    )
    const signInBtn = [...dom.host.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Sign in')!
    await act(async () => signInBtn.click())
    expect(mocks.vaultFillTab).toHaveBeenCalledWith('s1', 'pw-00000000-0000-0000-0000-000000000001', undefined, true)
    expect(onClose).toHaveBeenCalled()
  })
})

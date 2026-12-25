// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { VaultRequest } from '../../src/shared/passwordVault'
import { click, submit, useDomHost } from './helpers'
import { CLICK_PAUSE_MS, TYPING_PAUSE_MS, VaultRequestDialog } from '../../src/renderer/src/components/VaultRequestDialog'

const mocks = vi.hoisted(() => ({
  state: { vaultRequests: [] as unknown[] }, vaultAnswer: vi.fn(), vaultDismiss: vi.fn(), vaultFocus: vi.fn(), toast: vi.fn()
}))
vi.mock('../../src/renderer/src/store', () => ({
  useApp: (select: (state: unknown) => unknown) => select(mocks.state),
  api: { vaultAnswer: mocks.vaultAnswer, vaultDismiss: mocks.vaultDismiss, vaultFocus: mocks.vaultFocus },
  toast: mocks.toast
}))
vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }) }))

const dom = useDomHost({ fakeTimers: true, stubDialog: true })
const request = (id: string, conversationId = id): VaultRequest => ({
  id, conversationId, conversationTitle: `Chat ${conversationId}`, label: `Site ${id}`, domains: [`${id}.example`], reason: 'Download the certificate.'
})
const show = async (requests: VaultRequest[], conversationId?: string) => { mocks.state = { vaultRequests: requests }; await dom.render(<VaultRequestDialog conversationId={conversationId} />) }
const popup = () => dom.host.querySelector<HTMLDialogElement>('[data-testid="vault-request"]')
const field = (name: string) => dom.host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
})

beforeEach(() => {
  mocks.vaultAnswer.mockReset().mockResolvedValue({ label: 'Site a' }); mocks.vaultDismiss.mockReset().mockResolvedValue(undefined)
  mocks.vaultFocus.mockReset().mockResolvedValue(undefined); mocks.toast.mockReset()
})

describe('Login pop-up', () => {
  it('opens with the name and site filled in, ready for the username', async () => {
    await show([])
    expect(popup()).toBeNull()
    await show([request('a')])
    expect(popup()!.open).toBe(true)
    expect(popup()!.textContent).toContain('Site a')
    expect(dom.host.querySelector('[data-testid="vault-request-site"]')!.textContent).toBe('a.example')
    expect(popup()!.textContent).toContain('Chat a')
    expect(document.activeElement).toBe(field('apex-login'))
    expect(field('apex-password').type).toBe('password')
    await type(field('apex-login'), 'me@example.com'); await type(field('apex-password'), 'S3cret')
    await submit(dom.host.querySelector('form')!)
    expect(mocks.vaultAnswer).toHaveBeenCalledExactlyOnceWith('a', { username: 'me@example.com', password: 'S3cret', allowSubdomains: true, label: 'Site a', domains: 'a.example' })
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Login saved'), 'info')
  })

  it('asks only for the password when the agent already knows the username', async () => {
    await show([{ ...request('a'), username: 'me@example.com' }])
    expect(field('apex-login').value).toBe('me@example.com')
    expect(document.activeElement).toBe(field('apex-password'))
  })

  it('keeps what was typed and explains when saving is refused', async () => {
    mocks.vaultAnswer.mockRejectedValueOnce(new Error("Error invoking remote method 'vault:answer': Error: Keychain unavailable."))
    await show([request('a')])
    await type(field('apex-login'), 'me'); await type(field('apex-password'), 'S3cret')
    await submit(dom.host.querySelector('form')!)
    expect(popup()!.querySelector('[role="alert"]')!.textContent).toBe('Keychain unavailable.')
    expect([field('apex-login').value, field('apex-password').value]).toEqual(['me', 'S3cret'])
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('never opens under the fingers of someone typing', async () => {
    await show([])
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' })) })
    await show([request('a')])
    expect(popup()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(TYPING_PAUSE_MS - 200); window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b' })); vi.advanceTimersByTime(300) })
    expect(popup()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(TYPING_PAUSE_MS) })
    expect(popup()!.open).toBe(true)
  })

  it('declines with the button or Escape, then shows the next request with empty fields', async () => {
    await show([request('a'), request('b')])
    await type(field('apex-password'), 'S3cret')
    await act(async () => { popup()!.dispatchEvent(new Event('cancel', { cancelable: true })) })
    expect(mocks.vaultDismiss).toHaveBeenCalledExactlyOnceWith('a')
    await show([request('b')])
    expect(popup()!.textContent).toContain('Site b')
    expect(field('apex-password').value).toBe('')
    await click([...popup()!.querySelectorAll('button')].find(button => button.textContent === 'Not now')!)
    expect(mocks.vaultDismiss).toHaveBeenLastCalledWith('b')
  })

  it('offers a saved password in one click, naming the login and the site', async () => {
    const reuse = { entryId: 'pw-1', label: 'Tenders', username: 'me@example.com' }
    await show([{ ...request('a'), username: 'me@example.com', reuse }])
    expect(popup()!.querySelector('[data-testid="vault-request-reuse"]')!.textContent).toBe('Use the password of Tenders (me@example.com) for a.example?')
    expect(popup()!.querySelectorAll('input')).toHaveLength(0)
    const button = (text: string) => [...popup()!.querySelectorAll('button')].find(item => item.textContent === text)!
    // A pop-up that opens by itself: neither a key nor a click already on its way may answer it.
    expect(document.activeElement?.tagName).toBe('H2')
    expect(button('Use this password').disabled).toBe(true)
    await act(async () => { vi.advanceTimersByTime(CLICK_PAUSE_MS) })
    await click(button('Use this password'))
    expect(mocks.vaultAnswer).toHaveBeenCalledExactlyOnceWith('a', { reuse: 'pw-1' })
    expect(mocks.toast).toHaveBeenCalledWith(expect.stringContaining('Login saved'), 'info')
  })

  it('lets the user type another password instead, or decline', async () => {
    await show([{ ...request('a'), username: 'me@example.com', reuse: { entryId: 'pw-1', label: 'Tenders', username: 'me@example.com' } }])
    const button = (text: string) => [...popup()!.querySelectorAll('button')].find(item => item.textContent === text)!
    await click(button('Not now'))
    expect(mocks.vaultDismiss).toHaveBeenCalledExactlyOnceWith('a')
    await click(button('Type another password'))
    expect(document.activeElement).toBe(field('apex-password'))
    await type(field('apex-password'), 'Other')
    await submit(dom.host.querySelector('form')!)
    expect(mocks.vaultAnswer).toHaveBeenCalledExactlyOnceWith('a', { username: 'me@example.com', password: 'Other', allowSubdomains: true, label: 'Site a', domains: 'a.example' })
  })

  it('shows a detached window only the request of its own conversation', async () => {
    await show([request('a')], 'b')
    expect(popup()).toBeNull()
    await show([request('a'), request('b')], 'b')
    expect(popup()!.textContent).toContain('Site b')
  })
})

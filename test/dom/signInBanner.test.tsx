// @vitest-environment jsdom
import { expect, it, vi, beforeEach } from 'vitest'
import { useDomHost } from './helpers'
import { SignInBanner, signInFailure } from '../../src/renderer/src/components/SignInBanner'
import type { Account, Item } from '../../src/shared/types'

const mocks = vi.hoisted(() => ({ api: { loginAccount: vi.fn(), cancelAccountLogin: vi.fn(), submitAccountLoginCode: vi.fn() }, continueOn: vi.fn(), toast: vi.fn() }))
vi.mock('../../src/renderer/src/store', () => ({ api: mocks.api, continueOn: mocks.continueOn, toast: mocks.toast, useApp: () => undefined }))
vi.mock('../../src/renderer/src/i18n', () => ({ useI18n: () => ({ language: 'en', t: (fr: string, en?: string) => en ?? fr }), translate: (text: string) => text }))

const EXPIRED = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again'
const account = (id: string, patch: Partial<Account> = {}): Account => ({ id, label: id, letter: id[0].toUpperCase(), color: '#888', kind: 'profile', configDir: `/p/${id}`, loggedIn: false, email: `${id}@example.com`, ...patch } as Account)
const notice = (id: string, text: string): Item => ({ id, kind: 'notice', tone: 'error', text })
const user = (id: string): Item => ({ id, kind: 'user', text: 'hello' } as Item)
const dom = useDomHost()
const banner = () => dom.host.querySelector('.sign-in-banner')
const button = (label: string) => [...dom.host.querySelectorAll('button')].find(b => b.textContent?.includes(label))

beforeEach(() => { mocks.api.loginAccount.mockReset().mockResolvedValue(undefined); mocks.continueOn.mockReset(); mocks.toast.mockReset() })

it('recognises only a trailing Claude sign-in error, ignoring usage rows after it', () => {
  expect(signInFailure([user('u'), notice('n', EXPIRED), { id: 'x', kind: 'usage' } as Item])).toBe('n')
  expect(signInFailure([notice('n', EXPIRED), user('u2')])).toBeUndefined()
  expect(signInFailure([notice('n', 'Tour interrompu : erreur pendant l’exécution')])).toBeUndefined()
  expect(signInFailure(undefined)).toBeUndefined()
})

it('stays hidden on a cold conversation whose account is connected, never connected, busy, or not Claude', async () => {
  await dom.render(<SignInBanner sessionId="s" account={account('a', { loggedIn: true })} accounts={[]} items={[]} working={false} />)
  expect(banner()).toBeNull()
  await dom.render(<SignInBanner sessionId="s" account={account('a', { email: undefined })} accounts={[]} items={[]} working={false} />)
  expect(banner()).toBeNull()
  await dom.render(<SignInBanner sessionId="s" account={account('a')} accounts={[]} items={[notice('n', EXPIRED)]} working />)
  expect(banner()).toBeNull()
  await dom.render(<SignInBanner sessionId="s" account={account('a', { provider: 'codex' })} accounts={[]} items={[notice('n', EXPIRED)]} working={false} />)
  expect(banner()).toBeNull()
})

it('offers Reconnect after an expired login, shows the pending sign-in, then hides with one confirmation', async () => {
  const items = [user('u'), notice('n', EXPIRED)]
  await dom.render(<SignInBanner sessionId="s" account={account('a')} accounts={[]} items={items} working={false} />)
  expect(banner()?.textContent).toContain('Claude sign-in expired')
  await dom.render(<SignInBanner sessionId="s" account={account('a')} accounts={[]} items={items} working={false} />)
  button('Reconnect')!.click()
  await dom.render(<SignInBanner sessionId="s" account={account('a', { loginPending: true })} accounts={[]} items={items} working={false} />)
  expect(mocks.api.loginAccount).toHaveBeenCalledWith('a')
  expect(button('Signing in')?.disabled).toBe(true)
  expect(button('Cancel sign-in')).toBeTruthy()
  await dom.render(<SignInBanner sessionId="s" account={account('a', { loggedIn: true })} accounts={[]} items={items} working={false} />)
  expect(banner()).toBeNull()
  expect(mocks.toast).toHaveBeenCalledTimes(1)
  expect(mocks.toast).toHaveBeenCalledWith('Account reconnected. Send your message again.', 'info')
})

it('keeps the banner when the browser sign-in fails to open, and offers other connected Claude accounts', async () => {
  mocks.api.loginAccount.mockRejectedValue(new Error('Could not open the browser'))
  const others = [account('b', { loggedIn: true }), account('c', { loggedIn: true, provider: 'codex' }), account('d')]
  await dom.render(<SignInBanner sessionId="s" account={account('a')} accounts={others} items={[notice('n', EXPIRED)]} working={false} />)
  button('Reconnect')!.click()
  await dom.render(<SignInBanner sessionId="s" account={account('a')} accounts={others} items={[notice('n', EXPIRED)]} working={false} />)
  expect(banner()).not.toBeNull()
  expect(mocks.toast).toHaveBeenCalledWith('Could not open the browser')
  expect([...dom.host.querySelectorAll('.banner-actions button')].map(b => b.textContent?.trim())).toEqual(['Reconnect', 'Switch to b'])
  button('Switch to b')!.click()
  expect(mocks.continueOn).toHaveBeenCalledWith('s', 'b')
})

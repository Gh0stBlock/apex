// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { useDomHost } from './helpers'
import { WorkActions } from '../../src/renderer/src/components/WorkActions'
const stub = vi.hoisted(() => ({
  cloud: vi.fn(async () => false),
  opinion: vi.fn(async () => 'A local answer'),
  accounts: [] as { id: string; provider: string; loggedIn: boolean; label: string }[]
}))
vi.mock('../../src/renderer/src/store', () => ({
  api: { workCloudReady: stub.cloud, workOpinion: stub.opinion },
  useApp: (fn: Function) => fn({ accounts: stub.accounts, sessions: [] }),
  toast: vi.fn(),
  select: vi.fn()
}))
vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ t: (fr: string, en?: string) => en ?? fr })
}))
vi.mock('../../src/renderer/src/components/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>
}))
const dom = useDomHost({ stubDialog: true })
it('exposes an unavailable cloud engine without enabling a local fallback', async () => {
  await dom.render(<WorkActions session="empty" request={{ action: 'cloud' }} close={() => {}} />)
  expect(dom.host.textContent).toContain('does not yet support cloud launch')
  expect(dom.host.querySelector<HTMLButtonElement>('footer .primary')?.disabled).toBe(true)
})
it('asks for a scoped opinion and restores it when the dialog is reopened', async () => {
  stub.accounts = [{ id: 'one', provider: 'codex', label: 'Code', loggedIn: true }]
  const show = () =>
    dom.render(
      <WorkActions
        session="opinion"
        request={{ action: 'opinion', message: 'first', quote: 'Only this excerpt' }}
        close={() => {}}
      />
    )
  await show()
  const input = dom.host.querySelectorAll('textarea')[1]
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      input,
      'Can you verify it?'
    )
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => dom.host.querySelector<HTMLButtonElement>('footer .primary')!.click())
  expect(stub.opinion).toHaveBeenCalledWith('opinion', 'one', 'Only this excerpt', 'Can you verify it?')
  await dom.remount()
  await show()
  expect(dom.host.textContent).toContain('A local answer')
})

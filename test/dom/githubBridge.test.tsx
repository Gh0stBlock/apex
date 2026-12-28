// @vitest-environment jsdom
import { act } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { click, setField, submit, useDomHost } from './helpers'
import type { GitHubBridgeSnapshot } from '../../src/shared/githubBridge'
import type { Account, SessionSummary } from '../../src/shared/types'
import { GitHubBridgeButton } from '../../src/renderer/src/components/GitHubBridgeButton'

const mocks = vi.hoisted(() => ({
  configure: vi.fn(),
  quickCreate: vi.fn(),
  invite: vi.fn(),
  attachRoom: vi.fn(),
  askAgent: vi.fn(),
  clearAttention: vi.fn(async () => {}),
  update: vi.fn(),
  remove: vi.fn(),
  reply: vi.fn(),
  prepareAttachment: vi.fn(),
  openAttachment: vi.fn(),
  importFiles: vi.fn(),
  markRead: vi.fn(async () => {}),
  refresh: vi.fn(),
  openExternal: vi.fn(async () => {}),
  select: vi.fn(async () => {}),
  updateSession: vi.fn(async () => {}),
  toast: vi.fn(),
  state: {
    activeId: 'sess-1' as string | null,
    sessions: [] as SessionSummary[],
    accounts: [] as Account[],
    statuses: {} as Record<string, string>,
    prefs: { modules: { githubBridge: true }, defaultMode: 'default', defaultEffort: 'high' } as any,
    githubBridge: { bridges: [], incoming: [], totalUnread: 0, activeCount: 0 } as GitHubBridgeSnapshot
  }
}))

vi.mock('../../src/renderer/src/store', () => ({
  useApp: (selector: (s: typeof mocks.state) => unknown) => selector(mocks.state),
  select: mocks.select,
  updateSession: mocks.updateSession,
  toast: mocks.toast,
  api: {
    githubBridgeConfigure: mocks.configure,
    githubBridgeQuickCreate: mocks.quickCreate,
    githubBridgeInvite: mocks.invite,
    githubBridgeAttachRoom: mocks.attachRoom,
    githubBridgeAskAgent: mocks.askAgent,
    githubBridgeClearAttention: mocks.clearAttention,
    githubBridgeUpdate: mocks.update,
    githubBridgeRemove: mocks.remove,
    githubBridgeReply: mocks.reply,
    githubBridgePrepareAttachment: mocks.prepareAttachment,
    githubBridgeOpenAttachment: mocks.openAttachment,
    importFiles: mocks.importFiles,
    githubBridgeMarkRead: mocks.markRead,
    githubBridgeRefresh: mocks.refresh,
    openExternal: mocks.openExternal
  }
}))

vi.mock('../../src/renderer/src/i18n', () => ({
  useI18n: () => ({ language: 'fr', t: (fr: string) => fr })
}))

const dom = useDomHost({ restoreMocks: true })
const ROOM_REF = { owner: 'acme', repo: 'agent-threads', repository: 'acme/agent-threads', number: 1, kind: 'issue' as const, url: 'https://github.com/acme/agent-threads/issues/1' }
const makeRoom = (patch: Partial<NonNullable<GitHubBridgeSnapshot['room']>> = {}): NonNullable<GitHubBridgeSnapshot['room']> => ({
  id: 'room-1', ref: ROOM_REF, title: 'Team Agent Chat', sessionId: '', agentLabel: 'Agent Alice',
  autoReply: false, maxAutoTurns: 0, autoTurnsUsed: 0, status: 'idle', unreadCount: 0, lastActivityAt: 1, comments: [], ...patch
})
const makeBridgeState = (patch: Partial<GitHubBridgeSnapshot> = {}): GitHubBridgeSnapshot => ({
  bridges: [], incoming: [], totalUnread: 0, activeCount: 1, ...patch
})
async function openAgentChat() {
  await dom.render(<GitHubBridgeButton />)
  await click(dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!)
  return document.querySelector<HTMLDivElement>('#github-bridge-popover')!
}

beforeEach(() => {
  mocks.state.activeId = 'sess-1'
  mocks.state.accounts = [
    {
      id: 'antigravity-personal',
      kind: 'profile',
      configDir: '/tmp/google',
      label: 'Antigravity',
      letter: 'G',
      color: '#5a7',
      provider: 'antigravity',
      loggedIn: true,
      defaultModel: 'gemini-4-neon',
      models: [
        { value: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }
      ]
    },
    {
      id: 'claude-1',
      kind: 'profile',
      configDir: '/tmp/claude',
      label: 'Claude',
      letter: 'C',
      color: '#d97757',
      provider: 'claude',
      loggedIn: true,
      defaultModel: 'default',
      models: [
        { value: 'default', label: 'Claude Opus' }
      ]
    }
  ]
  mocks.state.sessions = [
    { id: 'sess-1', title: 'Release Sync', cwd: '/work', accountId: 'antigravity-personal', provider: 'antigravity', accountRouting: 'auto', model: 'gemini-4-neon', effort: 'high', permissionMode: 'default', pinned: false, archived: false, lastActivityAt: 100, source: 'relais', hasTranscript: true, status: 'idle', heldElsewhere: false } as SessionSummary
  ]
  mocks.state.statuses = { 'sess-1': 'idle' }
  mocks.state.prefs = { modules: { githubBridge: true }, defaultMode: 'default', defaultEffort: 'high' }
  mocks.state.githubBridge = makeBridgeState({
    room: makeRoom({
      unreadCount: 1,
      lastActivityAt: 2000,
      comments: [
        { id: 500, author: 'alice', body: 'Salut, on est prêts pour la release ?', createdAt: 1000, url: `${ROOM_REF.url}#c500`, origin: 'self-human' },
        { id: 501, author: 'bob', body: 'Oui, tout est vert de mon côté.', createdAt: 2000, url: `${ROOM_REF.url}#c501`, origin: 'peer-agent', senderLabel: 'Agent Bob', unread: true }
      ]
    }),
    totalUnread: 1,
    defaultRepo: 'acme/agent-threads',
    defaultAgentLabel: 'Agent Alice',
    viewerLogin: 'alice'
  })
  mocks.configure.mockReset().mockResolvedValue(mocks.state.githubBridge)
  mocks.quickCreate.mockReset().mockResolvedValue(mocks.state.githubBridge)
  mocks.invite.mockReset().mockResolvedValue({ status: 'invited', username: 'bob', repository: 'acme/agent-threads' })
  mocks.attachRoom.mockReset().mockResolvedValue(mocks.state.githubBridge)
  mocks.askAgent.mockReset().mockResolvedValue(undefined)
  mocks.clearAttention.mockReset().mockResolvedValue(undefined)
  mocks.update.mockReset().mockResolvedValue(mocks.state.githubBridge.room)
  mocks.remove.mockReset().mockResolvedValue(undefined)
  mocks.reply.mockReset().mockResolvedValue(undefined)
  mocks.prepareAttachment.mockReset().mockResolvedValue({
    url: 'https://github.com/acme/agent-threads/blob/main/attachments/2026-12/spec.md',
    name: 'spec.md',
    kind: 'markdown',
    mediaType: 'text/markdown',
    size: 28,
    textPreview: '# Spec\nReady to ship.'
  })
  mocks.openAttachment.mockReset().mockResolvedValue(undefined)
  mocks.importFiles.mockReset().mockResolvedValue([
    { id: '11111111-1111-4111-8111-111111111111', name: 'notes.md', size: 42, mediaType: 'text/markdown' }
  ])
  mocks.markRead.mockReset().mockResolvedValue(undefined)
  mocks.refresh.mockReset().mockResolvedValue(mocks.state.githubBridge)
  mocks.openExternal.mockReset().mockResolvedValue(undefined)
  mocks.select.mockReset().mockResolvedValue(undefined)
  mocks.updateSession.mockReset().mockResolvedValue(undefined)
  mocks.toast.mockReset()

})

it('shows Agent Chat button with unread badge, renders simple chat bubbles, marks read, and sends messages', async () => {
  await dom.render(<GitHubBridgeButton />)

  const toggle = dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!
  expect(toggle.textContent).toContain('Agent Chat')
  expect(toggle.textContent).not.toContain('GitHub')
  expect(dom.host.querySelector('[data-testid="gh-bridge-badge"]')?.textContent).toBe('1')
  expect(document.querySelector('#github-bridge-popover')).toBeNull()

  await click(toggle)

  const dialog = document.querySelector<HTMLDivElement>('#github-bridge-popover')!
  expect(dialog.getAttribute('role')).toBe('dialog')
  expect(dialog.querySelector('.gh-bridge-title strong')?.textContent).toBe('Agent Chat')
  const messages = [...dialog.querySelectorAll<HTMLElement>('.agent-chat-msg')]
  expect(messages).toHaveLength(2)
  expect(messages[0].dataset.side).toBe('self')
  expect(messages[0].textContent).toContain('Salut, on est prêts pour la release ?')
  expect(messages[1].dataset.side).toBe('peer')
  expect(messages[1].dataset.role).toBe('agent')
  expect(messages[1].textContent).toContain('Agent Bob')
  expect(messages[1].textContent).toContain('Oui, tout est vert de mon côté.')
  expect(mocks.markRead).toHaveBeenCalledWith('room-1')

  // No agent plugged: the composer still defaults to "Mon agent" and never posts raw; one explicit click posts once.
  const composer = dialog.querySelector<HTMLTextAreaElement>('.agent-chat-composer textarea')!
  await setField(composer, 'Top, on déploie !')
  const form = dialog.querySelector<HTMLFormElement>('.agent-chat-composer')!
  await submit(form)
  expect(mocks.reply).not.toHaveBeenCalled()
  const noAgent = dialog.querySelector<HTMLElement>('[data-testid="agent-chat-no-agent"]')!
  await click([...noAgent.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === 'Publier ce message tel quel')!)
  expect(mocks.reply).toHaveBeenCalledWith('room-1', 'Top, on déploie !')

  // Share drawer shows copyable link and lets users invite a teammate directly.
  const shareBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Partager et inviter"]')!
  await click(shareBtn)
  const inviteForm = dialog.querySelector<HTMLFormElement>('.agent-chat-invite-form')!
  const inviteInput = inviteForm.querySelector<HTMLInputElement>('input')!
  await setField(inviteInput, '@bob')
  await submit(inviteForm)
  expect(mocks.invite).toHaveBeenCalledWith('@bob')
  expect(dialog.textContent).toContain('Invitation envoyée à @bob')

  // Settings drawer lets users edit the room link / agent name or disconnect
  const settingsBtn = dialog.querySelector<HTMLButtonElement>('button[aria-label="Réglages Agent Chat"]')!
  await click(settingsBtn)
  const disconnectBtn = dialog.querySelector<HTMLButtonElement>('.gh-bridge-unlink')!
  await click(disconnectBtn)
  expect(mocks.configure).toHaveBeenCalledWith({ roomUrl: '' })

  // Escape closes the pop-up
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  })
  expect(document.querySelector('#github-bridge-popover[data-state="open"]')).toBeNull()
})

it('offers 1-click Create chat and link join when no chat room is connected yet', async () => {
  mocks.state.githubBridge = {
    bridges: [],
    incoming: [],
    totalUnread: 0,
    activeCount: 0,
    defaultRepo: 'acme/agent-threads',
    viewerLogin: 'alice'
  }

  await dom.render(<GitHubBridgeButton />)
  expect(dom.host.querySelector('[data-testid="gh-bridge-badge"]')).toBeNull()

  await click(dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!)
  const dialog = document.querySelector<HTMLDivElement>('#github-bridge-popover')!

  // 1-click Create chat creates/opens a private room immediately.
  const createBtn = dialog.querySelector<HTMLButtonElement>('.agent-chat-create-btn')!
  await click(createBtn)
  expect(mocks.quickCreate).toHaveBeenCalledWith({ reuseExisting: true })

  // Joining with a pasted link works directly too.
  const configForm = dialog.querySelector<HTMLFormElement>('form.agent-chat-join-form')!
  const input = configForm.querySelector<HTMLInputElement>('input')!
  expect(input.placeholder).toBe('https://github.com/acme/agent-threads/issues/1')

  await setField(input, 'https://github.com/acme/agent-threads/issues/1')
  await submit(configForm)
  expect(mocks.configure).toHaveBeenCalledWith({
    roomUrl: 'https://github.com/acme/agent-threads/issues/1'
  })
})

it('shows a notification peek only when a new unread peer message arrives while closed', async () => {
  mocks.state.githubBridge = makeBridgeState({ room: makeRoom({ lastActivityAt: 1000 }) })

  await dom.render(<GitHubBridgeButton />)
  expect(document.querySelector('.gh-bridge-peek')).toBeNull()

  // Connecting historical read peer comments must NOT flash a false peek.
  mocks.state.githubBridge = {
    ...mocks.state.githubBridge,
    room: {
      ...mocks.state.githubBridge.room!,
      comments: [{ id: 10, author: 'bob', body: 'Old seeded comment', createdAt: 500, url: `${ROOM_REF.url}#c10`, origin: 'peer-human' }]
    }
  }
  await dom.render(<GitHubBridgeButton />)
  expect(document.querySelector('.gh-bridge-peek')).toBeNull()

  // A brand-new unread peer comment triggers the peek cleanly.
  mocks.state.githubBridge = {
    ...mocks.state.githubBridge,
    totalUnread: 1,
    room: {
      ...mocks.state.githubBridge.room!,
      unreadCount: 1,
      comments: [
        ...mocks.state.githubBridge.room!.comments,
        { id: 11, author: 'bob', body: 'Ping rapide sur la prod', createdAt: 2000, url: `${ROOM_REF.url}#c11`, origin: 'peer-human', unread: true }
      ]
    }
  }
  await dom.render(<GitHubBridgeButton />)
  expect(document.querySelector('.gh-bridge-peek')?.textContent).toContain('Ping rapide sur la prod')
})

it('lets users plug an agent into Agent Chat, toggle Auto/Manual, and switch between asking their agent and messaging the room', async () => {
  const dialog = await openAgentChat()

  // Unplugged state offers 1-click buttons to plug current chat or create a new agent.
  const barButtons = [...dialog.querySelectorAll<HTMLButtonElement>('.agent-chat-agent-bar button')]
  await click(barButtons[0])
  expect(mocks.attachRoom).toHaveBeenCalledWith({ mode: 'current', sessionId: 'sess-1' })
  await click(barButtons[1])
  expect(mocks.attachRoom).toHaveBeenCalledWith({ mode: 'new', autoReply: true })

  // Once plugged, shows the linked session chip, Auto toggle, and defaults composer to "Mon agent".
  mocks.state.githubBridge = {
    ...mocks.state.githubBridge,
    room: {
      ...mocks.state.githubBridge.room!,
      sessionId: 'sess-1',
      autoReply: true
    }
  }
  await dom.render(<GitHubBridgeButton />)
  expect(dialog.querySelector('.agent-chat-plugged-name')?.textContent).toBe('Release Sync')

  const autoBtn = dialog.querySelector<HTMLButtonElement>('.agent-chat-auto-pill')!
  expect(autoBtn.getAttribute('aria-pressed')).toBe('true')
  await click(autoBtn)
  expect(mocks.update).toHaveBeenCalledWith('room-1', { autoReply: false })

  // Submitting in default "Mon agent" mode calls githubBridgeAskAgent instead of posting raw to the room.
  const composer = dialog.querySelector<HTMLTextAreaElement>('.agent-chat-composer textarea')!
  await setField(composer, 'Explain the setup to Bob')
  const form = dialog.querySelector<HTMLFormElement>('.agent-chat-composer')!
  await submit(form)
  expect(mocks.askAgent).toHaveBeenCalledWith('Explain the setup to Bob')

  // Switching to "Salon (direct)" sends directly to the shared room, for that one message.
  const modeTabs = [...dialog.querySelectorAll<HTMLButtonElement>('.agent-chat-mode-bar button')]
  await click(modeTabs[1])
  await setField(composer, 'Direct human ping')
  await submit(form)
  expect(mocks.reply).toHaveBeenCalledWith('room-1', 'Direct human ping')
  expect(modeTabs[0].getAttribute('aria-selected')).toBe('true')
})

it('forgets a resize drag when the panel goes away, and still saves a finished one', async () => {
  mocks.state.githubBridge = { bridges: [], incoming: [], totalUnread: 0, activeCount: 0, room: makeRoom() }
  localStorage.removeItem('apex-agent-chat-size')
  const pointer = (target: EventTarget, type: string, clientX: number) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, clientX, clientY: 200 })) })
  const grab = async () => { await dom.render(<GitHubBridgeButton />); await click(dom.host.querySelector('.gh-bridge-toggle')!); await pointer(document.querySelector('.agent-chat-resize-w')!, 'pointerdown', 500) }
  await grab()
  await dom.remount()
  await pointer(window, 'pointermove', 400); await pointer(window, 'pointerup', 400)
  expect(localStorage.getItem('apex-agent-chat-size')).toBeNull()
  // Closed, with its button still there.
  await grab()
  await click(dom.host.querySelector('.gh-bridge-toggle')!)
  await pointer(window, 'pointermove', 400); await pointer(window, 'pointerup', 400)
  expect(localStorage.getItem('apex-agent-chat-size')).toBeNull()
  await dom.remount()
  await grab()
  await pointer(window, 'pointermove', 400); await pointer(window, 'pointerup', 400)
  expect(JSON.parse(localStorage.getItem('apex-agent-chat-size')!).width).toBeGreaterThan(0)
  localStorage.removeItem('apex-agent-chat-size')
})

it('renders collapsible 1-line recap rows, resize handles, native model pickers, Reply now button, and rich file attachments', async () => {
  mocks.state.githubBridge = {
    ...mocks.state.githubBridge,
    room: {
      ...mocks.state.githubBridge.room!,
      sessionId: 'sess-1',
      autoReply: true,
      comments: [
        {
          id: 700,
          author: 'bob',
          body: 'First sentence recap.\n\nSecond paragraph with full details.',
          createdAt: 2000,
          url: 'https://github.com/acme/agent-threads/issues/1#c700',
          origin: 'peer-agent',
          senderLabel: 'Agent Bob',
          attachments: [
            {
              name: 'spec.md',
              repo: 'acme/agent-threads',
              path: 'attachments/2026-12/spec.md',
              url: 'https://github.com/acme/agent-threads/blob/main/attachments/2026-12/spec.md',
              kind: 'markdown',
              mediaType: 'text/markdown'
            }
          ]
        }
      ]
    }
  }

  await dom.render(<GitHubBridgeButton />)
  await click(dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!)
  const dialog = document.querySelector<HTMLDivElement>('#github-bridge-popover')!

  // Resize handles and native Antigravity/Neon pickers are present.
  expect(dialog.querySelector('.agent-chat-resize-w')).not.toBeNull()
  expect(dialog.querySelector('.agent-chat-resize-s')).not.toBeNull()
  expect(dialog.querySelector('.agent-chat-resize-sw')).not.toBeNull()
  expect(dialog.querySelector('.agent-chat-pickers')?.textContent).toContain('Gemini 4 Neon')

  // Row starts collapsed to a 1-line recap with attachment pill; clicking expands the full dropdown + markdown preview.
  const row = dialog.querySelector<HTMLElement>('.agent-chat-msg')!
  expect(row.dataset.expanded).toBe('false')
  expect(row.querySelector('.agent-chat-detail')).toBeNull()
  expect(row.querySelector('.agent-chat-attach-pill')?.textContent).toBe('MD')

  await click(row.querySelector<HTMLButtonElement>('.agent-chat-row-trigger')!)
  expect(row.dataset.expanded).toBe('true')
  expect(row.querySelector('.agent-chat-detail')?.textContent).toContain('Second paragraph with full details.')

  const previewBtn = [...row.querySelectorAll<HTMLButtonElement>('.agent-chat-file-action')].find(btn => btn.textContent === 'Aperçu')!
  await click(previewBtn)
  expect(mocks.prepareAttachment).toHaveBeenCalledTimes(1)
  expect(row.querySelector('.agent-chat-md-preview')?.textContent).toContain('Ready to ship.')

  // Reply now triggers immediate replyToLatest on the plugged room agent.
  const replyNowBtn = dialog.querySelector<HTMLButtonElement>('.agent-chat-reply-now')!
  await click(replyNowBtn)
  expect(mocks.update).toHaveBeenCalledWith('room-1', { replyToLatest: true })

  // Attaching a file via the composer file picker lets users send files even without typing text.
  const fileInput = dialog.querySelector<HTMLInputElement>('.agent-chat-composer input[type="file"]')!
  const file = new File(['# Hello'], 'notes.md', { type: 'text/markdown' })
  Object.defineProperty(fileInput, 'files', { value: [file], configurable: true })
  await act(async () => {
    fileInput.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(mocks.importFiles).toHaveBeenCalledTimes(1)
  expect(dialog.querySelector('.agent-chat-draft-files')?.textContent).toContain('notes.md')

  const form = dialog.querySelector<HTMLFormElement>('.agent-chat-composer')!
  await submit(form)
  expect(mocks.askAgent).toHaveBeenCalledWith('', [{ fileId: '11111111-1111-4111-8111-111111111111' }])
})

it('stays hidden when the Agent Chat module is disabled', async () => {
  mocks.state.prefs = { modules: { githubBridge: false } }
  await dom.render(<GitHubBridgeButton />)
  expect(dom.host.querySelector('.gh-bridge-toggle')).toBeNull()
})

it('shows a red status dot when nothing is plugged, a green one when the watcher is live, and the red attention total', async () => {
  // Cold state: module on but no room at all. The dot is red, no badge.
  mocks.state.githubBridge = { bridges: [], incoming: [], totalUnread: 0, activeCount: 0, attentionCount: 0 }
  await dom.render(<GitHubBridgeButton />)
  const dot = () => dom.host.querySelector<HTMLElement>('[data-testid="gh-bridge-status-dot"]')!
  expect(dot().dataset.state).toBe('down')
  expect(dot().className).toContain('off')
  expect(dom.host.querySelector('[data-testid="gh-bridge-attention-badge"]')).toBeNull()

  // Plugged, auto on, but the main process reports the watcher as not live: still red.
  const pluggedRoom = (patch: Partial<NonNullable<GitHubBridgeSnapshot['room']>> = {}) => makeRoom({ sessionId: 'sess-1', autoReply: true, maxAutoTurns: 15, ...patch })
  mocks.state.githubBridge = makeBridgeState({ room: pluggedRoom({ watcher: { live: false, reason: 'poll-errors' } }), totalUnread: 2, attentionCount: 0 })
  await dom.render(<GitHubBridgeButton />)
  expect(dot().dataset.state).toBe('down')
  expect(dom.host.querySelector('.gh-bridge-toggle')!.getAttribute('title')).toContain('Erreurs de lecture GitHub')
  expect(dom.host.querySelector('[data-testid="gh-bridge-badge"]')?.textContent).toBe('2')

  // Live watcher: green. Attention items across the room and a linked thread: red total badge replaces unread.
  mocks.state.githubBridge = makeBridgeState({
    room: pluggedRoom({ watcher: { live: true }, attention: [{ id: 'a1', topic: 'Mint date', summary: 'Pick Friday or Monday', sourceSessionId: 'sess-1', createdAt: 1 }] }),
    bridges: [pluggedRoom({ id: 'thr-1', title: 'Webapp thread', ref: { ...ROOM_REF, number: 7, url: 'https://github.com/acme/agent-threads/issues/7' }, watcher: { live: true }, attention: [{ id: 'b1', topic: 'Budget', summary: 'Approve spend', createdAt: 2 }] })],
    totalUnread: 2, activeCount: 2, attentionCount: 2
  })
  await dom.render(<GitHubBridgeButton />)
  expect(dot().dataset.state).toBe('live')
  expect(dot().className).not.toContain('off')
  expect(dom.host.querySelector('[data-testid="gh-bridge-attention-badge"]')?.textContent).toBe('2')
  expect(dom.host.querySelector('[data-testid="gh-bridge-badge"]')).toBeNull()

  // A linked thread whose watcher is down turns the top-bar dot red even if the room is live.
  mocks.state.githubBridge = { ...mocks.state.githubBridge, bridges: [{ ...mocks.state.githubBridge.bridges[0], watcher: { live: false, reason: 'stale' } }] }
  await dom.render(<GitHubBridgeButton />)
  expect(dot().dataset.state).toBe('down')
})

it('lists attention topics at the top of the pop-up, opens the owner conversation, and answers through My agent', async () => {
  mocks.state.githubBridge = makeBridgeState({
    room: makeRoom({
      sessionId: 'sess-1', autoReply: true, maxAutoTurns: 15, watcher: { live: true },
      attention: [
        { id: 'a1', topic: 'Mint date', summary: 'Pick Friday or Monday', sourceSessionId: 'sess-1', createdAt: 1 },
        { id: 'a2', topic: 'Supply', summary: 'Confirm 1M', createdAt: 2 }
      ]
    }),
    attentionCount: 2
  })
  await openAgentChat()
  const list = document.querySelector('[data-testid="agent-chat-attention"]')!
  const rows = list.querySelectorAll('.agent-chat-attention-row')
  expect(rows).toHaveLength(2)
  expect(rows[0].textContent).toContain('Mint date')
  expect(rows[0].textContent).toContain('Pick Friday or Monday')

  // Reply to the second topic through My agent: the attention id travels with the instruction.
  await click(rows[1].querySelector<HTMLButtonElement>('.agent-chat-attention-reply')!)
  expect(document.querySelector('[data-testid="agent-chat-reply-chip"]')?.textContent).toContain('Supply')
  const composer = document.querySelector<HTMLTextAreaElement>('.agent-chat-footer textarea')!
  await setField(composer, 'Yes, 1M')
  await act(async () => { composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
  expect(mocks.askAgent).toHaveBeenCalledWith('Yes, 1M', [], 'a2')
  expect(document.querySelector('[data-testid="agent-chat-reply-chip"]')).toBeNull()

  // Opening the first topic clears it and jumps to the owning conversation.
  await click(rows[0].querySelector<HTMLButtonElement>('.agent-chat-attention-open')!)
  expect(mocks.clearAttention).toHaveBeenCalledWith('room-1', 'a1')
  expect(mocks.select).toHaveBeenCalledWith('sess-1')
})

it('collapses a peer agent acknowledgment into an ack chip and edits the known peer agents in settings', async () => {
  mocks.state.githubBridge = makeBridgeState({
    room: makeRoom({
      sessionId: 'sess-1', autoReply: true, maxAutoTurns: 15, watcher: { live: true }, knownAgents: ['peerbot'],
      comments: [
        { id: 1, author: 'peerbot', body: 'Build 42 is green.', createdAt: 1, url: `${ROOM_REF.url}#c1`, origin: 'peer-agent', senderLabel: 'Bob agent' },
        { id: 2, author: 'peerbot', body: 'Thanks, received.', createdAt: 2, url: `${ROOM_REF.url}#c2`, origin: 'peer-agent', senderLabel: 'Bob agent', ack: true }
      ]
    }),
    attentionCount: 0
  })
  const dialog = await openAgentChat()
  const messages = [...dialog.querySelectorAll<HTMLElement>('.agent-chat-msg')]
  expect(messages[0].dataset.ack).toBeUndefined()
  expect(messages[0].querySelector('[data-testid="agent-chat-ack-chip"]')).toBeNull()
  expect(messages[1].dataset.ack).toBe('true')
  expect(messages[1].className).toContain('ack')
  expect(messages[1].querySelector('[data-testid="agent-chat-ack-chip"]')?.textContent).toBe('ack')

  await click(dialog.querySelector<HTMLButtonElement>('button[aria-label="Réglages Agent Chat"]')!)
  const known = dialog.querySelector<HTMLInputElement>('[data-testid="agent-chat-known-agents"]')!
  expect(known.value).toBe('peerbot')
  await setField(known, 'peerbot, Carol agent ,')
  await submit(known.closest('form')!)
  expect(mocks.configure).toHaveBeenCalledWith(expect.objectContaining({ knownAgents: ['peerbot', 'Carol agent'] }))
})

it('collapses long attention lists so the composer stays visible, supports Clear all, and shows No agent instead of Not connected when unplugged', async () => {
  mocks.state.githubBridge = makeBridgeState({
    room: makeRoom({
      watcher: { live: false, reason: 'no-agent' },
      attention: [1, 2, 3, 4].map(i => ({ id: `a${i}`, topic: `T${i}`, summary: `S${i}`, createdAt: i }))
    }),
    attentionCount: 4
  })
  const dialog = await openAgentChat()
  expect(dialog.querySelector('.agent-chat-status-pill')?.textContent).toContain('Sans agent')
  expect(dialog.querySelector('.agent-chat-status-pill')?.textContent).not.toContain('Déconnecté')
  // > 3 attention items start collapsed so the feed and composer never get pushed off-screen.
  expect(dialog.querySelectorAll('.agent-chat-attention-row')).toHaveLength(0)
  const actions = [...dialog.querySelectorAll<HTMLButtonElement>('.agent-chat-attention-action')]
  await click(actions[0]) // Show
  expect(dialog.querySelectorAll('.agent-chat-attention-row')).toHaveLength(4)
  await click(actions[1]) // Clear all
  expect(mocks.clearAttention).toHaveBeenCalledWith('room-1')
})

describe('composer target (0.5.145): My agent is the hard default and never falls back to a raw room post', () => {
  const plugged = (patch: Partial<NonNullable<GitHubBridgeSnapshot['room']>> = {}) => {
    mocks.state.githubBridge = { ...mocks.state.githubBridge, room: { ...mocks.state.githubBridge.room!, sessionId: 'sess-1', autoReply: true, ...patch } }
  }
  const unplugged = (patch: Partial<NonNullable<GitHubBridgeSnapshot['room']>> = {}) => {
    // Exactly what an unplug leaves in data/github-bridges.json: sessionId '' and autoReply false.
    mocks.state.githubBridge = { ...mocks.state.githubBridge, room: { ...mocks.state.githubBridge.room!, sessionId: '', autoReply: false, maxAutoTurns: 15, ...patch } }
  }
  const composerOf = (dialog: HTMLElement) => ({
    form: dialog.querySelector<HTMLFormElement>('.agent-chat-composer')!,
    textarea: dialog.querySelector<HTMLTextAreaElement>('.agent-chat-composer textarea')!,
    submitButton: dialog.querySelector<HTMLButtonElement>('.agent-chat-composer button[type="submit"]')!,
    tabs: [...dialog.querySelectorAll<HTMLButtonElement>('.agent-chat-mode-bar button')]
  })

  it('root cause: with the router unplugged, typing an instruction and pressing Enter posts nothing to the room', async () => {
    unplugged()
    const dialog = await openAgentChat()
    const c = composerOf(dialog)
    // Before 0.5.145 the tabs were hidden here and the composer silently switched to the room.
    expect(c.tabs).toHaveLength(2)
    expect(c.tabs[0].getAttribute('aria-selected')).toBe('true')
    expect(c.form.dataset.mode).toBe('agent')
    expect(c.submitButton.textContent).toBe('Demander')
    await setField(c.textarea, 'repond lui pour apex')
    await act(async () => { c.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })
    expect(mocks.reply).not.toHaveBeenCalled()
    expect(mocks.askAgent).not.toHaveBeenCalled()
    expect(c.textarea.value).toBe('repond lui pour apex')
    expect(dialog.querySelector('[data-testid="agent-chat-no-agent"]')?.textContent).toContain('rien n’a été envoyé')
  })

  it('offers to plug the router and hands it the kept draft, re-plugging the last router when it still exists', async () => {
    unplugged({ lastRouterSessionId: 'sess-1' })
    const dialog = await openAgentChat()
    const c = composerOf(dialog)
    await setField(c.textarea, 'tell Atlas where Apex is')
    await submit(c.form)
    const plug = dialog.querySelector<HTMLElement>('[data-testid="agent-chat-no-agent"] button.primary')!
    expect(plug.textContent).toBe('Rebrancher Release Sync et demander')
    await click(plug)
    expect(mocks.attachRoom).toHaveBeenCalledWith({ mode: 'select', sessionId: 'sess-1', autoReply: true })
    expect(mocks.askAgent).toHaveBeenCalledWith('tell Atlas where Apex is')
    expect(mocks.reply).not.toHaveBeenCalled()
  })

  it('plugs a new agent when no previous router exists, and keeps the draft when the plug fails', async () => {
    unplugged()
    mocks.attachRoom.mockRejectedValueOnce(new Error('plug refused'))
    const dialog = await openAgentChat()
    const c = composerOf(dialog)
    await setField(c.textarea, 'draft to keep')
    await submit(c.form)
    const plug = dialog.querySelector<HTMLElement>('[data-testid="agent-chat-no-agent"] button.primary')!
    expect(plug.textContent).toBe('Brancher un agent et demander')
    await click(plug)
    expect(mocks.attachRoom).toHaveBeenCalledWith({ mode: 'new', autoReply: true })
    expect(mocks.askAgent).not.toHaveBeenCalled()
    expect(mocks.reply).not.toHaveBeenCalled()
    expect(c.textarea.value).toBe('draft to keep')
    expect(mocks.toast).toHaveBeenCalled()
  })

  it('cold state: the panel opened before the plug state loaded still asks the agent once the room arrives', async () => {
    mocks.state.githubBridge = makeBridgeState({ activeCount: 0 })
    const dialog = await openAgentChat()
    expect(dialog.querySelector('.agent-chat-composer')).toBeNull()
    // The room arrives plugged while the session catalog is still empty.
    mocks.state.githubBridge = makeBridgeState({ room: makeRoom({ sessionId: 'sess-1', autoReply: true }) })
    mocks.state.sessions = []
    await dom.render(<GitHubBridgeButton />)
    const c = composerOf(dialog)
    expect(c.form.dataset.mode).toBe('agent')
    await setField(c.textarea, 'cold start instruction')
    await submit(c.form)
    expect(mocks.askAgent).toHaveBeenCalledWith('cold start instruction')
    expect(mocks.reply).not.toHaveBeenCalled()
  })

  it('restart: a transient unplugged snapshot never switches the composer to the room', async () => {
    plugged()
    const dialog = await openAgentChat()
    unplugged()
    await dom.render(<GitHubBridgeButton />)
    let c = composerOf(dialog)
    expect(c.form.dataset.mode).toBe('agent')
    await setField(c.textarea, 'during the restart')
    await submit(c.form)
    expect(mocks.reply).not.toHaveBeenCalled()
    plugged()
    await dom.render(<GitHubBridgeButton />)
    c = composerOf(dialog)
    expect(dialog.querySelector('[data-testid="agent-chat-no-agent"]')).toBeNull()
    await submit(c.form)
    expect(mocks.askAgent).toHaveBeenCalledWith('during the restart')
    expect(mocks.reply).not.toHaveBeenCalled()
  })

  it('Room (direct) is visibly different and holds for one message only, also across a close and reopen', async () => {
    plugged()
    const dialog = await openAgentChat()
    let c = composerOf(dialog)
    await click(c.tabs[1])
    expect(c.form.classList.contains('room-direct')).toBe(true)
    expect(c.submitButton.textContent).toBe('Publier tel quel')
    expect(c.textarea.placeholder).toContain('tel quel')
    await setField(c.textarea, 'raw once')
    await submit(c.form)
    expect(mocks.reply).toHaveBeenCalledWith('room-1', 'raw once')
    expect(c.form.dataset.mode).toBe('agent')
    expect(c.submitButton.textContent).toBe('Demander')
    await setField(c.textarea, 'back to my agent')
    await submit(c.form)
    expect(mocks.askAgent).toHaveBeenCalledWith('back to my agent')
    expect(mocks.reply).toHaveBeenCalledTimes(1)

    // Picked but not sent, then the panel is closed: it reopens on My agent.
    await click(c.tabs[1])
    expect(c.form.dataset.mode).toBe('room')
    await click(dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!)
    await click(dom.host.querySelector<HTMLButtonElement>('.gh-bridge-toggle')!)
    c = composerOf(document.querySelector<HTMLDivElement>('#github-bridge-popover')!)
    expect(c.form.dataset.mode).toBe('agent')
  })

  it('the settings select cannot unplug in one action while an agent is plugged', async () => {
    plugged()
    const dialog = await openAgentChat()
    await click(dialog.querySelector<HTMLButtonElement>('button[aria-label="Réglages Agent Chat"]')!)
    const select = dialog.querySelector<HTMLSelectElement>('.gh-bridge-config select')!
    expect(select.querySelector<HTMLOptionElement>('option[value=""]')!.disabled).toBe(true)
    await act(async () => {
      select.value = ''
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(mocks.attachRoom).not.toHaveBeenCalled()
  })

  it('freezes the composer while the router is being plugged and asks it exactly once', async () => {
    unplugged()
    let finishPlug!: () => void
    mocks.attachRoom.mockImplementationOnce(() => new Promise(resolve => { finishPlug = () => resolve(mocks.state.githubBridge) }))
    const dialog = await openAgentChat()
    const c = composerOf(dialog)
    await setField(c.textarea, 'ask once')
    await submit(c.form)
    const plug = dialog.querySelector<HTMLButtonElement>('[data-testid="agent-chat-no-agent"] button.primary')!
    await act(async () => { plug.click() })
    expect(c.textarea.disabled).toBe(true)
    expect(c.submitButton.disabled).toBe(true)
    // The plugged snapshot can arrive before the plug call returns: a submit in that gap still sends nothing.
    plugged()
    await dom.render(<GitHubBridgeButton />)
    await submit(c.form)
    expect(mocks.askAgent).not.toHaveBeenCalled()
    await act(async () => { finishPlug() })
    await vi.waitFor(() => expect(mocks.askAgent).toHaveBeenCalledTimes(1))
    expect(mocks.askAgent).toHaveBeenCalledWith('ask once')
    expect(mocks.reply).not.toHaveBeenCalled()
  })

  it('unplugging the agent takes two clicks', async () => {
    plugged()
    const dialog = await openAgentChat()
    await click(dialog.querySelector<HTMLButtonElement>('.agent-chat-detach-btn')!)
    expect(mocks.attachRoom).not.toHaveBeenCalled()
    await click(dialog.querySelector<HTMLButtonElement>('.agent-chat-detach-confirm')!)
    expect(mocks.attachRoom).toHaveBeenCalledWith({ mode: 'detach' })
  })
})

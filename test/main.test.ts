import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildArgs, cliPermissionFlag } from '../src/main/claudeProcess'
import { completeLines, indexTranscript, readConversation, transcriptTitle } from '../src/main/transcripts'
import { isTempCwd } from '../src/main/catalog'

describe('buildArgs', () => {
  const base = { bin: 'claude', cwd: '/x', env: {}, sessionId: 'S', mode: 'default' as const }

  it('starts a new conversation with its own id and asks permissions over stdio', () => {
    const a = buildArgs({ ...base, resume: false, model: 'sonnet', effort: 'high' })
    expect(a).toContain('--session-id')
    expect(a[a.indexOf('--session-id') + 1]).toBe('S')
    expect(a).not.toContain('--resume')
    expect(a.slice(a.indexOf('--permission-prompt-tool'), a.indexOf('--permission-prompt-tool') + 2)).toEqual(['--permission-prompt-tool', 'stdio'])
    expect(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'manual'])
    expect(a.slice(a.indexOf('--model'), a.indexOf('--model') + 2)).toEqual(['--model', 'sonnet'])
    expect(a.slice(a.indexOf('--effort'), a.indexOf('--effort') + 2)).toEqual(['--effort', 'high'])
  })

  it('resumes an existing conversation and leaves the model to the CLI when it is "default"', () => {
    const a = buildArgs({ ...base, resume: true, model: 'default' })
    expect(a.slice(a.indexOf('--resume'), a.indexOf('--resume') + 2)).toEqual(['--resume', 'S'])
    expect(a).not.toContain('--model')
    expect(a).not.toContain('--session-id')
  })

  it('forks into a chosen id', () => {
    const a = buildArgs({ ...base, resume: false, forkFrom: 'OLD' })
    expect(a.join(' ')).toContain('--resume OLD --fork-session --session-id S')
  })

  it('adds per-process settings as one JSON flag', () => {
    const a = buildArgs({ ...base, resume: false, settings: { permissions: { ask: ['mcp__claude_ai_Gmail__send_message'] } } })
    expect(JSON.parse(a[a.indexOf('--settings') + 1])).toEqual({ permissions: { ask: ['mcp__claude_ai_Gmail__send_message'] } })
    expect(buildArgs({ ...base, resume: false, settings: {} })).not.toContain('--settings')
  })

  it('guards selected external writes, exempts requested Slack messages, and never guards reads', async () => {
    const { GUARDED_RULES, isGuardedTool } = await import('../src/shared/guard')
    expect(isGuardedTool('mcp__claude_ai_Gmail__send_message')).toBe(true)
    expect(isGuardedTool('mcp__claude_ai_Slack__slack_send_message')).toBe(false)
    expect(isGuardedTool('mcp__claude_ai_Slack__slack_schedule_message')).toBe(false)
    expect(isGuardedTool('mcp__claude_ai_Slack__slack_create_conversation')).toBe(true)
    expect(isGuardedTool('mcp__claude_ai_Gmail__search_threads')).toBe(false)
    expect(isGuardedTool('mcp__claude_ai_Notion__notion-create-pages')).toBe(false)
    // Paydesk follows the conversation mode like any tool (2026-12-06), whatever the engine's tool naming.
    for(const tool of ['mcp__claude_ai_Paydesk__request_attachment_upload','mcp__claude_ai_Paydesk__send_client_invoice','mcp_paydesk_upload_attachment','upload_attachment','create_card'])expect(isGuardedTool(tool)).toBe(false)
    expect(GUARDED_RULES.some((r) => r.includes('Paydesk'))).toBe(false)
    expect(GUARDED_RULES.some((r) => /__(get|list|search|read)/.test(r))).toBe(false)
    // Any server name, flattened names, letter case and hyphenated Notion tools stay guarded.
    for(const tool of ['mcp__gmail__send_message','MCP__Custom_Mail__Send_Message','mcp_gmail_send_message','mcp_claude_ai_gmail_reply','mcp_google_drive_share_file','mcp__drive__trash_file','mcp__claude_ai_Google_Calendar__delete_event','mcp_calendar_delete_event','mcp__notion__notion-delete-pages','mcp_notion_notion-delete-databases','mcp_claude_ai_Notion_notion_delete_comment','mcp_slack_slack_create_canvas','notion-delete-pages'])expect(isGuardedTool(tool),tool).toBe(true)
    for(const tool of ['mcp_slack_slack_send_message','mcp_claude_ai_slack_slack_schedule_message','mcp__notion__notion-create-pages','mcp_gmail_search_threads','mcp_drive_list_files','',])expect(isGuardedTool(tool),tool).toBe(false)
  })

  it('maps permission modes to the CLI flag', () => {
    expect(cliPermissionFlag('default')).toBe('manual')
    expect(cliPermissionFlag('bypassPermissions')).toBe('bypassPermissions')
  })
})

describe('transcripts', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'relais-test-'))
  })
  afterAll(() => {
    /* tmp is cleaned by the OS */
  })

  it('keeps only complete lines of a chunk', () => {
    expect(completeLines('cut"}\n{"a":1}\n{"b":2}\n{"c"', false, false)).toEqual(['{"a":1}', '{"b":2}'])
    expect(completeLines('{"a":1}\n{"b":2}', true, true)).toEqual(['{"a":1}', '{"b":2}'])
  })

  it('indexes folder, first prompt and the latest custom title, even far in a big file', async () => {
    const lines = [
      { type: 'queue-operation' },
      { type: 'user', cwd: '/Users/alex/Claude', timestamp: '2026-10-15T10:00:00Z', message: { content: '<command-name>/clear</command-name>' } },
      { type: 'user', cwd: '/Users/alex/Claude', message: { content: 'Fais l’état des lieux de l’app' } },
      ...Array.from({ length: 3000 }, (_, i) => ({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(100) + i }] } })),
      { type: 'ai-title', aiTitle: 'État des lieux app Mac' },
      { type: 'custom-title', customTitle: 'Relais' }
    ]
    const p = join(dir, 'a.jsonl')
    writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n')
    const info = await indexTranscript(p, 'a')
    expect(info.cwd).toBe('/Users/alex/Claude')
    expect(info.firstPrompt).toBe('Fais l’état des lieux de l’app')
    expect(info.customTitle).toBe('Relais')
    expect(transcriptTitle(info)).toBe('Relais')
    expect(info.createdAt).toBe(Date.parse('2026-10-15T10:00:00Z'))
  })

  it('reads a conversation into items', async () => {
    const p = join(dir, 'b.jsonl')
    writeFileSync(
      p,
      [
        { type: 'user', uuid: 'u', message: { content: 'Bonjour' } },
        'not json',
        { type: 'assistant', uuid: 'a', message: { content: [{ type: 'text', text: 'Salut' }] } }
      ]
        .map((l) => (typeof l === 'string' ? l : JSON.stringify(l)))
        .join('\n')
    )
    const r = await readConversation(p)
    expect(r.items.map((i) => i.kind)).toEqual(['user', 'text'])
    expect(r.hiddenBefore).toBe(0)
  })
  it('indexes evolved visible work for discovery without caching tool payloads, thinking or future entries',async()=>{
    const path=join(dir,'evolved-discovery.jsonl')
    const first=[{type:'user',timestamp:'2026-10-18T13:00:00Z',message:{content:'Why is the export button missing?'}},{type:'assistant',timestamp:'2026-10-18T14:00:00Z',message:{content:[{type:'text',text:'Now preparing auto-listing of new recipe cards.'},{type:'thinking',thinking:'PRIVATE_THOUGHT'},{type:'tool_use',name:'Bash',input:{command:'PRIVATE_COMMAND'}}]}},{type:'user',timestamp:'2026-10-18T14:01:00Z',message:{content:[{type:'tool_result',tool_use_id:'secret',content:'PRIVATE_OUTPUT'}]}}].map(entry=>JSON.stringify(entry)).join('\n')+'\n'
    const future=JSON.stringify({type:'assistant',timestamp:'2026-10-18T17:00:00Z',message:{content:[{type:'text',text:'FUTURE_PR_EXISTS'}]}})+'\n'
    writeFileSync(path,first+future)
    const frozen=await indexTranscript(path,'evolved',Buffer.byteLength(first))
    expect(frozen.firstPrompt).toBe('Why is the export button missing?')
    expect(frozen.searchText).toContain('auto-listing')
    expect(frozen.searchText).not.toContain('PRIVATE_');expect(frozen.searchText).not.toContain('FUTURE_PR_EXISTS')
    expect((await indexTranscript(path,'evolved')).searchText).toContain('FUTURE_PR_EXISTS')
  })
  it('retains committed user identities even when older items are outside the visible 600-item page',async()=>{
    const path=join(dir,'long-visible-history.jsonl')
    writeFileSync(path,[{type:'user',uuid:'already-accepted',message:{content:'Photo was accepted'}},...Array.from({length:650},(_,i)=>({type:'assistant',uuid:`reply-${i}`,message:{content:[{type:'text',text:'Progress'}]}}))].map(entry=>JSON.stringify(entry)).join('\n')+'\n')
    const result=await readConversation(path)
    expect(result.items).toHaveLength(600)
    expect(result.items.some(item=>item.id==='already-accepted')).toBe(false)
    expect(result.userIds).toContain('already-accepted')
    const earlier=await readConversation(path,undefined,1200)
    expect(earlier.items).toHaveLength(651);expect(earlier.items[0].id).toBe('already-accepted');expect(earlier.hiddenBefore).toBe(0)
  })
  it('allows other main-process work while reading a buffered long conversation',async()=>{
    const path=join(dir,'responsive-history.jsonl')
    writeFileSync(path,Array.from({length:300},(_,i)=>JSON.stringify({type:'user',uuid:`message-${i}`,message:{content:'hello'}})).join('\n')+'\n')
    let patches=0,immediateRan=false,responsive=false
    const images={enrich:(items:any[])=>{if(++patches===1)setImmediate(()=>{immediateRan=true});if(patches===300)responsive=immediateRan;return items}} as any
    const result=await readConversation(path,images)
    expect(result.items).toHaveLength(300);expect(responsive).toBe(true)
  })
  it('excludes SDK skill instructions from human prompts and preserves native answer grouping',async()=>{
    const path=join(dir,'skill-history.jsonl')
    writeFileSync(path,[
      {type:'user',uuid:'skill',message:{content:'Base directory for this skill: /private/skill\nInternal instructions'}},
      {type:'user',uuid:'human',message:{content:'Review this project'}},
      {type:'assistant',uuid:'answer',message:{id:'native-message',stop_reason:'end_turn',content:[{type:'text',text:'Part one'},{type:'text',text:'Part two'}]}}
    ].map(entry=>JSON.stringify(entry)).join('\n')+'\n')
    expect((await indexTranscript(path,'skill')).firstPrompt).toBe('Review this project')
    const read=await readConversation(path)
    expect(read.items[0]).toMatchObject({kind:'notice',tone:'info'})
    expect(read.userIds).toEqual(['human'])
    expect(read.items.filter(item=>item.kind==='text')).toMatchObject([{messageId:'native-message',phase:'final'},{messageId:'native-message',phase:'final'}])
  })
})

describe('state and usage', () => {
  it('moves old defaults to Opus, very high effort, no permission prompts, and keeps the rest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({ version: 1, accounts: [{ id: 'cli' }], sessions: { s: { pinned: true } }, prefs: { defaultModel: 'haiku', defaultEffort: 'low', defaultMode: 'default', autoSwitch: true, recentCwds: [] } })
    )
    const { Store } = await import('../src/main/store')
    const s = new Store(dir)
    expect(s.state.prefs).toMatchObject({ defaultModel: 'opus', defaultEffort: 'xhigh', defaultMode: 'bypassPermissions', autoSwitch: true })
    expect(s.state.sessions.s.pinned).toBe(true)
    expect(s.state.accounts).toHaveLength(1)
  })

  it('keeps an unreadable state file aside instead of overwriting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    writeFileSync(join(dir, 'state.json'), '{ cassé')
    const { Store } = await import('../src/main/store')
    const s = new Store(dir)
    expect(s.state.accounts).toEqual([])
    expect(readdirSync(dir).some((n) => n.startsWith('state.json.illisible-'))).toBe(true)
  })

  it('writes the state as compact JSON, reads an indented file from earlier versions, and debounces ordinary changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, accounts: [{ id: 'cli' }], sessions: { s: { pinned: true, title: 'Kept' } }, prefs: {} }, null, 2))
    const { Store } = await import('../src/main/store')
    const s = new Store(dir)
    expect(s.session('s')).toMatchObject({ pinned: true, title: 'Kept' })
    s.patchSession('s', { archived: true })
    // Navigation metadata waits for the 300 ms debounce; a crash-safe receipt is written before returning.
    expect(new Store(dir).session('s').archived).toBeUndefined()
    s.patchSession('s', { createdInRelais: true })
    s.stageOutgoingMessage('s', { id: 'out-1', kind: 'user', text: 'Hello', timestamp: 1 })
    const text = readFileSync(join(dir, 'state.json'), 'utf8')
    expect(text).not.toContain('\n')
    expect(JSON.parse(text).sessions.s).toMatchObject({ archived: true, outgoingMessages: [{ id: 'out-1' }] })
    expect(readdirSync(dir).filter((name) => name.startsWith('state.json'))).toEqual(['state.json'])
    s.patchSession('s', { title: 'Debounced' })
    const { SAVE_DELAY_MS } = await import('../src/main/store')
    await new Promise((resolve) => setTimeout(resolve, SAVE_DELAY_MS + 100))
    expect(new Store(dir).session('s').title).toBe('Debounced')
  })

  it('writes a fresh state whole once, then journals only what changed; a repeated poll writes nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    const { Store, STATE_JOURNAL_FILE } = await import('../src/main/store')
    const journal = join(dir, STATE_JOURNAL_FILE)
    // Cold: no state ever saved. The first write is a complete snapshot, never a journal line.
    const s = new Store(dir)
    expect(s.state.sessions).toEqual({})
    s.patchSession('a', { createdInRelais: true, title: 'A', lastActivityAt: 1, handoffContext: 'x'.repeat(50_000) })
    s.flush()
    const snapshot = readFileSync(join(dir, 'state.json'), 'utf8'), inode = lstatSync(join(dir, 'state.json')).ino
    expect(JSON.parse(snapshot)).toMatchObject({ walGeneration: 1, sessions: { a: { title: 'A' } } })
    expect(existsSync(journal)).toBe(false)
    // A poll re-sending identical values: no timer, no write, same record.
    const record = s.session('a')
    for (let i = 0; i < 5; i++) expect(s.patchSession('a', { lastActivityAt: 1, googleTurnInterrupted: undefined })).toBe(record)
    s.flush()
    expect(existsSync(journal)).toBe(false)
    // An activity bump appends one short line; the large snapshot is left untouched.
    s.patchSession('a', { lastActivityAt: 2 })
    s.flush()
    expect(readFileSync(join(dir, 'state.json'), 'utf8')).toBe(snapshot)
    expect(lstatSync(join(dir, 'state.json')).ino).toBe(inode)
    expect(readFileSync(journal, 'utf8').length).toBeLessThan(100)
    expect(new Store(dir).session('a')).toMatchObject({ lastActivityAt: 2, title: 'A' })
  })

  it('replays every kind of change, compacts on size and on quit, and never replays a journal onto an older snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, accounts: [{ id: 'acc', label: 'Old' }], sessions: { keep: { title: 'Keep', handoffContext: 'h' }, gone: { title: 'Gone' } }, prefs: {} }))
    const { Store, STATE_JOURNAL_FILE } = await import('../src/main/store')
    const journal = join(dir, STATE_JOURNAL_FILE)
    // A journal beside a snapshot from an earlier version predates it: kept aside, never applied.
    writeFileSync(journal, JSON.stringify({ g: 1, s: { keep: { p: { title: 'Stale' } } } }) + '\n')
    const s = new Store(dir)
    expect(s.session('keep').title).toBe('Keep')
    expect(existsSync(journal)).toBe(false)
    expect(readdirSync(dir).some((name) => name.startsWith(`${STATE_JOURNAL_FILE}.ancien-`))).toBe(true)
    s.flush()
    s.patchSession('keep', { title: 'Renamed', handoffContext: undefined })
    s.patchSession('new', { createdInRelais: true, firstPrompt: 'Hi' })
    delete s.state.sessions.gone
    s.patchAccount('acc', { label: 'New' } as never)
    s.patchPrefs({ sidebarWidth: 280 })
    s.flush()
    // A crash mid-write leaves a torn last line: skipped, and the next line still starts cleanly.
    appendFileSync(journal, '{"g":1,"s":{"keep":{"p":{"tit')
    const reopened = new Store(dir)
    expect(JSON.stringify(reopened.state)).toBe(JSON.stringify(s.state))
    reopened.patchSession('keep', { pinned: true })
    reopened.flush()
    expect(new Store(dir).session('keep')).toMatchObject({ title: 'Renamed', pinned: true })
    expect(new Store(dir).session('keep').handoffContext).toBeUndefined()
    // Quit: one complete snapshot of the next generation, journal removed.
    reopened.close()
    expect(existsSync(journal)).toBe(false)
    const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
    expect(saved.walGeneration).toBe(2)
    expect(saved.sessions.keep).toMatchObject({ title: 'Renamed', pinned: true })
    expect(saved.sessions.gone).toBeUndefined()
    // A small size limit compacts as soon as the journal reaches it.
    const small = new Store(dir, { compactBytes: 1 })
    small.patchSession('new', { title: 'Compacted' })
    small.flush()
    expect(existsSync(journal)).toBe(false)
    expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))).toMatchObject({ walGeneration: 3, sessions: { new: { title: 'Compacted' } } })
  })

  it('journals only the changed fields of one account, and the whole list when accounts are added or reordered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-'))
    const { Store, STATE_JOURNAL_FILE } = await import('../src/main/store')
    const journal = join(dir, STATE_JOURNAL_FILE)
    // Cold: a fresh state with no account yet is written whole once.
    const s = new Store(dir)
    s.flush()
    expect(existsSync(journal)).toBe(false)
    const models = Array.from({ length: 40 }, (_, n) => ({ value: `model-${n}`, label: `Model ${n}`, efforts: ['high'] }))
    s.state.accounts = [{ id: 'one', label: 'One', models }, { id: 'two', label: 'Two', models }] as never
    s.flush()
    const whole = readFileSync(journal, 'utf8')
    expect(JSON.parse(whole.trim()).c.accounts).toHaveLength(2)
    // A usage poll on one account: a few bytes for that account, not every account's models.
    s.patchAccount('two', { usage: { status: 'allowed', updatedAt: 5 } } as never)
    s.flush()
    const poll = readFileSync(journal, 'utf8').slice(whole.length)
    expect(JSON.parse(poll)).toEqual({ g: 1, a: { two: { p: { usage: { status: 'allowed', updatedAt: 5 } } } } })
    expect(poll.length).toBeLessThan(120)
    // A removed field is journaled as removed.
    s.patchAccount('one', { label: undefined } as never)
    s.flush()
    const reopened = new Store(dir)
    // Loading adds its usual defaults (loginPending); every journaled field matches.
    expect(JSON.stringify(reopened.state.accounts.map(({ loginPending: _, ...account }) => account))).toBe(JSON.stringify(s.state.accounts))
    expect(reopened.account('one')).not.toHaveProperty('label')
    // Reordered accounts: the whole list, which a field patch could not express.
    reopened.moveAccount('two', 'one', 'before')
    reopened.flush()
    expect(Object.keys(JSON.parse(readFileSync(journal, 'utf8').trim().split('\n').at(-1)!).c)).toEqual(['accounts'])
    expect(new Store(dir).state.accounts.map((account) => account.id)).toEqual(['two', 'one'])
    // A field patch for an account the snapshot does not have is ignored, never applied to another account.
    appendFileSync(journal, JSON.stringify({ g: 1, a: { ghost: { p: { label: 'Ghost' } }, __proto__: { p: { label: 'x' } } } }) + '\n')
    expect(new Store(dir).state.accounts.map((account) => account.label ?? null)).toEqual(['Two', null])
  })

  it('journals only the changed or deleted entries of session maps without full-map stringify, and compacts after 60 minutes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relais-state-maps-'))
    const { Store, STATE_JOURNAL_FILE, COMPACT_AGE_MS, COMPACT_BYTES } = await import('../src/main/store')
    expect(COMPACT_AGE_MS).toBe(60 * 60_000)
    expect(COMPACT_BYTES).toBe(4 * 1024 * 1024)
    const journal = join(dir, STATE_JOURNAL_FILE)
    const hex = (prefix: string, n: number) => `${prefix}${String(n).padStart(64 - prefix.length, '0')}`
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
    let clock = 1_000_000
    const s = new Store(dir, { now: () => clock })
    const oldUsage = Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`old-p-${i}`, { input: 100 + i, output: 50, cacheRead: 1000, cacheWrite: 0, total: 1150 + i }]))
    const oldPlans = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`plan-${i}`, [{ label: `Step ${i}`, status: 'completed' as const }]]))
    const oldMsgs = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [hex('a', i), { targetId: 't1', payloadHash: hex('b', i), state: 'submitted' as const, createdAt: 1000 + i }]))
    const oldStarts = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [hex('c', i), { childId: uuid(i), payloadHash: hex('d', i), state: 'started' as const, createdAt: 1000 + i }]))
    const oldConfigs = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [hex('e', i), { targetId: 't1', payloadHash: hex('f', i), state: 'applied' as const, createdAt: 1000 + i }]))
    const oldDeletes = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [hex('1', i), { targetId: `c-${i}`, state: 'deleted' as const }]))
    s.patchSession('big', {
      createdInRelais: true,
      title: 'Big',
      tokenUsageByPrompt: oldUsage,
      plansByPrompt: oldPlans,
      conversationMessages: oldMsgs,
      workerStarts: oldStarts,
      conversationConfigs: oldConfigs,
      deleteRequests: oldDeletes
    })
    s.close()
    const live = new Store(dir, { now: () => clock })
    // Updating one entry in tokenUsageByPrompt must not stringify the full 260-entry map.
    const spy = vi.spyOn(JSON, 'stringify')
    live.recordTokenUsage('big', 'prompt-new', { input: 5, output: 6, cacheRead: 7, cacheWrite: 0, total: 18 })
    live.flush()
    const fullMapStringifies = spy.mock.calls.filter(([arg]) => arg === live.session('big').tokenUsageByPrompt || arg === oldUsage)
    spy.mockRestore()
    expect(fullMapStringifies).toHaveLength(0)
    const wal1 = readFileSync(journal, 'utf8')
    expect(wal1.length).toBeLessThan(1024)
    expect(wal1).not.toContain('old-p-0')
    expect(wal1).toContain('prompt-new')

    // One receipt transition in each remaining map writes only that key, omitting unrelated keys.
    const newMsgKey = hex('a', 999), newStartKey = hex('c', 999), newCfgKey = hex('e', 999), newDelKey = hex('1', 999)
    const { 'plan-0': _removedPlan, ...keptPlans } = live.session('big').plansByPrompt!
    live.patchSession('big', {
      plansByPrompt: { ...keptPlans, 'plan-new': [{ label: 'Fresh', status: 'in_progress' }] },
      conversationMessages: { ...live.session('big').conversationMessages, [newMsgKey]: { targetId: 't1', payloadHash: hex('b', 999), state: 'dispatching', createdAt: 9999 } },
      workerStarts: { ...live.session('big').workerStarts, [newStartKey]: { childId: uuid(999), payloadHash: hex('d', 999), state: 'started', createdAt: 9999 } },
      conversationConfigs: { ...live.session('big').conversationConfigs, [newCfgKey]: { targetId: 't1', payloadHash: hex('f', 999), state: 'applied', createdAt: 9999 } },
      deleteRequests: { ...live.session('big').deleteRequests, [newDelKey]: { targetId: 'c-new', state: 'deleted' } }
    })
    live.flush()
    const wal2 = readFileSync(journal, 'utf8').slice(wal1.length)
    expect(wal2.length).toBeLessThan(1500)
    expect(wal2).not.toContain(hex('a', 0))
    expect(wal2).not.toContain(hex('c', 0))
    expect(wal2).not.toContain(hex('e', 0))
    expect(wal2).not.toContain(hex('1', 0))

    // Legacy 0.5.178 line + torn last line still replay cleanly.
    appendFileSync(journal, JSON.stringify({ g: 1, s: { big: { p: { title: 'From-0.5.178' } } } }) + '\n')
    appendFileSync(journal, '{"g":1,"s":{"big":{"m":{"plansByPrompt":{"p":{"broken')
    const reopened = new Store(dir, { now: () => clock })
    expect(reopened.session('big').title).toBe('From-0.5.178')
    expect(reopened.session('big').tokenUsageByPrompt?.['prompt-new']).toMatchObject({ total: 18 })
    expect(reopened.session('big').tokenUsageByPrompt?.['old-p-0']).toMatchObject({ input: 100 })
    expect(reopened.session('big').plansByPrompt?.['plan-0']).toBeUndefined()
    expect(reopened.session('big').plansByPrompt?.['plan-new']).toEqual([{ label: 'Fresh', status: 'in_progress' }])
    expect(reopened.session('big').conversationMessages?.[newMsgKey]?.state).toBe('unconfirmed')
    expect(Object.keys(reopened.session('big').conversationMessages ?? {})).toHaveLength(201)
    expect(reopened.session('big').workerStarts?.[newStartKey]?.childId).toBe(uuid(999))
    expect(reopened.session('big').conversationConfigs?.[newCfgKey]?.state).toBe('applied')
    expect(reopened.session('big').deleteRequests?.[newDelKey]?.state).toBe('deleted')

    // Snapshot age limit is 60 min (no compaction at 59 min, compacts at 60 min).
    clock += 59 * 60_000
    reopened.patchSession('big', { lastActivityAt: 55 })
    reopened.flush()
    expect(existsSync(journal)).toBe(true)
    clock += 60_000
    reopened.patchSession('big', { lastActivityAt: 56 })
    reopened.flush()
    expect(existsSync(journal)).toBe(false)
    // Single state.json retains full history after compaction.
    const afterCompact = new Store(dir)
    expect(afterCompact.session('big').plansByPrompt?.['plan-0']).toBeUndefined()
    expect(afterCompact.session('big').tokenUsageByPrompt?.['prompt-new']).toMatchObject({ total: 18 })
    expect(afterCompact.session('big').lastActivityAt).toBe(56)

    // Key insertion order is preserved on WAL replay both across flushes and when removed+re-added in one flush.
    const orderDir = mkdtempSync(join(tmpdir(), 'relais-state-order-'))
    const ordered = new Store(orderDir)
    ordered.patchSession('ord', {
      createdInRelais: true,
      plansByPrompt: {
        p1: [{ label: 'One', status: 'completed' }],
        p2: [{ label: 'Two', status: 'completed' }],
        p3: [{ label: 'Three', status: 'completed' }]
      }
    })
    ordered.close()
    // Cross-flush: delete p1 -> flush -> re-add p1 -> flush -> p1 must be last.
    const cross = new Store(orderDir)
    const { p1: _d1, ...withoutP1 } = cross.session('ord').plansByPrompt!
    cross.patchSession('ord', { plansByPrompt: withoutP1 })
    cross.flush()
    cross.patchSession('ord', { plansByPrompt: { ...cross.session('ord').plansByPrompt, p1: [{ label: 'One again', status: 'in_progress' }] } })
    cross.flush()
    expect(Object.keys(new Store(orderDir).session('ord').plansByPrompt ?? {})).toEqual(['p2', 'p3', 'p1'])
    // Same-window: delete p2 and re-add p2 before one flush -> p2 must move to the end after replay too.
    const sameWin = new Store(orderDir)
    const { p2: _d2, ...withoutP2 } = sameWin.session('ord').plansByPrompt!
    sameWin.patchSession('ord', { plansByPrompt: { ...withoutP2, p2: [{ label: 'Two latest', status: 'in_progress' }] } })
    sameWin.flush()
    const replayedOrder = new Store(orderDir)
    expect(Object.keys(replayedOrder.session('ord').plansByPrompt ?? {})).toEqual(['p3', 'p1', 'p2'])
    expect(Object.values(replayedOrder.session('ord').plansByPrompt ?? {}).at(-1)).toEqual([{ label: 'Two latest', status: 'in_progress' }])
  })

  it('reads get_usage into gauges', async () => {
    const { usageFromProbe } = await import('../src/main/accounts')
    const u = usageFromProbe({
      rate_limits: {
        five_hour: { utilization: 100, resets_at: '2026-10-15T23:10:00.45+00:00' },
        seven_day: { utilization: 68, resets_at: '2026-10-18T23:00:00+00:00' }
      }
    })!
    expect(u.fiveHour).toEqual({ utilization: 1, resetsAt: Math.round(Date.parse('2026-10-15T23:10:00.45Z') / 1000) })
    expect(u.sevenDay?.utilization).toBeCloseTo(0.68)
    expect(u.status).toBe('rejected')
    expect(u.rateLimitType).toBe('five_hour')
    const { usageLimited, currentUtilization } = await import('../src/shared/types')
    expect(usageLimited(u, Date.parse('2026-10-15T20:00:00Z'))).toBe(true)
    expect(usageLimited(u, Date.parse('2026-10-16T00:00:00Z'))).toBe(false)
    expect(currentUtilization(u.fiveHour, Date.parse('2026-10-16T00:00:00Z'))).toBe(0)
    expect(usageLimited({ ...u, isUsingOverage: true }, Date.parse('2026-10-15T20:00:00Z'))).toBe(false)
  })
})

describe('profiles', () => {
  it('links every shared entry to ~/.claude and repairs a file that replaced a link', async () => {
    const fake = mkdtempSync(join(tmpdir(), 'relais-home-'))
    const claude = join(fake, '.claude')
    mkdirSync(join(claude, 'projects'), { recursive: true })
    writeFileSync(join(claude, 'settings.json'), '{}')
    writeFileSync(join(claude, 'CLAUDE.md'), '# x')
    process.env.HOME = fake
    process.env.RELAIS_DATA_DIR = join(fake, 'data')
    const { Accounts } = await import('../src/main/accounts')
    const env = await import('../src/main/env')
    // env.HOME was read at import time from os.homedir(): point claudeHome at the fake one.
    const accounts = new Accounts({ state: { accounts: [], sessions: {}, prefs: {} } } as any, () => undefined)
    const home = env.claudeHome()
    const profile = join(fake, 'data', 'profiles', 'p1')
    const problems = accounts.ensureProfileLinks(profile)
    expect(problems).toEqual([])
    expect(lstatSync(join(profile, 'projects')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(profile, 'projects'))).toBe(join(home, 'projects'))
    expect(home).toBe(realpathSync(claude))
    // A tool saved settings.json by rename: the link became a file. It is kept aside, the link restored.
    const s = join(profile, 'settings.json')
    unlinkSync(s)
    writeFileSync(s, '{"changed":true}')
    accounts.ensureProfileLinks(profile)
    expect(lstatSync(s).isSymbolicLink()).toBe(true)
    expect(readdirSync(profile).some((n) => n.startsWith('settings.json.relais-ecart-'))).toBe(true)
    expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe('{}')
  })

  it('removing an account deletes its profile but never the shared conversations', async () => {
    const fake = mkdtempSync(join(tmpdir(), 'relais-home-'))
    const claude = join(fake, '.claude')
    mkdirSync(join(claude, 'projects', '-Users-alex'), { recursive: true })
    const transcript = join(claude, 'projects', '-Users-alex', 'keep.jsonl')
    writeFileSync(transcript, '{"type":"user"}\n')
    writeFileSync(join(claude, 'settings.json'), '{}')
    process.env.HOME = fake
    process.env.RELAIS_DATA_DIR = join(fake, 'data')
    const { Accounts } = await import('../src/main/accounts')
    const { Store } = await import('../src/main/store')
    const store = new Store(join(fake, 'data'))
    const accounts = new Accounts(store, () => undefined)
    const a = await accounts.create({ label: 'Acme', letter: 'n', color: '#000' })
    expect(a.letter).toBe('N')
    expect(lstatSync(join(a.configDir!, 'projects')).isSymbolicLink()).toBe(true)
    writeFileSync(join(a.configDir!, '.claude.json'), '{}')
    await accounts.remove(a.id)
    expect(existsSync(a.configDir!)).toBe(false)
    expect(readFileSync(transcript, 'utf8')).toBe('{"type":"user"}\n')
    expect(readFileSync(join(claude, 'settings.json'), 'utf8')).toBe('{}')
    expect(store.state.accounts).toEqual([])
  })

  it('creates missing shared folders and merges a real one without overwriting anything', async () => {
    const fake = mkdtempSync(join(tmpdir(), 'relais-home-'))
    const claude = join(fake, '.claude')
    mkdirSync(join(claude, 'plans'), { recursive: true })
    writeFileSync(join(claude, 'plans', 'shared.md'), 'garde')
    process.env.HOME = fake
    process.env.RELAIS_DATA_DIR = join(fake, 'data')
    const { Accounts } = await import('../src/main/accounts')
    const accounts = new Accounts({ state: { accounts: [], sessions: {}, prefs: {} } } as any, () => undefined)
    const profile = join(fake, 'data', 'profiles', 'p2')
    mkdirSync(join(profile, 'plans'), { recursive: true })
    writeFileSync(join(profile, 'plans', 'mine.md'), 'plan du profil')
    writeFileSync(join(profile, 'plans', 'shared.md'), 'autre version')
    expect(accounts.ensureProfileLinks(profile)).toEqual([])
    expect(lstatSync(join(profile, 'plans')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(claude, 'plans', 'mine.md'), 'utf8')).toBe('plan du profil')
    expect(readFileSync(join(claude, 'plans', 'shared.md'), 'utf8')).toBe('garde')
    const aside = readdirSync(profile).find((n) => n.startsWith('plans.relais-ecart-'))!
    expect(readFileSync(join(profile, aside, 'shared.md'), 'utf8')).toBe('autre version')
    expect(lstatSync(join(claude, 'todos')).isDirectory()).toBe(true)
  })

  it('archives conversations started in temporary folders by default', () => {
    expect(isTempCwd('/private/var/folders/xx/x/T/work')).toBe(true)
    expect(isTempCwd('/private/tmp/acme')).toBe(true)
    expect(isTempCwd('/Users/alex/Claude')).toBe(false)
  })
})

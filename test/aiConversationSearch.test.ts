import { readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { useTempDirs } from './fixtures'
import {
  AiConversationSearch,
  buildAiSearchPayload,
  extractSearchTerms,
  fastestAntigravityModel,
  parseAiSearchMatches,
  selectAiSearchCandidates
} from '../src/main/aiConversationSearch'
import type { Account, SessionSummary } from '../src/shared/types'

const makeTempDir = useTempDirs('apex-ai-search-')

const summary = (id: string, patch: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: id,
  cwd: '/work/project',
  accountId: 'claude-1',
  provider: 'claude',
  pinned: false,
  archived: false,
  lastActivityAt: 1_700_000_000_000,
  source: 'relais',
  hasTranscript: true,
  status: 'idle',
  heldElsewhere: false,
  ...patch
})

const account = (id: string, patch: Partial<Account> = {}): Account => ({
  id,
  kind: 'profile',
  configDir: null,
  label: id,
  letter: 'A',
  color: '#d97757',
  provider: 'claude',
  loggedIn: true,
  ...patch
})

describe('extractSearchTerms', () => {
  it('folds accents, splits apostrophes, and strips conversational stopwords', () => {
    expect(extractSearchTerms("Ouais trouve-moi la conversation avec la map et l'avion")).toEqual(['map', 'avion'])
    expect(extractSearchTerms('Find the video with all my flights from email')).toEqual(['video', 'flights', 'email'])
  })

  it('falls back to non-trivial tokens when all words are stopwords', () => {
    expect(extractSearchTerms('où est la conversation')).toEqual(['ou', 'est', 'la', 'conversation'])
    expect(extractSearchTerms('   ')).toEqual([])
  })
})

describe('buildAiSearchPayload', () => {
  it('promotes multi-term body hits via IDF and still packs zero-overlap titles in the catalog', () => {
    const now = 1_700_100_000_000
    const flightChat = summary('flight-map', {
      title: 'Retrouver la vidéo carte des vols',
      cwd: '/Users/dev/projects/travel-map',
      lastActivityAt: now - 9 * 86_400_000
    })
    const zeroOverlap = summary('conceptual-only', {
      title: 'Carte des vols Europe',
      lastActivityAt: now - 5 * 86_400_000
    })
    const noise = Array.from({ length: 120 }, (_, i) =>
      summary(`noise-${i}`, {
        title: `Heatmap perf check ${i}`,
        lastActivityAt: now - i * 60_000
      })
    )
    const all = [...noise, flightChat, zeroOverlap]
    const texts: Record<string, string> = {
      'flight-map': "On retrouve la vidéo avec tous les vols, tu sais la map, tous mes vols d'avion tirés de mes mails."
    }

    const { payload, indexMap } = buildAiSearchPayload(
      "la conversation avec la map et l'avion",
      all,
      item => ({ searchText: texts[item.id] ?? (item.id.startsWith('noise-') ? 'heatmap cluster map metrics' : '') }),
      { archived: false, language: 'fr' },
      now
    )

    // flight-map matches both "map" and rare "avion", so it must be candidate #1 with its excerpt.
    expect(indexMap.get(1)?.id).toBe('flight-map')
    expect(payload).toContain('1|Retrouver la vidéo carte des vols|')
    expect(payload).toContain("tous mes vols d'avion")

    // conceptual-only has zero literal overlap with "map"/"avion" yet still appears in the catalog.
    const conceptualEntry = [...indexMap.entries()].find(([, item]) => item.id === 'conceptual-only')
    expect(conceptualEntry).toBeDefined()
    expect(payload).toContain(`${conceptualEntry![0]}|Carte des vols Europe`)
  })

  it('respects archived scope and byte budget', () => {
    const active = summary('a', { title: 'Active chat', archived: false })
    const archived = summary('b', { title: 'Archived flights', archived: true })

    const archivedOnly = buildAiSearchPayload('flights', [active, archived], () => ({}), { archived: true })
    expect([...archivedOnly.indexMap.values()].map(s => s.id)).toEqual(['b'])

    const bounded = buildAiSearchPayload(
      'chat',
      Array.from({ length: 100 }, (_, i) => summary(`c-${i}`, { title: `Very long conversation title number ${i}` })),
      () => ({ searchText: 'x'.repeat(500) }),
      {},
      Date.now(),
      900
    )
    expect(bounded.payload.length).toBeLessThanOrEqual(900)
  })
})

describe('parseAiSearchMatches', () => {
  it('validates candidate indices, strips em dashes, deduplicates, and caps results', () => {
    const map = new Map<number, SessionSummary>([
      [1, summary('s1')],
      [2, summary('s2', { archived: true })],
      [3, summary('s3')]
    ])
    const fenced = [
      'Here are the results:',
      '```json',
      JSON.stringify({
        matches: [
          { i: 2, reason: 'Carte des vols \u2014 151 trajets en avion' },
          { i: 999, reason: 'Hallucinated id' },
          { i: 2, reason: 'Duplicate id' },
          { i: 1, reason: 'Autre discussion\navec retour ligne' }
        ]
      }),
      '```'
    ].join('\n')

    expect(parseAiSearchMatches(fenced, map)).toEqual([
      { sessionId: 's2', reason: 'Carte des vols - 151 trajets en avion', archived: true },
      { sessionId: 's1', reason: 'Autre discussion avec retour ligne' }
    ])
    expect(parseAiSearchMatches('not json at all', map)).toBeNull()
    expect(parseAiSearchMatches('{"matches":[]}', map)).toEqual([])
  })
})

describe('selectAiSearchCandidates', () => {
  it('prioritizes subscription Claude -> Antigravity -> Codex and never selects API accounts', () => {
    const now = 1_700_000_000_000
    const apiOnly = [
      account('api-1', { provider: 'experiential', loggedIn: true }),
      account('api-2', { provider: 'abliteration', loggedIn: true })
    ]
    expect(selectAiSearchCandidates(apiOnly, now)).toEqual([])

    const blockedClaude = account('c-blocked', {
      provider: 'claude',
      usage: { status: 'rejected', resetsAt: (now + 3600_000) / 1000, updatedAt: now }
    })
    const google = account('g-1', {
      provider: 'antigravity',
      models: [
        { value: 'gemini-4-neon', label: 'Neon' },
        { value: 'gemini-4-hydrogen', label: 'Hydrogen' }
      ]
    })
    const googleBlockedFirst = account('g-blocked', {
      provider: 'antigravity',
      models: [{ value: 'gemini-4-neon', label: 'Neon' }],
      usage: { status: 'rejected', resetsAt: (now + 3600_000) / 1000, updatedAt: now }
    })
    const codex = account('x-1', { provider: 'codex', defaultModel: 'gpt-6.2-astra' })
    const picks = selectAiSearchCandidates([blockedClaude, googleBlockedFirst, google, codex, ...apiOnly], now)
    expect(picks.map(p => [p.provider, p.account.id, p.model])).toEqual([
      ['antigravity', 'g-1', 'gemini-4-hydrogen'],
      ['codex', 'x-1', 'gpt-6.2-astra']
    ])
    expect(fastestAntigravityModel(google)).toBe('gemini-4-hydrogen')
    expect(fastestAntigravityModel({
      ...google,
      models: [...google.models!, { value: 'gemini-helium', label: 'Gemini Helium' }]
    })).toBe('gemini-helium')
  })
})

describe('AiConversationSearch', () => {
  it('falls back to the next provider on failure/invalid JSON and enriches from safe journal files only', async () => {
    const dir = makeTempDir()
    const journalPath = join(dir, 'chat.jsonl')
    writeFileSync(
      journalPath,
      [
        JSON.stringify([{ id: 'u1', kind: 'user', text: 'Montre la map avec mes avions' }]),
        JSON.stringify([{ id: 't1', kind: 'thinking', text: 'secret-thinking-never-indexed' }]),
        JSON.stringify([{ id: 'tool1', kind: 'tool', name: 'Bash', input: { command: 'secret-tool' } }])
      ].join('\n') + '\n'
    )
    const linkPath = join(dir, 'symlink.jsonl')
    symlinkSync(journalPath, linkPath)

    const seenPayloads: string[] = []
    const runModel = vi.fn(async request => {
      seenPayloads.push(request.payload)
      if (request.provider === 'claude') return 'invalid output'
      return JSON.stringify({ matches: [{ i: 1, reason: 'Contient la map avec tes avions' }] })
    })

    const search = new AiConversationSearch({
      summaries: () => [
        summary('g-chat', { title: 'Projet Travel', provider: 'antigravity' }),
        summary('sym-chat', { title: 'Symlink chat', provider: 'antigravity' })
      ],
      accounts: () => [
        account('c1', { provider: 'claude' }),
        account('g1', { provider: 'antigravity', models: [{ value: 'gemini-4-hydrogen', label: 'Hydrogen' }] })
      ],
      meta: item => ({
        journalPath: item.id === 'g-chat' ? journalPath : linkPath
      }),
      claudeBin: async () => '/bin/claude',
      codexBin: async () => null,
      antigravityBin: () => '/bin/antigravity',
      antigravityProfile: () => ({ profileDir: dir, saved: true }),
      runModel
    })

    const result = await search.search("la map et l'avion", { language: 'fr' })
    expect(runModel).toHaveBeenCalledTimes(2)
    expect(result).toEqual({
      query: "la map et l'avion",
      provider: 'antigravity',
      model: 'gemini-4-hydrogen',
      hits: [{ sessionId: 'g-chat', reason: 'Contient la map avec tes avions' }]
    })
    // Visible user text from real journal file is included; thinking, tools, and symlinked journals are excluded.
    expect(seenPayloads[0]).toContain('Montre la map avec mes avions')
    expect(seenPayloads[0]).not.toContain('secret-thinking-never-indexed')
    expect(seenPayloads[0]).not.toContain('secret-tool')
  })

  it('starts the Google fallback with every kind of tool denied: it reads untrusted excerpts', async () => {
    const dir = makeTempDir(), seen = join(dir, 'args'), bin = join(dir, 'google')
    writeFileSync(bin, `#!/bin/sh
for arg; do printf '%s\\0' "$arg" >> '${seen}'; done
printf '{"status":"SUCCESS","response":"{\\\\"matches\\\\":[{\\\\"i\\\\":1,\\\\"reason\\\\":\\\\"ok\\\\"}]}"}'
`, { mode: 0o755 })
    const search = new AiConversationSearch({
      summaries: () => [summary('one', { title: 'Flights' })],
      accounts: () => [account('g1', { provider: 'antigravity', models: [{ value: 'gemini-4-hydrogen', label: 'Hydrogen' }] })],
      meta: () => ({}),
      claudeBin: async () => null,
      codexBin: async () => null,
      antigravityBin: () => bin,
      antigravityProfile: () => ({ profileDir: dir, saved: true })
    })
    expect(await search.search('flights', { language: 'en' })).toMatchObject({ provider: 'antigravity', hits: [{ sessionId: 'one' }] })
    const args = readFileSync(seen, 'utf8').split('\0'), settings = JSON.parse(args[args.indexOf('--settings') + 1])
    expect(settings.permissions).toEqual({ allow: [], ask: [], deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)'] })
    expect(args).not.toContain('--dangerously-skip-permissions')
  })

  it('rejects when no subscription account is available and aborts cleanly via AbortSignal', async () => {
    const search = new AiConversationSearch({
      summaries: () => [summary('one', { title: 'Flights' })],
      accounts: () => [account('api', { provider: 'experiential' })],
      meta: () => ({}),
      claudeBin: async () => null,
      codexBin: async () => null,
      antigravityBin: () => undefined,
      antigravityProfile: () => ({ profileDir: '/tmp', saved: false })
    })

    await expect(search.search('flights', { language: 'en' })).rejects.toThrow('Claude, Google, or ChatGPT')
    expect(await search.search('   ')).toEqual({ query: '', hits: [] })
    await expect(search.search('x'.repeat(301))).rejects.toThrow('invalide')

    const controller = new AbortController()
    controller.abort()
    await expect(search.search('flights', {}, controller.signal)).rejects.toThrow('annulée')
  })
})

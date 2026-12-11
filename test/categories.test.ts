import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { automaticCategory, CATEGORY_LABELS, categoryExpanded, categoryGroups, categoryPatch, conversationCategory, conversationFolder, newConversationCategory, sanitizeCollapsedCategories } from '../src/shared/categories'
import { Store } from '../src/main/store'

describe('conservative conversation categories', () => {
  it('inherits an explicit active folder for New without freezing a computed automatic category', () => {
    const active = { cwd: '/work/code/web-app', title: 'Current task' }
    expect(newConversationCategory(undefined, active)).toBeUndefined()
    expect(newConversationCategory(undefined, { ...active, categoryOverride: 'operation' })).toBe('operation')
    expect(newConversationCategory('productivite', active)).toBe('productivite')
    expect(newConversationCategory(undefined, undefined)).toBeUndefined()
  })

  it('reclassifies a new code task instead of pinning the previous unrelated task’s automatic folder', () => {
    const previous = { cwd: '/work/personal', title: 'Plan vacances' }
    expect(automaticCategory(previous)).toBe('autre')
    const next = { cwd: '/work/code/web-app', title: 'Update API pagination', categoryOverride: newConversationCategory(undefined, previous) }
    expect(conversationFolder(next)).toBe('dev')
    expect(conversationFolder({ ...next, categoryOverride: 'autre' })).toBe('autre')
  })

  it.each([
    ['/work/code/web-app/src', 'Facture du mois', 'dev'],
    ['/work/repos/api-service', 'Review', 'dev'],
    ['/work/projects/mobile-app', 'Update', 'dev'],
    ['/work/backend/workers', 'Queue', 'dev'],
    ['/work/frontend/ui', 'Layout', 'dev'],
    ['/work/code/web-app/.worktrees/branch', 'Email', 'dev'],
    ['/tmp/feature', 'Fix API tests', 'dev'],
    ['/tmp/feature', 'Développement frontend', 'dev'],
    ['/tmp/feature', 'Refactor TypeScript types', 'dev'],
    ['/work', 'Triage Slack', 'operation'],
    ['/work', 'Synchronisation Notion et Sentry', 'operation'],
    ['/work', 'Lire mes messages Gmail', 'operation'],
    ['/work', 'Rédiger un courriel', 'operation'],
    ['/work', 'Factures et comptabilité', 'operation'],
    ['/work', 'Préparer la réunion', 'operation'],
    ['/work', 'Communication de lancement', 'operation'],
    ['/work', 'Investor follow-up', 'operation'],
    ['/work', 'Créer une app de suivi personnel', 'productivite'],
    ['/work', 'Fais un site pour mon restaurant', 'productivite'],
    ['/work', 'Application mobile pour les voyages', 'productivite'],
    ['/work', 'Build a Mac app', 'productivite'],
    ['/work', 'Refactor the SwiftUI application', 'productivite'],
    ['/work', 'Créer un outil de facturation', 'productivite'],
    ['/work', 'Comparer les modèles iPhone et iOS', 'autre'],
    ['/work/personal', 'Plan vacances', 'autre'],
    ['/work/personal', 'Optimiser mon portefeuille', 'autre'],
    ['/work/code/web-app', 'Flyers carrés pour X', 'marketing'],
    ['/work/personal', 'Bannière proposition : New Launch', 'marketing'],
    ['/work/personal', 'Vidéos d’update hebdo', 'marketing'],
    ['/work/code/web-app', 'Review de mes tweets de lancement', 'marketing'],
    ['/work/code/web-app', 'Quote tweet et algorithme X', 'marketing'],
    ['/work/marketing/banners', 'Nouvelle passe', 'marketing'],
    ['/work/brand-kit', 'Palette', 'marketing'],
    ['/work/code/web-app', 'Fix bug bannière de trading', 'dev'],
    ['/work/code/web-app', 'Funnel, rétention et analytics PR', 'dev']
  ])('%s / %s -> %s', (cwd, title, expected) => {
    expect(automaticCategory({ cwd, title })).toBe(expected)
  })

  it('uses only cwd and title, with stable French labels', () => {
    const session = { cwd: '/work/personal', title: 'Local work', get messages(): never { throw new Error('must not read bodies') } }
    expect(conversationCategory(session)).toBe('autre')
    expect(Object.values(CATEGORY_LABELS)).toEqual(['Dev', 'Marketing', 'Operation', 'Productivité', 'Autre'])
  })

  it('keeps pins separate, all five drop targets, and activity sorting', () => {
    const base = { cwd: '/work/code/web-app', title: 'Work', pinned: false }
    const grouped = categoryGroups([
      { ...base, id: 'old', lastActivityAt: 1 },
      { ...base, id: 'pin', pinned: true, lastActivityAt: 2 },
      { ...base, id: 'manual', categoryOverride: 'operation', lastActivityAt: 3 },
      { ...base, id: 'new', lastActivityAt: 4 }
    ])
    expect(grouped.pinned.map((s) => s.id)).toEqual(['pin'])
    expect(grouped.categories.map((g) => [g.id, g.sessions.map((s) => s.id)])).toEqual([
      ['dev', ['new', 'old']], ['marketing', []], ['operation', ['manual']], ['productivite', []], ['autre', []]
    ])
    expect(categoryGroups([]).categories).toHaveLength(5)
  })
})

describe('durable manual categories and collapse preferences', () => {
  const stores: Store[] = []
  const create = (dir = mkdtempSync(join(tmpdir(), 'apex-categories-'))): Store => {
    const store = new Store(dir)
    stores.push(store)
    return store
  }
  afterEach(() => { for (const store of stores.splice(0)) store.flush() })

  it('persists an override through rename and restart, then resets to current automatic context', () => {
    const store = create()
    store.patchSession('stable', { cwd: '/work/code/web-app', title: 'Code', categoryOverride: 'productivite' })
    store.patchSession('stable', { title: 'Facture mensuelle', pinned: true, archived: true })
    store.flush()
    const reloaded = create(store.dir)
    const rec = reloaded.session('stable')
    expect(conversationCategory({ cwd: rec.cwd!, title: rec.title!, categoryOverride: rec.categoryOverride })).toBe('productivite')
    expect(rec).toMatchObject({ pinned: true, archived: true })
    reloaded.patchSession('stable', categoryPatch(null))
    expect(conversationCategory({ cwd: rec.cwd!, title: rec.title!, ...reloaded.session('stable') })).toBe('dev')
    reloaded.flush()
    expect(create(store.dir).session('stable')).not.toHaveProperty('categoryOverride')
  })

  it('rejects invalid IPC/store choices without clearing a valid override', () => {
    const store = create()
    store.patchSession('s', { categoryOverride: 'operation' })
    for (const value of ['Dev', 'unknown', '', false, 1, [], {}, undefined]) {
      expect(categoryPatch(value)).toEqual({})
      store.patchSession('s', { categoryOverride: value } as any)
      expect(store.session('s').categoryOverride).toBe('operation')
    }
    expect(categoryPatch('dev')).toEqual({ categoryOverride: 'dev' })
    expect(categoryPatch(null)).toEqual({ categoryOverride: null })
  })

  it('sanitizes stored category values and merges only boolean collapse choices', () => {
    const dir = mkdtempSync(join(tmpdir(), 'apex-categories-'))
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ sessions: {
      valid: { categoryOverride: 'dev' }, invalid: { categoryOverride: 'Dev' }, reset: { categoryOverride: null }
    }, prefs: { collapsedCategories: { dev: true, operation: 'true', unrelated: true } } }))
    const store = create(dir)
    expect(store.session('valid').categoryOverride).toBe('dev')
    expect(store.session('invalid')).not.toHaveProperty('categoryOverride')
    expect(store.session('reset')).not.toHaveProperty('categoryOverride')
    expect(store.state.prefs.collapsedCategories).toEqual({ productivite: true, dev: true })
    store.patchPrefs({ collapsedCategories: { operation: true } })
    store.patchPrefs({ collapsedCategories: { autre: false, operation: 'false', unknown: true } } as any)
    store.flush()
    expect(create(dir).state.prefs.collapsedCategories).toEqual({ productivite: true, dev: true, operation: true, autre: false })
    store.patchPrefs({ collapsedCategories: { productivite: false } })
    store.flush()
    expect(create(dir).state.prefs.collapsedCategories?.productivite).toBe(false)
    expect(sanitizeCollapsedCategories(['dev'])).toEqual({})
    expect(sanitizeCollapsedCategories(null)).toEqual({})
  })

  it('reveals search results without changing the saved collapse preference', () => {
    const store = create()
    store.patchPrefs({ collapsedCategories: { autre: true } })
    expect(categoryExpanded(store.state.prefs.collapsedCategories?.autre, '')).toBe(false)
    expect(categoryExpanded(store.state.prefs.collapsedCategories?.autre, 'local')).toBe(true)
    expect(categoryExpanded(store.state.prefs.collapsedCategories?.autre, '   ')).toBe(false)
    store.flush()
    expect(create(store.dir).state.prefs.collapsedCategories?.autre).toBe(true)
  })

  it('exposes the same manual metadata in Claude summaries without scanning native histories', async () => {
    const store = create()
    const previous = process.env.RELAIS_DATA_DIR
    process.env.RELAIS_DATA_DIR = store.dir
    try {
      const { Catalog } = await import('../src/main/catalog')
      const catalog = new Catalog({ store, accountForUuid: () => undefined, accountExists: () => false,
        defaultAccountId: () => null, statusOf: () => 'idle', isHeld: () => false })
      store.patchSession('claude-stable', { createdInRelais: true, title: 'Fix', cwd: '/work/code/web-app', categoryOverride: 'autre' })
      expect(catalog.summary('claude-stable')?.categoryOverride).toBe('autre')
      store.patchSession('claude-stable', { title: 'Rename', categoryOverride: null })
      expect(conversationCategory(catalog.summary('claude-stable')!)).toBe('dev')
      expect(catalog.summary('claude-stable')?.id).toBe('claude-stable')
    } finally {
      if (previous === undefined) delete process.env.RELAIS_DATA_DIR
      else process.env.RELAIS_DATA_DIR = previous
    }
  })
})

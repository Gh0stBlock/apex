import {mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {describe, expect, it, vi} from 'vitest'
import {Store} from '../src/main/store'
import {setConversationTitle} from '../src/main/conversationTitle'
import {BROWSER_TOOLS} from '../src/main/browserMcp'
import {automaticTitle, CONVERSATION_TITLE_INSTRUCTIONS} from '../src/shared/titles'

describe('Task-oriented conversation titles', () => {
  it('saves an agent suggestion separately from a manual name and restores it', () => {
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-titles-')))
    store.patchSession('task',{createdInRelais:true,autoTitlePending:true,firstPrompt:'Ok normalement cette PR ne change que le texte'})
    expect(store.suggestTitle('task','Validation de la PR avant merge')).toEqual({title:'Validation de la PR avant merge',changed:true})
    store.flush()
    const reloaded=new Store(store.dir)
    expect(reloaded.session('task')).toMatchObject({autoTitle:'Validation de la PR avant merge',autoTitlePending:false})
    expect(reloaded.session('task').title).toBeUndefined()
    reloaded.patchSession('task',{title:'My own name'})
    expect(reloaded.suggestTitle('task','Different generated name')).toEqual({title:'My own name',changed:false})
    expect(reloaded.session('task').title).toBe('My own name')
    reloaded.flush()
  })
  it('names a conversation once: a later subject never replaces the name, an engine title stays provisional', () => {
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-titles-')))
    store.patchSession('tenders',{createdInRelais:true,autoTitlePending:true})
    expect(store.isNamed('tenders')).toBe(false)
    expect(store.suggestTitle('tenders','Raw engine title',true)).toEqual({title:'Raw engine title',changed:true})
    expect(store.isNamed('tenders')).toBe(false)
    expect(store.suggestTitle('tenders','Tender response workflow')).toEqual({title:'Tender response workflow',changed:true})
    expect(store.isNamed('tenders')).toBe(true)
    for(const provisional of [false,true]) expect(store.suggestTitle('tenders','More natural English voices',provisional)).toEqual({title:'Tender response workflow',changed:false})
    // The agent keeps the engine's wording: that makes it the name.
    store.patchSession('kept',{createdInRelais:true,autoTitle:'Same words',autoTitlePending:true})
    expect(store.suggestTitle('kept','Same words').changed).toBe(true)
    expect(store.isNamed('kept')).toBe(true)
    store.flush()
    expect(new Store(store.dir).session('tenders')).toMatchObject({autoTitle:'Tender response workflow',autoTitlePending:false})
    expect(CONVERSATION_TITLE_INSTRUCTIONS).toContain('never rename it')
  })
  it('does not rename imported or removed conversations', () => {
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-titles-')))
    store.patchSession('imported',{firstPrompt:'Imported prompt'})
    store.patchSession('removed',{createdInRelais:true,deleted:true})
    for(const id of ['imported','removed','missing']) expect(store.suggestTitle(id,'Task summary').changed).toBe(false)
    expect(store.state.sessions.missing).toBeUndefined()
    store.flush()
  })
  it('normalizes whitespace and rejects oversized or placeholder suggestions', () => {
    expect(automaticTitle('  Routines\n par   compte  ')).toBe('Routines par compte')
    for(const title of ['',null,'New conversation','Nouvelle conversation','x'.repeat(81)]) expect(()=>automaticTitle(title)).toThrow()
    expect(CONVERSATION_TITLE_INSTRUCTIONS).toContain('Do not copy the opening words')
    expect(CONVERSATION_TITLE_INSTRUCTIONS).toContain('do not start another agent or model request')
  })
  it('shows a pending label until the task title exists and preserves native manual names', async () => {
    const store=new Store(mkdtempSync(join(tmpdir(),'apex-title-catalog-')))
    const previous=process.env.RELAIS_DATA_DIR
    process.env.RELAIS_DATA_DIR=store.dir
    try {
      const {Catalog}=await import('../src/main/catalog')
      const catalog=new Catalog({store,accountForUuid:()=>undefined,accountExists:()=>false,defaultAccountId:()=>null,statusOf:()=> 'idle',isHeld:()=>false})
      store.patchSession('task',{createdInRelais:true,autoTitlePending:true,firstPrompt:'Ok donc normalement cette PR ne change presque rien'})
      expect(catalog.summary('task')?.title).toBe('Nouvelle conversation')
      store.suggestTitle('task','Validation de la PR avant merge')
      expect(catalog.summary('task')?.title).toBe('Validation de la PR avant merge')
      ;(catalog as any).transcripts.set('task',{id:'task',path:'not-read',mtimeMs:0,size:0,customTitle:'A native manual name'})
      expect(catalog.summary('task')?.title).toBe('A native manual name')
      expect(catalog.nativeTitle('task')).toBe('A native manual name')
    } finally {
      store.flush()
      if(previous===undefined)delete process.env.RELAIS_DATA_DIR;else process.env.RELAIS_DATA_DIR=previous
    }
  })

  it('keeps manual and imported titles safe from routine auto-naming, while allowing explicit renames via force:true or target_id', async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), 'apex-title-rename-')))
    const previous = process.env.RELAIS_DATA_DIR
    process.env.RELAIS_DATA_DIR = store.dir
    const changed = vi.fn()
    try {
      const {Catalog} = await import('../src/main/catalog')
      const catalog = new Catalog({store, accountForUuid: () => undefined, accountExists: () => false, defaultAccountId: () => null, statusOf: () => 'idle', isHeld: () => false})
      const deps = {
        summary: (id: string) => catalog.summary(id),
        nativeTitle: (id: string) => catalog.nativeTitle(id),
        store,
        changed,
        maySteer: (_source: string, target: string) => target !== 'locked'
      }

      // 1. Manually named conversation in Apex (like Alpha Desk): routine auto-naming stays protected with a hint.
      store.patchSession('alpha', {createdInRelais: true, title: 'Alpha Desk', autoTitle: 'Exploration'})
      const blocked = setConversationTitle(deps, {conversation_id: 'alpha', title: 'AlphaDesk - $5,017'})
      expect(blocked).toMatchObject({title: 'Alpha Desk', changed: false, protected: true, conversationId: 'alpha'})
      expect(blocked.hint).toContain('force:true')
      expect(changed).not.toHaveBeenCalled()

      // 2. Explicit force:true renames the manually named conversation and updates subsequent daily values.
      expect(setConversationTitle(deps, {conversation_id: 'alpha', title: 'AlphaDesk - $5,017', force: true})).toEqual({
        title: 'AlphaDesk - $5,017',
        changed: true,
        conversationId: 'alpha'
      })
      expect(catalog.summary('alpha')?.title).toBe('AlphaDesk - $5,017')
      expect(changed).toHaveBeenCalledTimes(1)

      // Calling again with the same title is a clean no-op.
      expect(setConversationTitle(deps, {conversation_id: 'alpha', title: 'AlphaDesk - $5,017', force: true})).toEqual({
        title: 'AlphaDesk - $5,017',
        changed: false,
        conversationId: 'alpha'
      })
      expect(changed).toHaveBeenCalledTimes(1)

      // 3. Imported conversation with a native customTitle: routine naming stays protected, force:true overrides it.
      ;(catalog as any).transcripts.set('imported', {id: 'imported', path: 'not-read', mtimeMs: 0, size: 0, customTitle: 'Imported native'})
      expect(setConversationTitle(deps, {conversation_id: 'imported', title: 'Renamed imported'})).toMatchObject({
        title: 'Imported native',
        changed: false,
        protected: true
      })
      expect(setConversationTitle(deps, {conversation_id: 'imported', title: 'Renamed imported', force: true})).toEqual({
        title: 'Renamed imported',
        changed: true,
        conversationId: 'imported'
      })
      expect(catalog.summary('imported')?.title).toBe('Renamed imported')

      // 4. Another conversation is named once too: without force, an existing name stays.
      store.patchSession('worker', {createdInRelais: true, autoTitlePending: true})
      expect(setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'worker', title: 'Tender response workflow'})).toMatchObject({changed: true})
      for (const conversation_id of ['alpha', 'worker']) {
        expect(setConversationTitle(deps, {conversation_id, target_id: 'worker', title: 'More natural English voices'})).toMatchObject({
          title: 'Tender response workflow', changed: false, protected: true
        })
      }
      expect(setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'imported', title: 'AlphaDesk Watchlist'})).toMatchObject({title: 'Renamed imported', changed: false, protected: true})
      expect(setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'imported', title: 'AlphaDesk Watchlist', force: true})).toEqual({
        title: 'AlphaDesk Watchlist',
        changed: true,
        conversationId: 'imported'
      })
      expect(catalog.summary('imported')?.title).toBe('AlphaDesk Watchlist')

      // 4b. A restricted caller never renames a looser or locked conversation; no rule wired means refused.
      store.patchSession('locked', {createdInRelais: true, title: 'Ops'})
      expect(() => setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'locked', title: 'Injected'})).toThrow('garde-fous')
      expect(() => setConversationTitle({...deps, maySteer: undefined}, {conversation_id: 'alpha', target_id: 'imported', title: 'Injected'})).toThrow('garde-fous')
      expect(setConversationTitle({...deps, maySteer: undefined}, {conversation_id: 'alpha', title: 'Self rename', force: true}).changed).toBe(true)

      // 5. Deleted or unknown targets are rejected; tool schema advertises target_id and force.
      store.patchSession('deleted', {createdInRelais: true, deleted: true})
      expect(() => setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'deleted', title: 'Nope'})).toThrow('Conversation introuvable')
      expect(() => setConversationTitle(deps, {conversation_id: 'alpha', target_id: 'missing', title: 'Nope'})).toThrow('Conversation introuvable')
      const schema = BROWSER_TOOLS.find(item => item.name === 'set_conversation_title')
      expect(schema?.inputSchema.properties).toHaveProperty('target_id')
      expect(schema?.inputSchema.properties).toHaveProperty('force')
    } finally {
      store.flush()
      if (previous === undefined) delete process.env.RELAIS_DATA_DIR; else process.env.RELAIS_DATA_DIR = previous
    }
  })
})

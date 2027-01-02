// The conversation list: Relais' own sessions, the official app's Code sessions and the CLI's
// transcripts, merged by conversation id. Indexes are cached by file size and date so a refresh only
// rereads what changed.

import { existsSync, readdirSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { titleFromPrompt } from '../shared/transcript'
import { isGrokProvider } from '../shared/grok'
import { isConversationFolder } from '../shared/categories'
import type { BackgroundWorkState,Effort, PermissionMode, SessionStatus, SessionSummary } from '../shared/types'
import { dataDir, desktopSessionsDir, HOME, projectsDir } from './env'
import type { Store } from './store'
import type {FastModeStatus} from '../shared/fastMode'
import { indexTranscript, transcriptTitle, type TranscriptInfo } from './transcripts'
import { readJsonFile, writeFileAtomic, writeFileAtomicAsync, writeJsonAtomic, writeJsonAtomicAsync } from './atomicFile'

interface DesktopMeta {
  id: string
  title?: string
  cwd?: string
  model?: string
  effort?: Effort
  permissionMode?: PermissionMode
  archived: boolean
  starred: boolean
  lastActivityAt?: number
  createdAt?: number
  accountUuid: string
}

const TEMP_PREFIXES = ['/private/tmp', '/tmp/', '/private/var/folders', '/var/folders']
/** The index is a cache of the transcripts: saved at most this often while they change, and on quit. A crash
 *  loses only this window, and the next start reindexes those transcripts. */
export const INDEX_SAVE_MS = 5 * 60_000
/** Search text lives in its own cold file, written on quit, on legacy migration, or at most once an hour. */
export const SEARCH_SAVE_MS = 60 * 60_000

export function isTempCwd(cwd: string | undefined): boolean {
  return !!cwd && TEMP_PREFIXES.some((p) => cwd === p || cwd.startsWith(p))
}

async function mapLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const x = items[i++]
      await fn(x)
    }
  })
  await Promise.all(workers)
}

/** Entries of a folder, or none when it cannot be read (removed meanwhile, not a folder). */
const entries = (path: string): Promise<string[]> => readdir(path).catch(() => [])

export interface CatalogDeps {
  store: Store
  accountForUuid: (uuid: string) => string | undefined
  accountExists: (id: string) => boolean
  defaultAccountId: () => string | null
  statusOf: (id: string) => SessionStatus
  isHeld: (id: string) => boolean
  fastModeStatus?: (id: string) => FastModeStatus | undefined
  backgroundState?:(id:string)=>BackgroundWorkState|undefined
  activityMeta?:(id:string)=>Pick<SessionSummary,'pendingMessages'|'lastSignalAt'|'limit'|'pendingConfiguration'>
  indexSaveMs?: number
}

export class Catalog {
  private transcripts = new Map<string, TranscriptInfo>() // by id (metadata only; searchText lives in transcript-search.json)
  private encoded = new Map<string, string>() // cached JSON per metadata entry
  private searchTexts = new Map<string, string>()
  private pendingSearch = new Map<string, string>()
  private deletedSearch = new Set<string>()
  /** Transcripts whose search text is not written to transcript-search.json yet (id -> monotonic update token). */
  private unsavedSearch = new Map<string, number>()
  private searchSeq = 0
  /** Entries loaded from disk with `searchPending: true` (after a crash before search save): re-read on next scan. */
  private searchNeedsReindex = new Set<string>()
  /** True when transcript-index.json on disk still carries `searchPending: true` for at least one entry. */
  private indexHasSearchPending = false
  private searchLoaded = false
  private searchDirty = false
  private migratedSearch = false
  private searchSaveDueAt = 0
  private searchWriting = false
  private searchGeneration = 0
  private desktop = new Map<string, DesktopMeta>() // by CLI session id
  private desktopFiles = new Map<string, { mtimeMs: number; meta: DesktopMeta | null }>()
  private cacheFile = join(dataDir(), 'transcript-index.json')
  private searchCacheFile = join(dataDir(), 'transcript-search.json')
  private scanning: Promise<boolean> | null = null
  /** Moves when the transcripts or the official app's metadata change: what summaries read besides the store. */
  version = 0
  /** The saved index is read off the startup path; a reader that comes first reads it synchronously instead. */
  private indexLoaded = false
  private indexLoading: Promise<void>
  private indexDirty = false
  private indexTimer: ReturnType<typeof setTimeout> | null = null
  private indexWrite: Promise<void> = Promise.resolve()
  private indexWriting = false
  /** Bumped by every save: an async write whose snapshot is no longer the newest drops its file. */
  private indexGeneration = 0

  constructor(private deps: CatalogDeps) {
    this.indexLoading = readFile(this.cacheFile, 'utf8').then(
      (text) => {
        if (this.indexLoaded) return
        try { this.adoptIndex(JSON.parse(text)) } catch { this.adoptIndex(undefined) }
      },
      () => this.adoptIndex(undefined)
    )
  }

  /** The saved index, or nothing on a first run or a damaged cache: the next scan rebuilds it. */
  private adoptIndex(raw: unknown): void {
    if (this.indexLoaded) return
    this.indexLoaded = true
    this.version++
    if (!Array.isArray(raw)) return
    let migrated = false
    for (const rawEntry of raw as (TranscriptInfo & { searchPending?: boolean })[]) {
      if (!rawEntry || !rawEntry.id || !rawEntry.path || this.transcripts.has(rawEntry.id)) continue
      const { searchPending, searchText, ...meta } = rawEntry
      if (typeof searchText === 'string') {
        this.transcripts.set(rawEntry.id, meta)
        this.pendingSearch.set(rawEntry.id, searchText)
        this.deletedSearch.delete(rawEntry.id)
        this.unsavedSearch.set(rawEntry.id, ++this.searchSeq)
        migrated = true
      } else {
        this.transcripts.set(rawEntry.id, meta)
        if (searchPending === true) {
          this.searchNeedsReindex.add(rawEntry.id)
          this.indexHasSearchPending = true
        }
      }
    }
    if (migrated) {
      this.migratedSearch = true
      this.searchDirty = true
      this.indexChanged()
    }
  }

  private ready(): void {
    if (!this.indexLoaded) this.adoptIndex(readJsonFile(this.cacheFile))
  }

  /** True when the saved file still held the text of a transcript that is gone: it is left out, and must be saved again. */
  private ensureSearchTexts(): boolean {
    let stale = false
    if (!this.searchLoaded) {
      this.searchLoaded = true
      const raw = readJsonFile(this.searchCacheFile)
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [id, text] of Object.entries(raw as Record<string, unknown>)) {
          if (!this.transcripts.has(id)) stale = true
          else if (typeof text === 'string') this.searchTexts.set(id, text)
        }
      }
      // A damaged or partial file: what it does not hold is read again from the transcripts, now or at the next start.
      for (const id of this.transcripts.keys()) {
        if (this.searchTexts.has(id) || this.pendingSearch.has(id) || this.searchNeedsReindex.has(id)) continue
        this.searchNeedsReindex.add(id)
        this.indexDirty = true
      }
    }
    if (this.deletedSearch.size) {
      for (const id of this.deletedSearch) this.searchTexts.delete(id)
      this.deletedSearch.clear()
    }
    if (this.pendingSearch.size) {
      for (const [id, text] of this.pendingSearch) this.searchTexts.set(id, text)
      this.pendingSearch.clear()
    }
    return stale
  }

  private serializeIndex(): { json: string; hasPending: boolean } {
    const parts: string[] = []
    let hasPending = false
    for (const [id, info] of this.transcripts) {
      if (this.unsavedSearch.has(id) || this.searchNeedsReindex.has(id)) {
        parts.push(JSON.stringify({ ...info, searchPending: true }))
        hasPending = true
        continue
      }
      let json = this.encoded.get(id)
      if (!json) { json = JSON.stringify(info); this.encoded.set(id, json) }
      parts.push(json)
    }
    return { json: `[${parts.join(',')}]`, hasPending }
  }

  /** Resolves true when a transcript or the official app's metadata changed. */
  scan(): Promise<boolean> {
    if (!this.scanning) {
      this.scanning = Promise.all([this.scanTranscripts(), this.scanDesktop()])
        .then(([transcripts, desktop]) => {
          if (transcripts || desktop) this.version++
          return transcripts || desktop
        })
        .finally(() => {
          this.scanning = null
        })
    }
    return this.scanning
  }

  private async scanTranscripts(): Promise<boolean> {
    await this.indexLoading
    const root = projectsDir()
    let dirs: string[] = []
    try {
      dirs = await readdir(root)
    } catch {
      return false
    }
    const files: { id: string; path: string }[] = []
    for (const d of dirs) {
      for (const n of await entries(join(root, d))) if (n.endsWith('.jsonl')) files.push({ id: n.slice(0, -6), path: join(root, d, n) })
    }
    const seen = new Set<string>()
    const hasSearchFile = !this.searchLoaded && existsSync(this.searchCacheFile)
    let changed = false
    await mapLimit(files, 8, async (f) => {
      seen.add(f.id)
      try {
        const st = await stat(f.path)
        const known = this.transcripts.get(f.id)
        const hasSearch = !this.searchNeedsReindex.has(f.id) && (this.searchLoaded ? (this.searchTexts.has(f.id) || this.pendingSearch.has(f.id)) : (hasSearchFile || this.pendingSearch.has(f.id)))
        if (known && known.path === f.path && known.mtimeMs === st.mtimeMs && known.size === st.size && hasSearch) return
        if (known && known.path !== f.path && known.mtimeMs > st.mtimeMs) return // a stale copy elsewhere
        const { searchText, ...meta } = await indexTranscript(f.path, f.id)
        this.transcripts.set(f.id, meta)
        this.encoded.delete(f.id)
        this.searchNeedsReindex.delete(f.id)
        this.pendingSearch.set(f.id, searchText ?? '')
        this.deletedSearch.delete(f.id)
        this.unsavedSearch.set(f.id, ++this.searchSeq)
        this.markSearchDirty()
        changed = true
      } catch {
        /* removed meanwhile */
      }
    })
    for (const id of [...this.transcripts.keys()]) {
      if (!seen.has(id)) {
        this.transcripts.delete(id)
        this.encoded.delete(id)
        this.searchNeedsReindex.delete(id)
        this.pendingSearch.delete(id)
        this.unsavedSearch.delete(id)
        this.deletedSearch.add(id)
        this.markSearchDirty()
        changed = true
      }
    }
    if (changed) this.indexChanged()
    return changed
  }

  private markSearchDirty(): void {
    this.searchDirty = true
    if (!this.searchSaveDueAt) this.searchSaveDueAt = Date.now() + SEARCH_SAVE_MS
  }

  private indexChanged(): void {
    this.indexDirty = true
    if (this.indexTimer) return
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null
      void this.saveIndex()
    }, this.deps.indexSaveMs ?? INDEX_SAVE_MS)
    this.indexTimer.unref?.()
  }

  /** Off the main thread and atomic (temp file + rename): a reader never sees a half-written index. */
  saveIndex(): Promise<void> {
    this.indexWrite = this.indexWrite.then(async () => {
      const saveSearch = this.searchDirty && (this.migratedSearch || (this.searchSaveDueAt > 0 && Date.now() >= this.searchSaveDueAt))
      if (!this.indexDirty && !saveSearch) return
      if (saveSearch) {
        this.searchDirty = false
        this.searchWriting = true
        const searchGen = ++this.searchGeneration
        const snap = new Map(this.unsavedSearch)
        try {
          this.ensureSearchTexts()
          const committed = await writeJsonAtomicAsync(this.searchCacheFile, Object.fromEntries(this.searchTexts), { shouldCommit: () => searchGen === this.searchGeneration })
          if (committed) {
            for (const [id, token] of snap) if (this.unsavedSearch.get(id) === token) this.unsavedSearch.delete(id)
            this.migratedSearch = false
            // A text read during the write is not in it: it keeps a save of its own.
            this.searchSaveDueAt = this.searchDirty ? Date.now() + SEARCH_SAVE_MS : 0
            if (this.indexHasSearchPending) this.indexDirty = true
          }
        } catch {
          this.searchDirty = true
          // Do not strip inline searchText from transcript-index.json until transcript-search.json is safely on disk.
          if (this.migratedSearch) return
        } finally {
          this.searchWriting = false
        }
      }
      if (!this.indexDirty) return
      this.indexDirty = false
      this.indexWriting = true
      const generation = ++this.indexGeneration
      try {
        const { json, hasPending } = this.serializeIndex()
        const committed = await writeFileAtomicAsync(this.cacheFile, json, { shouldCommit: () => generation === this.indexGeneration })
        if (committed) this.indexHasSearchPending = hasPending
      } catch {
        // Cache only: written again at the next change or on quit. No partial copy left beside the protected index.
        this.indexDirty = true
      } finally {
        this.indexWriting = false
      }
    })
    return this.indexWrite
  }

  /** On quit: pending changes, or a snapshot still being written, saved synchronously; no older write lands after. */
  flushIndex(): void {
    if (this.indexTimer) {
      clearTimeout(this.indexTimer)
      this.indexTimer = null
    }
    if (this.searchDirty || this.searchWriting) {
      this.searchDirty = false
      ++this.searchGeneration
      try {
        this.ensureSearchTexts()
        writeJsonAtomic(this.searchCacheFile, Object.fromEntries(this.searchTexts))
        this.unsavedSearch.clear()
        this.migratedSearch = false
        this.searchSaveDueAt = 0
        if (this.indexHasSearchPending) this.indexDirty = true
      } catch {
        /* Cache only: the next start reindexes. */
      }
    }
    if (!this.indexDirty && !this.indexWriting) return
    this.indexDirty = false
    ++this.indexGeneration
    try {
      const { json, hasPending } = this.serializeIndex()
      writeFileAtomic(this.cacheFile, json)
      this.indexHasSearchPending = hasPending
    } catch {
      /* Cache only: the next start reindexes. The temporary copy is already removed. */
    }
  }

  private async scanDesktop(): Promise<boolean> {
    const root = desktopSessionsDir()
    const files: { path: string; accountUuid: string }[] = []
    try {
      for (const acc of await readdir(root)) {
        for (const org of await entries(join(root, acc))) {
          for (const n of await entries(join(root, acc, org))) if (n.startsWith('local_') && n.endsWith('.json')) files.push({ path: join(root, acc, org, n), accountUuid: acc })
        }
      }
    } catch {
      return false
    }
    const next = new Map<string, DesktopMeta>()
    await mapLimit(files, 8, async (f) => {
      try {
        const st = await stat(f.path)
        let entry = this.desktopFiles.get(f.path)
        if (!entry || entry.mtimeMs !== st.mtimeMs) {
          const j = JSON.parse(await readFile(f.path, 'utf8'))
          const meta: DesktopMeta | null =
            typeof j.cliSessionId === 'string'
              ? {
                  id: j.cliSessionId,
                  title: typeof j.title === 'string' ? j.title : undefined,
                  cwd: typeof j.cwd === 'string' ? j.cwd : undefined,
                  model: typeof j.model === 'string' ? j.model : undefined,
                  effort: typeof j.effort === 'string' ? j.effort : undefined,
                  permissionMode: typeof j.permissionMode === 'string' ? j.permissionMode : undefined,
                  archived: j.isArchived === true,
                  starred: j.isStarred === true,
                  lastActivityAt: typeof j.lastActivityAt === 'number' ? j.lastActivityAt : undefined,
                  createdAt: typeof j.createdAt === 'number' ? j.createdAt : undefined,
                  accountUuid: f.accountUuid
                }
              : null
          entry = { mtimeMs: st.mtimeMs, meta }
          this.desktopFiles.set(f.path, entry)
        }
        if (entry.meta) next.set(entry.meta.id, entry.meta)
      } catch {
        /* being written */
      }
    })
    // Unchanged files keep their parsed object, so identity tells what changed.
    const changed = next.size !== this.desktop.size || [...next].some(([id, meta]) => this.desktop.get(id) !== meta)
    this.desktop = next
    return changed
  }

  /** Indexed native Claude transcripts, by native id. Metadata only; no file is read here. */
  transcriptFiles(): {id:string;path:string}[] {this.ready();return [...this.transcripts.values()].map(transcript=>({id:transcript.id,path:transcript.path}))}
  /** The indexed transcript of a conversation, by its native Claude id. Cached metadata only. */
  private indexed(id: string): TranscriptInfo | undefined {
    this.ready()
    return this.transcripts.get(this.deps.store.session(id).claudeSessionId ?? id)
  }
  /** Cached visible search context only; callers do not reread/hydrate conversations for each search. */
  searchText(id:string):string {
    this.ready()
    const key = this.deps.store.session(id).claudeSessionId ?? id
    if (this.deletedSearch.has(key)) return ''
    if (this.pendingSearch.has(key)) return this.pendingSearch.get(key) ?? ''
    if (this.ensureSearchTexts()) this.markSearchDirty()
    return this.searchTexts.get(key) ?? ''
  }

  /** Cached metadata only: sidebar PR checks must not scan directories per visible row. */
  referencePath(id: string): string | undefined {
    return this.indexed(id)?.path
  }

  /** Current path of a conversation's transcript, checked on disk. */
  transcriptPath(id: string): string | undefined {
    this.ready()
    id = this.deps.store.session(id).claudeSessionId ?? id
    const known = this.transcripts.get(id)
    if (known && existsSync(known.path)) return known.path
    // Not indexed yet (just created): look in every project folder.
    try {
      const root = projectsDir()
      for (const d of readdirSync(root)) {
        const p = join(root, d, `${id}.jsonl`)
        if (existsSync(p)) return p
      }
    } catch {
      /* no projects dir */
    }
    return undefined
  }

  summary(id: string): SessionSummary | undefined {
    this.ready()
    const { store } = this.deps
    const rec = store.state.sessions[id]
    if (rec?.deleted) return undefined
    if (rec?.provider === 'codex' || rec?.provider === 'antigravity' || isGrokProvider(rec?.provider)) return undefined
    const d = this.desktop.get(id)
    const t = this.transcripts.get(rec?.claudeSessionId ?? id)
    if (!t && !rec?.createdInRelais) return undefined
    const cwd = rec?.cwd ?? d?.cwd ?? t?.cwd ?? HOME
    const title =
      rec?.title ??
      (rec?.createdInRelais ? undefined : d?.title) ??
      t?.customTitle ??
      rec?.autoTitle ??
      (t ? (t.customTitle || t.aiTitle ? transcriptTitle(t) : undefined) : undefined) ??
      (rec?.autoTitlePending ? 'Nouvelle conversation' : undefined) ??
      d?.title ??
      (rec?.firstPrompt ? titleFromPrompt(rec.firstPrompt) : undefined) ??
      (t ? transcriptTitle(t) : 'Nouvelle conversation')
    const recorded = rec?.accountId && this.deps.accountExists(rec.accountId) ? rec.accountId : undefined
    const provider=rec?.provider ?? 'claude'
    const accountId = recorded ?? (provider==='claude'?(d ? this.deps.accountForUuid(d.accountUuid) : undefined) ?? this.deps.defaultAccountId():null)
    // Model, effort and mode: the user's defaults unless he chose otherwise for this conversation in Relais.
    const prefs = store.state.prefs
    return {
      id,
      ...this.deps.activityMeta?.(id),
      provider,
      unread:rec?.unread===true,
      projectId:rec?.projectId,
      fastMode:rec?.fastMode===true,
      fastModeStatus:this.deps.fastModeStatus?.(id),
      background:this.deps.backgroundState?.(id),
      title,
      cwd,
      accountId,
      ...(rec?.accountRouting ? { accountRouting: rec.accountRouting } : {}),
      model: rec?.model ?? prefs.defaultModel,
      effort: rec?.effort ?? prefs.defaultEffort,
      permissionMode: rec?.permissionMode ?? prefs.defaultMode,
      pinned: rec?.pinned ?? d?.starred ?? false,
      ...(rec?.pinnedInFolder ? { pinnedInFolder: true } : {}),
      categoryOverride: isConversationFolder(rec?.categoryOverride,this.deps.store.state.prefs.customFolders) ? rec.categoryOverride : undefined,
      archived: rec?.archived ?? d?.archived ?? isTempCwd(cwd),
      lastActivityAt: Math.max(rec?.lastActivityAt ?? 0, d?.lastActivityAt ?? 0, t?.mtimeMs ?? 0, rec?.createdAt ?? 0),
      createdAt: rec?.createdAt ?? d?.createdAt ?? t?.createdAt,
      source: rec?.createdInRelais ? 'relais' : d ? 'desktop' : 'cli',
      hasTranscript: !!t,
      status: this.deps.statusOf(id),
      heldElsewhere: this.deps.isHeld(id)
    }
  }

  nativeTitle(id: string): string | undefined {
    return this.indexed(id)?.customTitle
  }

  summaries(): SessionSummary[] {
    this.ready()
    const ids = new Set<string>(this.transcripts.keys())
    for (const [id, rec] of Object.entries(this.deps.store.state.sessions)) {
      for (const segment of rec.nativeSegments ?? []) if (segment.provider !== 'codex' && segment.provider !== 'antigravity' && !isGrokProvider(segment.provider)) ids.delete(segment.nativeId)
      if (rec.claudeSessionId) ids.delete(rec.claudeSessionId)
      if (rec.createdInRelais && rec.provider !== 'codex' && rec.provider !== 'antigravity' && !isGrokProvider(rec.provider)) ids.add(id)
    }
    const out: SessionSummary[] = []
    for (const id of ids) {
      const s = this.summary(id)
      if (s) out.push(s)
    }
    return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt)
  }
}

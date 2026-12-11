// Visible cross-engine timeline, private to Relais. Native Claude/Codex histories are never rewritten.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { applyPatches, buildIndex } from '../shared/transcript'
import type { Item, ItemPatch } from '../shared/types'

/** Timelines kept in memory besides the live ones (open in a window or running), which are never evicted. */
export const JOURNAL_CACHE = 12
/** Append descriptors kept open; any other is reopened on its next write. */
const OPEN_FILES = 8
/** Path and existence answers remembered, for has() on every items event. */
const MEMO = 4096
/** Longest stretch of main-thread parsing in readAsync() before it yields to other events. */
const PARSE_SLICE_MS = 8

export interface JournalOptions {
  /** A conversation whose timeline must stay in memory. Errors count as live. */
  live?: (id: string) => boolean
  cache?: number
}

export class ConversationJournal {
  // Least recently used first: Map order, refreshed on each use.
  private cache = new Map<string, { items: Item[]; index: Map<string, number> }>()
  private paths = new Map<string, string>()
  private exists = new Map<string, boolean>()
  private files = new Map<string, number>()
  private dirReady = false
  /** Timelines being read by readAsync(): one read per conversation, joined by later callers. */
  private loading = new Map<string, Promise<Item[]>>()
  /** Batches appended while a timeline is being read, beyond the bytes that read covers. */
  private appendedDuringLoad = new Map<string, string[]>()
  /** Bumped by remove(): a read started before a removal is dropped. */
  private removals = new Map<string, number>()
  constructor(private dir: string, private options: JournalOptions = {}) {}

  private path(id: string): string {
    let path = this.paths.get(id)
    if (path === undefined) remember(this.paths, id, path = join(this.dir, createHash('sha256').update(id).digest('hex') + '.jsonl'))
    return path
  }
  has(id: string): boolean {
    if (this.cache.has(id)) return true
    let known = this.exists.get(id)
    if (known === undefined) remember(this.exists, id, known = existsSync(this.path(id)))
    return known
  }
  referencePath(id: string): string { return this.path(id) }

  read(id: string): Item[] {
    let c = this.cache.get(id)
    if (c) {
      this.cache.delete(id)
      this.cache.set(id, c)
      return c.items
    }
    const items: Item[] = []
    const index = buildIndex(items)
    let text = ''
    if (this.has(id)) {
      try { text = readFileSync(this.path(id), 'utf8') } catch (error) {
        // Only a missing file is an empty timeline; any other error is reported as before.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        remember(this.exists, id, false)
      }
    }
    for (const line of text.split('\n')) {
      try { applyPatches(items, index, JSON.parse(line)) } catch { /* incomplete last write */ }
    }
    c = { items, index }
    this.cache.set(id, c)
    this.evict()
    return c.items
  }

  /** Same timeline as read(), without blocking the main thread: the file is read off it and parsed in short slices,
   *  so opening a conversation with tens of MB of history keeps the window and the iPhone link responsive. */
  readAsync(id: string): Promise<Item[]> {
    const cached = this.cache.get(id)
    if (cached) return Promise.resolve(this.read(id))
    const pending = this.loading.get(id)
    if (pending) return pending
    if (!this.has(id)) return Promise.resolve(this.read(id))
    const load = this.loadAsync(id).finally(() => {
      this.loading.delete(id)
      this.appendedDuringLoad.delete(id)
    })
    this.loading.set(id, load)
    return load
  }

  private async loadAsync(id: string): Promise<Item[]> {
    const path = this.path(id), removal = this.removals.get(id) ?? 0
    let size: number
    try { size = statSync(path).size } catch { return this.read(id) }
    // Appends land on this same thread: everything written before this point is within `size`, later batches are queued.
    const appended: string[] = []
    this.appendedDuringLoad.set(id, appended)
    const buffer = Buffer.alloc(size)
    let filled = 0
    try {
      const handle = await open(path, 'r')
      try {
        while (filled < size) {
          const { bytesRead } = await handle.read(buffer, filled, size - filled, filled)
          if (!bytesRead) break
          filled += bytesRead
        }
      } finally {
        await handle.close()
      }
    } catch {
      // Removed or unreadable meanwhile: the synchronous read reports it exactly as before.
      return this.read(id)
    }
    const bytes = buffer.subarray(0, filled)
    const items: Item[] = [], index = buildIndex(items)
    let start = 0, sliceStarted = performance.now()
    while (start < bytes.length) {
      let end = bytes.indexOf(0x0a, start)
      if (end < 0) end = bytes.length
      if (end > start) {
        try { applyPatches(items, index, JSON.parse(bytes.toString('utf8', start, end))) } catch { /* incomplete last write */ }
      }
      start = end + 1
      if (performance.now() - sliceStarted > PARSE_SLICE_MS) {
        await new Promise<void>(resolve => setImmediate(resolve))
        sliceStarted = performance.now()
      }
    }
    // A synchronous read() meanwhile already holds the complete timeline; a removal makes this one obsolete.
    if (this.cache.has(id) || (this.removals.get(id) ?? 0) !== removal) return this.read(id)
    for (const line of appended) {
      try { applyPatches(items, index, JSON.parse(line)) } catch { /* not written either */ }
    }
    this.cache.set(id, { items, index })
    this.evict()
    return items
  }

  seed(id: string, items: Item[]): void {
    if (!this.has(id)) this.append(id, items as unknown as ItemPatch[])
  }

  /** Written before returning, as one line: a crash never loses a batch the caller was told about. A timeline not in
   *  memory is not loaded for this; its next read gets the batch from the file. */
  append(id: string, patches: ItemPatch[]): void {
    if (!patches.length) return
    const line = JSON.stringify(patches)
    this.write(id, Buffer.from(line + '\n'))
    remember(this.exists, id, true)
    this.appendedDuringLoad.get(id)?.push(line)
    const c = this.cache.get(id)
    if (c) applyPatches(c.items, c.index, patches)
  }
  remove(id: string): void {
    remember(this.removals, id, (this.removals.get(id) ?? 0) + 1)
    this.appendedDuringLoad.delete(id)
    this.cache.delete(id)
    this.close(id)
    try { unlinkSync(this.path(id)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    remember(this.exists, id, false)
  }

  private write(id: string, bytes: Buffer): void {
    const fd = this.descriptor(id)
    try {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset)
    } catch (error) {
      this.close(id)
      throw error
    }
  }
  private descriptor(id: string): number {
    const open = this.files.get(id)
    if (open !== undefined) {
      this.files.delete(id)
      this.files.set(id, open)
      return open
    }
    let fd: number
    try {
      if (!this.dirReady) mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      fd = openSync(this.path(id), 'a+', 0o600)
    } catch (error) {
      // The folder may have been removed since: create it again once.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
      fd = openSync(this.path(id), 'a+', 0o600)
    }
    this.dirReady = true
    try {
      // A crash can leave a last line without its newline: start on a new line so the next batch stays readable.
      const size = fstatSync(fd).size, last = Buffer.alloc(1)
      if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) writeSync(fd, '\n')
    } catch (error) {
      closeSync(fd)
      throw error
    }
    this.files.set(id, fd)
    for (const [old] of this.files) {
      if (this.files.size <= OPEN_FILES) break
      this.close(old)
    }
    return fd
  }
  private close(id: string): void {
    const fd = this.files.get(id)
    this.files.delete(id)
    if (fd !== undefined) try { closeSync(fd) } catch { /* already closed */ }
  }
  private evict(): void {
    const limit = this.options.cache ?? JOURNAL_CACHE
    // The newest entry is the one just read: kept for its caller.
    for (const id of [...this.cache.keys()].slice(0, -1)) {
      if (this.cache.size <= limit) return
      let live = true
      try { live = this.options.live?.(id) ?? false } catch { /* unknown: kept */ }
      if (!live) this.cache.delete(id)
    }
  }
}

function remember<T>(map: Map<string, T>, id: string, value: T): void {
  map.delete(id)
  map.set(id, value)
  if (map.size > MEMO) map.delete(map.keys().next().value!)
}

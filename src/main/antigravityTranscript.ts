import { closeSync, openSync, readSync, statSync, type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { antigravityTranscriptTokens, sumTokens, type TokenUsage } from '../shared/tokenUsage'
import { hideVaultPassword } from '../shared/passwordVault'
import type { ItemPatch } from '../shared/types'
import { readRange } from './engineRuntime'

export interface TranscriptToolCall {
  name: string
  args?: Record<string, unknown>
}

export interface TranscriptStep {
  step_index: number
  source?: string
  type?: string
  status?: string
  created_at?: string
  input_tokens?: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  output_tokens?: number
  content?: string
  thinking?: string
  tool_calls?: TranscriptToolCall[]
  truncated_fields?: string[]
}

export interface AntigravityBackgroundTask {
  id: string
  label: string
  kind: 'task' | 'timer' | 'subagent'
  recurring?: boolean
}

export interface AwaitingToolStep {
  stepIndex: number
  toolNames: string[]
  createdAtMs?: number
}

export interface AntigravityBackgroundAnalysis {
  tasks: AntigravityBackgroundTask[]
  reactiveRunning: boolean
  awaitingToolStep?: AwaitingToolStep
}

export interface TranscriptSnapshot {
  stamp: string
  steps: TranscriptStep[]
  readFullStep: (stepIndex: number) => TranscriptStep | undefined
}

const SAFE_SESSION_ID = /^[a-zA-Z0-9._-]+$/
const BG_TASK_RE = /Tool is running as a background task with task id:\s*([^\s]+)/
const BG_DESC_RE = /^Task Description:\s*(.+)$/m
const SUBAGENT_CREATED_RE = /Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([^"]+)"/
const SUBAGENT_MESSAGE_RE = /Message sent to "([^"]+)"/i
const TASK_CANCELLED_RE = /Task "([^"]+)" cancelled\./
const TASK_STATUS_DONE_RE = /Task:\s*([^\s]+)\s*\nStatus:\s*(DONE|COMPLETED|FAILED|CANCELLED|KILLED|STOPPED|EXITED)\b/i
const NO_BG_TASKS_RE = /No background tasks are currently running/i
const ACTIVE_BG_TASKS_HEADER_RE = /You have (\d+) background task\(s\) currently running:/
const ACTIVE_BG_TASKS_LIST_RE = /You have (\d+) background task\(s\) currently running:\s*(\[[\s\S]*\])/
const SYS_SENDER_RE = /sender=([^\s]+)/
const SUBAGENT_IDLE_RE = /Subagent ([^\s]+) has (?:gone idle|finished|completed|stopped|failed|terminated)/i
const ACTIVE_SUBAGENTS_HEADER_RE = /You have (\d+) active subagent\(s\):/
const ACTIVE_SUBAGENTS_LIST_RE = /You have (\d+) active subagent\(s\):\s*(\[[\s\S]*\])/
const NO_ACTIVE_SUBAGENTS_RE = /You have no active subagents|No active subagents/i
const SUBAGENT_KILLED_RE = /Successfully killed \d+ subagent\(s\)/i
const INACTIVE_SUBAGENT_STATE_RE = /^(?:idle|done|completed|stopped|failed|error|terminated|cancelled)$/i
const CMD_EXITED_RE = /^Command exited with code \d+/m
const READ_FILE_OUT_RE = /^Showing lines \d+-\d+ of \d+/m
const EDIT_FILE_OUT_RE = /^Made \d+ replacement/m
const WRITE_FILE_OUT_RE = /^(?:Created|Wrote|Appended to|Overwrote) file\b/m
const FILE_ERROR_RE = /\b(?:file does not exist|no such file|ENOENT|is a directory|EISDIR)\b/i
/** Tools working on files: their permission requests are expected within seconds. */
export const FILE_TOOLS: ReadonlySet<string> = new Set([
  'read_file', 'write_file', 'edit_file', 'list_dir', 'find_by_name', 'grep_search',
  'view_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'delete_file'
])
const SERVER_RESTART_NOTICE = 'All your subagents and background tasks have been stopped'
const SILENT_REATTACH_USER_RE = /^<USER_REQUEST>\s*<\/USER_REQUEST>/

export function antigravityTranscriptPaths(profileDir: string, nativeId: string): { compact: string; full: string } | undefined {
  if (!profileDir || !nativeId || !SAFE_SESSION_ID.test(nativeId)) return undefined
  const logsDir = join(profileDir, 'antigravity-cli', 'brain', nativeId, '.system_generated', 'logs')
  return {
    compact: join(logsDir, 'transcript.jsonl'),
    full: join(logsDir, 'transcript_full.jsonl')
  }
}

function parseStep(line: string): TranscriptStep | undefined {
  const trimmed = line.trim()
  if (!trimmed) return undefined
  try {
    const parsed = JSON.parse(trimmed) as TranscriptStep
    if (parsed && typeof parsed === 'object' && typeof parsed.step_index === 'number') return parsed
  } catch {
    // Ignore incomplete trailing line while Antigravity is still writing.
  }
  return undefined
}

export function parseTranscriptLines(raw: string): TranscriptStep[] {
  const steps: TranscriptStep[] = []
  for (const line of raw.split('\n')) {
    const step = parseStep(line)
    if (step) steps.push(step)
  }
  return steps
}

/** Bytes of the committed end re-read and compared on each read: a mismatch means the file was rewritten. */
const OVERLAP_BYTES = 4 * 1024

function readRangeSync(path: string, start: number, length: number): Buffer {
  const fd = openSync(path, 'r')
  try {
    const bytes = Buffer.alloc(length)
    let read = 0
    while (read < length) {
      const n = readSync(fd, bytes, read, length - read, start + read)
      if (!n) break
      read += n
    }
    return bytes.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/**
 * One JSONL step file read incrementally. A read takes only the bytes after the last committed newline, plus the
 * committed end before it as an overlap guard. Another inode, a shorter file or a different overlap means the file
 * was replaced, truncated or rewritten: it is then read again from the start. A complete step after the last newline
 * is kept provisionally and read again until its newline arrives, as `parseTranscriptLines` keeps such a line, so
 * what the sink holds plus `tail` always equals a parse of the whole file.
 */
class StepFile {
  stamp?: string
  tail?: TranscriptStep
  bytesRead = 0
  private ino?: number
  private offset = 0
  private overlap = Buffer.alloc(0)
  /** Changes on every commit or reset, so an asynchronous read that raced a synchronous one is dropped. */
  private generation = 0
  constructor(readonly path: string, private sink: { add: (step: TranscriptStep, start: number, end: number) => void; reset: () => void }) {}

  private forget(): void {
    this.ino = undefined
    this.offset = 0
    this.overlap = Buffer.alloc(0)
    this.tail = undefined
    this.stamp = undefined
    this.generation++
    this.sink.reset()
  }

  /** Applies the bytes read from `start` for a file of `info.size`; false when they do not continue what was read. */
  private commit(info: Stats, stamp: string, start: number, bytes: Buffer): boolean {
    if (bytes.length !== info.size - start) return false
    const overlap = this.offset - start
    if (overlap && !bytes.subarray(0, overlap).equals(this.overlap)) return false
    const last = bytes.lastIndexOf(10)
    let at = overlap
    if (last >= overlap) {
      // Lines are split on 0x0a, which never occurs inside a UTF-8 sequence.
      while (at <= last) {
        const end = bytes.indexOf(10, at)
        const step = parseStep(bytes.toString('utf8', at, end))
        if (step) this.sink.add(step, start + at, start + end)
        at = end + 1
      }
      this.offset = start + last + 1
      this.overlap = Buffer.from(bytes.subarray(Math.max(0, last + 1 - OVERLAP_BYTES), last + 1))
    }
    this.tail = at < bytes.length ? parseStep(bytes.toString('utf8', at)) : undefined
    this.ino = info.ino
    this.stamp = stamp
    this.generation++
    return true
  }

  /** Brings the steps up to date with the file; false when it is missing or unreadable (the steps are then empty). */
  readSync(): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      let info: Stats | undefined
      try {
        info = statSync(this.path, { throwIfNoEntry: false })
      } catch {
        info = undefined
      }
      if (!info?.isFile()) break
      const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`
      if (stamp === this.stamp) return true
      if (info.ino !== this.ino || info.size < this.offset) this.forget()
      const start = this.offset - this.overlap.length
      let bytes: Buffer
      try {
        bytes = readRangeSync(this.path, start, info.size - start)
      } catch {
        break
      }
      this.bytesRead += bytes.length
      if (this.commit(info, stamp, start, bytes)) return true
      // Rewritten in place or changed during the read: start over from a fresh stat.
      this.forget()
    }
    this.forget()
    return false
  }

  /**
   * Reads appended bytes without blocking the main process. Returns false when only `readSync` can decide: nothing
   * read yet (unless `cold`), another inode, a shorter file, a changed overlap or an error, all of which may need a
   * full read.
   */
  async refresh(cold = false): Promise<boolean> {
    if (this.ino === undefined && !cold) return false
    const generation = this.generation
    let info: Stats
    try {
      info = await stat(this.path)
    } catch {
      return false
    }
    // A synchronous read during the await is at least as recent as this one.
    if (generation !== this.generation) return true
    const stamp = `${info.ino}:${info.size}:${info.mtimeMs}`
    if (stamp === this.stamp) return true
    if (!info.isFile() || (this.ino !== undefined && info.ino !== this.ino) || info.size < this.offset) return false
    const start = this.offset - this.overlap.length
    let bytes: Buffer
    try {
      bytes = await readRange(this.path, start, info.size - start)
    } catch {
      return false
    }
    this.bytesRead += bytes.length
    if (generation !== this.generation) return true
    return this.commit(info, stamp, start, bytes)
  }
}

/**
 * The transcripts of one live Antigravity session, read incrementally. Compact steps are kept parsed (their long
 * fields are cut); `transcript_full.jsonl` is only indexed by step, and a step is read from disk when an analysis
 * needs its complete fields.
 */
export class TranscriptReader {
  private steps: TranscriptStep[] = []
  private truncated = false
  private ranges = new Map<number, [number, number]>()
  private compact: StepFile
  private full: StepFile

  constructor(readonly nativeId: string, paths: { compact: string; full: string }) {
    this.compact = new StepFile(paths.compact, {
      add: step => {
        this.steps.push(step)
        if (step.truncated_fields?.length) this.truncated = true
      },
      reset: () => {
        this.steps = []
        this.truncated = false
      }
    })
    this.full = new StepFile(paths.full, {
      add: (step, start, end) => { this.ranges.set(step.step_index, [start, end]) },
      reset: () => { this.ranges.clear() }
    })
  }

  get bytesRead(): number { return this.compact.bytesRead + this.full.bytesRead }

  /** Synchronous update, for the paths that must see the file as it is now (turn end, new prompt). */
  readSync(): void { this.compact.readSync() }

  /**
   * Asynchronous update for the poller. False when `readSync` must run instead (first read, rotation, truncation,
   * rewrite). The complete steps are indexed ahead when the compact file cuts any field.
   */
  async refresh(): Promise<boolean> {
    if (!await this.compact.refresh()) return false
    if (this.truncated || this.compact.tail?.truncated_fields?.length) await this.full.refresh(true)
    return true
  }

  /** The last step index + 1 (0 when there is no step), as of the last read. */
  nextStep(): number {
    const last = this.compact.tail ?? this.steps[this.steps.length - 1]
    return last ? last.step_index + 1 : 0
  }

  /** The steps as of the last read, without reading; `'unchanged'` when the file stamp is still `previousStamp`. */
  snapshot(previousStamp?: string): TranscriptSnapshot | 'unchanged' | undefined {
    const stamp = this.compact.stamp
    if (!stamp) return undefined
    if (previousStamp && stamp === previousStamp) return 'unchanged'
    const steps = this.compact.tail ? [...this.steps, this.compact.tail] : this.steps.slice()
    let read: Map<number, TranscriptStep | undefined> | undefined
    const readFullStep = (stepIndex: number): TranscriptStep | undefined => {
      // Like the former whole-file read, the full transcript is brought up to date once per snapshot, on first use.
      if (!read) {
        read = new Map()
        this.full.readSync()
      }
      if (!read.has(stepIndex)) read.set(stepIndex, this.fullStep(stepIndex))
      return read.get(stepIndex)
    }
    return { stamp, steps, readFullStep }
  }

  private fullStep(stepIndex: number): TranscriptStep | undefined {
    // The provisional last line comes after every committed one, and the last occurrence of a step wins.
    if (this.full.tail?.step_index === stepIndex) return this.full.tail
    const range = this.ranges.get(stepIndex)
    if (!range) return undefined
    try {
      const step = parseStep(readRangeSync(this.full.path, range[0], range[1] - range[0]).toString('utf8'))
      return step?.step_index === stepIndex ? step : undefined
    } catch {
      return undefined
    }
  }
}

export function transcriptReader(profileDir: string, nativeId: string): TranscriptReader | undefined {
  const paths = antigravityTranscriptPaths(profileDir, nativeId)
  return paths ? new TranscriptReader(nativeId, paths) : undefined
}

function parseArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed) return ''
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

export function parseToolCallArgs(args?: Record<string, unknown>): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    out[key] = parseArgValue(value)
  }
  return out
}

function cleanLabel(text: string, fallback: string): string {
  const single = text.replace(/[\r\n\t]+/g, ' ').replace(/\u2014/g, '-').trim()
  return (single || fallback).slice(0, 180)
}

function isServerRestartSystemMessage(step: TranscriptStep): boolean {
  return step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string' && step.content.includes(SERVER_RESTART_NOTICE)
}

/**
 * Finds the last step_index belonging to the foreground turn that just resolved.
 * Guards against the narrow race where a reactive SYSTEM_MESSAGE (and possibly a
 * reactive PLANNER_RESPONSE) landed on disk right as `session/prompt` returned.
 */
export function findForegroundBoundaryStep(steps: TranscriptStep[], turnStartStep: number, foregroundText: string): number {
  if (!steps.length) return turnStartStep - 1
  const tail = steps.filter(step => step.step_index >= turnStartStep)
  if (!tail.length) return steps[steps.length - 1].step_index
  const last = tail[tail.length - 1]
  // If a real SYSTEM_MESSAGE arrived right as the foreground prompt finished, leave it unsynced
  // so the reactive loop immediately sees reactiveRunning = true.
  if (last.type === 'SYSTEM_MESSAGE' && !isServerRestartSystemMessage(last)) {
    return last.step_index - 1
  }
  // Check whether a reactive wakeup already produced a PLANNER_RESPONSE after a SYSTEM_MESSAGE
  // whose text was never streamed during the foreground prompt.
  const normalizedForeground = foregroundText.trim()
  for (let i = tail.length - 1; i >= 0; i--) {
    const step = tail[i]
    if (step.type === 'SYSTEM_MESSAGE' && !isServerRestartSystemMessage(step)) {
      const after = tail.slice(i + 1)
      const firstReply = after.find(candidate => candidate.type === 'PLANNER_RESPONSE' && typeof candidate.content === 'string' && candidate.content.trim().length > 0)
      if (!after.length) return step.step_index - 1
      if (firstReply && (!normalizedForeground || !normalizedForeground.includes(firstReply.content!.trim().slice(0, 80)))) {
        return step.step_index - 1
      }
      break
    }
  }
  return last.step_index
}

function takeFirstToolCall(pending: TranscriptToolCall[], predicate: (call: TranscriptToolCall) => boolean): TranscriptToolCall | undefined {
  const index = pending.findIndex(predicate)
  if (index < 0) return undefined
  return pending.splice(index, 1)[0]
}

/**
 * Pairs a completed GENERIC step with its originating tool call from the current
 * PLANNER_RESPONSE batch. Parallel tool calls can finish out of order, so content
 * signatures disambiguate which call completed and which calls remain blocked.
 */
function consumeMatchingToolCall(pending: TranscriptToolCall[], content: string): TranscriptToolCall | undefined {
  if (!pending.length) return undefined
  if (pending.length === 1) return pending.shift()

  if (BG_TASK_RE.test(content)) {
    const desc = content.match(BG_DESC_RE)?.[1] ?? ''
    const preferSchedule = desc.startsWith('Timer:') || desc.startsWith('Cron:')
    return takeFirstToolCall(pending, call => call.name === (preferSchedule ? 'schedule' : 'run_command'))
      ?? takeFirstToolCall(pending, call => call.name === (preferSchedule ? 'run_command' : 'schedule'))
      ?? pending.shift()
  }
  if (SUBAGENT_CREATED_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'invoke_subagent') ?? pending.shift()
  if (SUBAGENT_MESSAGE_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'send_message') ?? pending.shift()
  if (TASK_CANCELLED_RE.test(content) || TASK_STATUS_DONE_RE.test(content) || NO_BG_TASKS_RE.test(content) || ACTIVE_BG_TASKS_HEADER_RE.test(content)) {
    return takeFirstToolCall(pending, call => call.name === 'manage_task') ?? pending.shift()
  }
  if (NO_ACTIVE_SUBAGENTS_RE.test(content) || ACTIVE_SUBAGENTS_HEADER_RE.test(content) || SUBAGENT_KILLED_RE.test(content)) {
    return takeFirstToolCall(pending, call => call.name === 'manage_subagents') ?? pending.shift()
  }
  if (CMD_EXITED_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'run_command') ?? pending.shift()
  if (READ_FILE_OUT_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'read_file' || call.name === 'view_file') ?? pending.shift()
  if (EDIT_FILE_OUT_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'edit_file' || call.name === 'replace_file_content' || call.name === 'multi_replace_file_content') ?? pending.shift()
  if (WRITE_FILE_OUT_RE.test(content)) return takeFirstToolCall(pending, call => call.name === 'write_file' || call.name === 'write_to_file') ?? pending.shift()
  if (FILE_ERROR_RE.test(content)) return takeFirstToolCall(pending, call => FILE_TOOLS.has(call.name)) ?? pending.shift()
  return pending.shift()
}

type InternalBackgroundTask = AntigravityBackgroundTask & { cancelOn?: string }

interface BackgroundCheckpoint {
  workerStartStep: number
  steps: TranscriptStep[]
  fullContentChecks: { stepIndex: number; content: string | undefined }[]
  tasks: Map<string, InternalBackgroundTask>
  knownSubagentLabels: Map<string, string>
  pendingToolCalls: TranscriptToolCall[]
  activeToolBatch?: { plannerStepIndex: number; lastStepIndex: number; createdAtMs?: number }
}

const bgCheckpoints = new WeakMap<TranscriptStep, BackgroundCheckpoint>()

/**
 * Analyzes Antigravity's native transcript from `workerStartStep` onward to track
 * live background commands, timers, crons, subagents, and whether a reactive
 * continuation is currently running beyond `foregroundEndStep`.
 */
export function analyzeAntigravityBackground(
  steps: TranscriptStep[],
  workerStartStep: number,
  foregroundEndStep: number,
  readFullStep?: (stepIndex: number) => TranscriptStep | undefined
): AntigravityBackgroundAnalysis {
  const firstStep = steps[0]
  const cached = firstStep ? bgCheckpoints.get(firstStep) : undefined
  let canResume = !!cached && cached.workerStartStep === workerStartStep && steps.length >= cached.steps.length
  if (canResume && cached) {
    for (let i = 0; i < cached.steps.length; i++) {
      if (steps[i] !== cached.steps[i]) {
        canResume = false
        break
      }
    }
  }
  if (canResume && cached) {
    for (const check of cached.fullContentChecks) {
      const full = readFullStep ? readFullStep(check.stepIndex) : undefined
      const content = typeof full?.content === 'string' ? full.content : undefined
      if (content !== check.content) {
        canResume = false
        break
      }
    }
  }

  const startIndex = canResume && cached ? cached.steps.length : 0
  const fullContentChecks = canResume && cached ? cached.fullContentChecks.slice() : []
  const tasks = canResume && cached
    ? new Map([...cached.tasks].map(([k, v]) => [k, { ...v }]))
    : new Map<string, InternalBackgroundTask>()
  const knownSubagentLabels = canResume && cached ? new Map(cached.knownSubagentLabels) : new Map<string, string>()
  let pendingToolCalls: TranscriptToolCall[] = canResume && cached ? cached.pendingToolCalls.slice() : []
  let activeToolBatch: { plannerStepIndex: number; lastStepIndex: number; createdAtMs?: number } | undefined = canResume && cached && cached.activeToolBatch
    ? { ...cached.activeToolBatch }
    : undefined

  const setTask = (id: string, label: string, timer: boolean, recurring: boolean, cancelOn?: string): void => {
    tasks.set(id, { id, label, kind: timer ? 'timer' : 'task', ...(recurring ? { recurring: true } : {}), ...(cancelOn ? { cancelOn } : {}) })
  }
  /** Forgets the tasks of these kinds, except the `live` ones. */
  const dropTasks = (kinds: readonly InternalBackgroundTask['kind'][], live?: ReadonlySet<string>): void => {
    for (const [id, entry] of tasks) if (kinds.includes(entry.kind) && !live?.has(id)) tasks.delete(id)
  }
  /**
   * Applies the answer of a `list` action: the entries it lists (`listItem` keeps an active one and returns its id)
   * are the only live tasks of these kinds. A truncated list that cannot be parsed keeps the existing state.
   */
  const reconcileList = (content: string, none: RegExp, list: RegExp, kinds: readonly InternalBackgroundTask['kind'][], listItem: (item: any) => string | undefined): void => {
    if (none.test(content)) return dropTasks(kinds)
    const match = content.match(list)
    if (!match) return
    let listed: unknown
    try {
      listed = JSON.parse(match[2])
    } catch {
      return
    }
    if (!Array.isArray(listed)) return
    const live = new Set<string>()
    for (const item of listed) {
      const id = listItem(item)
      if (id) live.add(id)
    }
    dropTasks(kinds, live)
  }
  const stepTime = (step: TranscriptStep): number => typeof step.created_at === 'string' ? Date.parse(step.created_at) : Number.NaN

  const fullContentOf = (step: TranscriptStep, fallback: string): string => {
    if (!Array.isArray(step.truncated_fields) || !step.truncated_fields.includes('content')) {
      return fallback
    }
    const full = readFullStep ? readFullStep(step.step_index) : undefined
    const resolved = typeof full?.content === 'string' ? full.content : undefined
    fullContentChecks.push({ stepIndex: step.step_index, content: resolved })
    return resolved ?? fallback
  }

  for (let idx = startIndex; idx < steps.length; idx++) {
    const step = steps[idx]
    if (step.step_index < workerStartStep) continue
    const content = typeof step.content === 'string' ? step.content : ''

    if (step.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : []
      pendingToolCalls = toolCalls.slice()
      if (toolCalls.length > 0 && step.status !== 'RUNNING' && step.status !== 'ERROR') {
        const parsedAt = stepTime(step)
        activeToolBatch = {
          plannerStepIndex: step.step_index,
          lastStepIndex: step.step_index,
          ...(Number.isFinite(parsedAt) ? { createdAtMs: parsedAt } : {})
        }
      } else {
        activeToolBatch = undefined
      }
      continue
    }

    if (step.type === 'USER_INPUT') {
      pendingToolCalls = []
      activeToolBatch = undefined
      for (const [id, entry] of tasks) {
        if (entry.cancelOn === 'any') tasks.delete(id)
      }
      continue
    }

    if (step.type === 'GENERIC') {
      const call = consumeMatchingToolCall(pendingToolCalls, content)
      if (activeToolBatch) {
        if (pendingToolCalls.length > 0) {
          const parsedAt = stepTime(step)
          activeToolBatch.lastStepIndex = step.step_index
          if (Number.isFinite(parsedAt)) activeToolBatch.createdAtMs = parsedAt
        } else {
          activeToolBatch = undefined
        }
      }
      const args = parseToolCallArgs(call?.args)

      // 1. Background run_command or schedule timer/cron
      const bgMatch = content.match(BG_TASK_RE)
      if (bgMatch) {
        const taskId = bgMatch[1]
        const descMatch = content.match(BG_DESC_RE)
        const isTimer = call?.name === 'schedule' || !!descMatch?.[1]?.startsWith('Timer:') || !!descMatch?.[1]?.startsWith('Cron:')
        const recurring = (call?.name === 'schedule' && typeof args.CronExpression === 'string' && args.CronExpression.length > 0)
          || !!descMatch?.[1]?.startsWith('Cron:')
        const fallback = call?.name === 'schedule'
          ? (typeof args.Prompt === 'string' ? args.Prompt : 'Scheduled task')
          : (typeof args.toolSummary === 'string' ? args.toolSummary : typeof args.CommandLine === 'string' ? args.CommandLine : 'Background task')
        const label = cleanLabel(descMatch?.[1] ?? fallback, 'Background task')
        const rawCondition = call?.name === 'schedule' && typeof args.TimerCondition === 'string'
          ? args.TimerCondition.trim()
          : ''
        const cancelOn = rawCondition && rawCondition.toLowerCase() !== 'never'
          ? (rawCondition.toLowerCase() === 'any' ? 'any' : rawCondition)
          : undefined
        setTask(taskId, label, isTimer, recurring, cancelOn)
        continue
      }

      // 2. Subagent launched via invoke_subagent
      const subMatch = content.match(SUBAGENT_CREATED_RE)
      if (subMatch) {
        const subId = subMatch[1]
        const role = typeof args.Role === 'string' && args.Role.trim() ? args.Role.trim() : 'Subagent'
        const label = cleanLabel(role, 'Subagent')
        knownSubagentLabels.set(subId, label)
        tasks.set(subId, { id: subId, label, kind: 'subagent' })
        continue
      }

      // 3. Message sent to an existing subagent reactivates it
      const msgMatch = content.match(SUBAGENT_MESSAGE_RE)
      if (msgMatch && call?.name === 'send_message' && step.status !== 'ERROR') {
        const subId = msgMatch[1]
        const label = knownSubagentLabels.get(subId) ?? 'Subagent'
        tasks.set(subId, { id: subId, label, kind: 'subagent' })
        continue
      }

      // 4. Task cancelled via manage_task(kill), completed via manage_task(status), or reconciled via manage_task(list)
      const cancelMatch = content.match(TASK_CANCELLED_RE)
      if (cancelMatch) {
        tasks.delete(cancelMatch[1])
        continue
      }
      const doneStatusMatch = content.match(TASK_STATUS_DONE_RE)
      if (doneStatusMatch) {
        tasks.delete(doneStatusMatch[1])
        continue
      }
      if (call?.name === 'manage_task' && step.status !== 'ERROR' && args.Action === 'list') {
        reconcileList(fullContentOf(step, content), NO_BG_TASKS_RE, ACTIVE_BG_TASKS_LIST_RE, ['task', 'timer'], (item: { taskId?: string; toolName?: string; toolSummary?: string; description?: string }) => {
          if (typeof item?.taskId !== 'string' || !item.taskId) return undefined
          const prev = tasks.get(item.taskId)
          const desc = typeof item.description === 'string' ? item.description : ''
          const summary = typeof item.toolSummary === 'string' ? item.toolSummary : ''
          const isTimer = item.toolName === 'schedule' || desc.startsWith('Timer:') || desc.startsWith('Cron:') || prev?.kind === 'timer'
          const recurring = prev?.recurring === true || desc.startsWith('Cron:') || /^cron\b/i.test(summary)
          setTask(item.taskId, cleanLabel(desc || summary || prev?.label || 'Background task', 'Background task'), isTimer, recurring, prev?.cancelOn)
          return item.taskId
        })
        continue
      }

      // 5. Subagents killed or listed via manage_subagents
      if (call?.name === 'manage_subagents' && step.status !== 'ERROR') {
        const action = typeof args.Action === 'string' ? args.Action : ''
        if (action === 'kill_all') {
          dropTasks(['subagent'])
        } else if (action === 'kill' && Array.isArray(args.ConversationIds)) {
          for (const id of args.ConversationIds) if (typeof id === 'string') tasks.delete(id)
        } else if (action === 'list') {
          reconcileList(fullContentOf(step, content), NO_ACTIVE_SUBAGENTS_RE, ACTIVE_SUBAGENTS_LIST_RE, ['subagent'], (item: { conversationId?: string; role?: string; state?: string }) => {
            if (typeof item?.conversationId !== 'string') return undefined
            const label = cleanLabel(typeof item.role === 'string' ? item.role : knownSubagentLabels.get(item.conversationId) ?? 'Subagent', 'Subagent')
            knownSubagentLabels.set(item.conversationId, label)
            if (typeof item.state === 'string' && INACTIVE_SUBAGENT_STATE_RE.test(item.state.trim())) return undefined
            tasks.set(item.conversationId, { id: item.conversationId, label, kind: 'subagent' })
            return item.conversationId
          })
        }
      }
      continue
    }

    if (step.type === 'SYSTEM_MESSAGE') {
      if (isServerRestartSystemMessage(step)) {
        tasks.clear()
        pendingToolCalls = []
        activeToolBatch = undefined
        continue
      }
      const sender = content.match(SYS_SENDER_RE)?.[1]
      const idleSubagentId = sender === 'system' ? content.match(SUBAGENT_IDLE_RE)?.[1] : undefined
      if (idleSubagentId) {
        tasks.delete(idleSubagentId)
      } else if (sender && tasks.has(sender)) {
        const existing = tasks.get(sender)!
        if (!existing.recurring || content.includes('finished with result:')) {
          tasks.delete(sender)
        }
      }
      // Timers created with TimerCondition are cancelled silently by Antigravity on a matching message.
      for (const [id, entry] of tasks) {
        if (!entry.cancelOn) continue
        const matchesSender = !!sender && (
          entry.cancelOn === sender
          || (!entry.cancelOn.includes('/') && sender.endsWith(`/${entry.cancelOn}`))
        )
        const matchesIdleSub = !!idleSubagentId && entry.cancelOn === idleSubagentId
        if (entry.cancelOn === 'any' || matchesSender || matchesIdleSub) {
          tasks.delete(id)
        }
      }
    }
  }

  if (firstStep && steps.length > 0) {
    bgCheckpoints.set(firstStep, {
      workerStartStep,
      steps: steps.slice(),
      fullContentChecks,
      tasks: new Map([...tasks].map(([k, v]) => [k, { ...v }])),
      knownSubagentLabels: new Map(knownSubagentLabels),
      pendingToolCalls: pendingToolCalls.slice(),
      activeToolBatch: activeToolBatch ? { ...activeToolBatch } : undefined
    })
  }

  // Determine whether a reactive continuation beyond foregroundEndStep is currently executing.
  let reactiveRunning = false
  let awaitingToolStep: AwaitingToolStep | undefined
  let lastMeaningful: TranscriptStep | undefined
  for (let i = steps.length - 1; i >= 0; i--) {
    const candidate = steps[i]
    if (candidate.step_index <= foregroundEndStep) break
    if (candidate.type === 'CHECKPOINT') continue
    lastMeaningful = candidate
    break
  }
  if (lastMeaningful) {
    if (lastMeaningful.type === 'SYSTEM_MESSAGE') {
      reactiveRunning = !isServerRestartSystemMessage(lastMeaningful)
    } else if (lastMeaningful.type === 'GENERIC') {
      reactiveRunning = true
    } else if (lastMeaningful.type === 'USER_INPUT') {
      reactiveRunning = typeof lastMeaningful.content === 'string' && SILENT_REATTACH_USER_RE.test(lastMeaningful.content.trim())
    } else if (lastMeaningful.type === 'PLANNER_RESPONSE') {
      const toolCalls = Array.isArray(lastMeaningful.tool_calls) ? lastMeaningful.tool_calls : []
      const hasTools = toolCalls.length > 0
      reactiveRunning = lastMeaningful.status === 'RUNNING' || (hasTools && lastMeaningful.status !== 'ERROR')
    }
  }

  if (reactiveRunning && activeToolBatch && activeToolBatch.plannerStepIndex > foregroundEndStep && pendingToolCalls.length > 0) {
    awaitingToolStep = {
      stepIndex: activeToolBatch.lastStepIndex,
      toolNames: pendingToolCalls.map(call => call.name),
      ...(activeToolBatch.createdAtMs !== undefined ? { createdAtMs: activeToolBatch.createdAtMs } : {})
    }
  }

  const publicTasks: AntigravityBackgroundTask[] = [...tasks.values()].map(({ cancelOn: _cancelOn, ...task }) => task)
  return { tasks: publicTasks, reactiveRunning, ...(awaitingToolStep ? { awaitingToolStep } : {}) }
}

function formatReactiveToolName(call: TranscriptToolCall, args: Record<string, unknown>): string {
  if (call.name === 'run_command') {
    const summary = typeof args.toolSummary === 'string' ? args.toolSummary.trim() : ''
    const cmd = typeof args.CommandLine === 'string' ? args.CommandLine.trim() : ''
    return (summary || cmd || 'run_command').slice(0, 180)
  }
  if (call.name === 'invoke_subagent') {
    const role = typeof args.Role === 'string' ? args.Role.trim() : ''
    return role ? `Subagent · ${role}`.slice(0, 180) : 'Run invoke_subagent'
  }
  return `Run ${call.name}`.slice(0, 180)
}

function reactiveToolKind(name: string): string | undefined {
  if (name === 'run_command') return 'execute'
  if (name === 'read_file') return 'read'
  if (name === 'write_file' || name === 'edit_file') return 'edit'
  if (name === 'search_web') return 'search'
  return undefined
}

export interface ReactivePatchesResult {
  patches: ItemPatch[]
  finalText?: string
  isError: boolean
  lastStepIndex: number
  hasMeaningfulItems: boolean
}

/** Sums per-step token counters from completed `PLANNER_RESPONSE` steps in `(fromExclusive, toInclusive]`. */
export function transcriptStepsTokens(
  steps: readonly TranscriptStep[],
  fromExclusive: number,
  toInclusive: number | undefined,
  model: string
): TokenUsage | undefined {
  const samples: TokenUsage[] = []
  for (const step of steps) {
    if (step.step_index <= fromExclusive) continue
    if (toInclusive !== undefined && step.step_index > toInclusive) break
    if (step.type !== 'PLANNER_RESPONSE' || step.status === 'RUNNING') continue
    const usage = antigravityTranscriptTokens(step, model)
    if (usage) samples.push(usage)
  }
  const combined = sumTokens(samples)
  return combined && combined.total > 0 ? { ...combined, partial: true } : undefined
}

/**
 * Converts newly completed reactive steps (strictly after `fromStepExclusive`)
 * into idempotent Apex journal ItemPatches.
 */
export function reactivePatchesFromTranscript(
  steps: TranscriptStep[],
  fromStepExclusive: number,
  nativeId: string,
  model: string,
  readFullStep: (stepIndex: number) => TranscriptStep | undefined,
  pendingToolIds: string[]
): ReactivePatchesResult {
  const patches: ItemPatch[] = []
  let finalText: string | undefined
  let isError = false
  let lastStepIndex = fromStepExclusive
  let hasMeaningfulItems = false

  for (const compact of steps) {
    if (compact.step_index <= fromStepExclusive) continue
    if (compact.type === 'USER_INPUT' || compact.type === 'CHECKPOINT' || compact.type === 'SYSTEM_MESSAGE') {
      lastStepIndex = compact.step_index
      continue
    }
    const step = Array.isArray(compact.truncated_fields) && compact.truncated_fields.length
      ? readFullStep(compact.step_index) ?? compact
      : compact

    if (step.type === 'PLANNER_RESPONSE') {
      // Wait for an in-progress PLANNER_RESPONSE to finish before advancing past it,
      // unless it already contains tool_calls or text we want to stream.
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : []
      const hasTools = toolCalls.length > 0
      const thinking = typeof step.thinking === 'string' ? step.thinking.trim() : ''
      const text = typeof step.content === 'string' ? step.content : ''
      if (thinking) {
        patches.push({ id: `ag:${nativeId}:${step.step_index}:thought`, kind: 'thinking', text: thinking })
        hasMeaningfulItems = true
      }
      if (text) {
        const phase = hasTools || step.status === 'RUNNING' ? 'progress' : 'final'
        patches.push({ id: `ag:${nativeId}:${step.step_index}:text`, kind: 'text', text, phase, model })
        if (phase === 'final') finalText = text
        hasMeaningfulItems = true
      }
      if (hasTools) {
        pendingToolIds.length = 0
        toolCalls.forEach((call, index) => {
          const toolId = `ag:${nativeId}:${step.step_index}:tool:${index}`
          const args = parseToolCallArgs(call.args)
          const location = typeof args.Path === 'string' ? args.Path : undefined
          patches.push({
            id: toolId,
            kind: 'tool',
            name: formatReactiveToolName(call, args),
            ...(reactiveToolKind(call.name) ? { toolKind: reactiveToolKind(call.name) } : {}),
            ...(location ? { location } : {}),
            input: hideVaultPassword(args),
            done: false,
            isError: false
          })
          pendingToolIds.push(toolId)
          hasMeaningfulItems = true
        })
      }
      if (step.status === 'ERROR') isError = true
      if (step.status !== 'RUNNING') {
        const usage = antigravityTranscriptTokens(step, model)
        if (usage) patches.push({ id: `usage:ag:${nativeId}:${step.step_index}`, kind: 'usage', usage: { ...usage, partial: true } })
        lastStepIndex = step.step_index
      }
      continue
    }

    if (step.type === 'GENERIC') {
      const toolId = pendingToolIds.shift()
      const output = typeof step.content === 'string' ? step.content.slice(0, 24_000) : undefined
      if (toolId) {
        patches.push({
          id: toolId,
          result: output,
          done: true,
          isError: step.status === 'ERROR'
        })
        hasMeaningfulItems = true
      }
      lastStepIndex = step.step_index
    }
  }

  return { patches, finalText, isError, lastStepIndex, hasMeaningfulItems }
}

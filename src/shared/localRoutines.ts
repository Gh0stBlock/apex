// Routines Apex runs itself: a prompt sent to an existing conversation at set times. Pure rules, no I/O.
import type {Item} from './types'

export const MAX_ROUTINES = 50
export const MAX_ROUTINE_PROMPT = 8000
export const MAX_ROUTINE_RUNS = 7
/** A due routine still not sent after this long needs the user. */
export const ROUTINE_LATE_MS = 60 * 60_000
/** A run still open after this long needs the user too. */
export const ROUTINE_LONG_MS = 6 * ROUTINE_LATE_MS
/** Every run is a model turn: at most one every 15 minutes. */
const MIN_INTERVAL_MIN = 15

/** `sending` and `running` are open; `ok` and `ko` are final, except a `ko` without verdict, which a late reply can still correct. */
export interface RoutineRun {
  slot: number
  /** Unique per run, repeated in the prompt and in the expected last line, so no other reply can close it. */
  code: string
  state: 'sending' | 'running' | 'ok' | 'ko'
  at: number
  endedAt?: number
  note?: string
  noVerdict?: boolean
  /** The interrupted turn was already continued once through Recovery. */
  resumed?: boolean
}

export interface LocalRoutine {
  id: string
  name: string
  targetId: string
  prompt: string
  /** `minute hour * * weekday`, in the Mac's local time. Either this or `at`. */
  cron?: string
  /** One run at this instant. */
  at?: number
  until?: number
  enabled: boolean
  /** Slots up to this instant are handled. Set to now on creation, on switching on and on a schedule change. 0: not armed yet. */
  after: number
  /** Permission rank of who set it. A conversation given looser permissions since then is not driven until the user switches it back on. */
  rank: number
  runs: RoutineRun[]
}

/** `unsure`: one run ended without its last line. Two in a row are `bad`. */
export type RoutineHealth = 'ok' | 'bad' | 'unsure' | 'running' | 'waiting' | 'new' | 'off'
/** What the interface shows. The prompt stays in the main process. */
export interface RoutineView {
  id: string
  name: string
  targetId: string
  cron?: string
  at?: number
  enabled: boolean
  health: RoutineHealth
  next?: number
  /** Why it needs a look, or why it is waiting. */
  note?: string
  runs: Pick<RoutineRun, 'slot' | 'state' | 'at' | 'endedAt' | 'note' | 'noVerdict' | 'resumed'>[]
}
/** A conversation relaunched at each opening, with how the last opening went. */
export interface LaunchView {id: string; title: string; at?: number; health: 'ok' | 'bad' | 'new'; note?: string}
/** A launchd job of the user. Read only: Apex never starts or stops it. */
export interface ServiceView {label: string; when: string; health: 'ok' | 'bad' | 'running' | 'new' | 'off'; note?: string}
/** The user's words for what starts outside Apex, from `services.json`. With `when`, it runs where this Mac cannot see it (a server, a system service). */
export interface ServiceName {label: string; name: string; when?: string}
export function savedServices(value: unknown): ServiceName[] {
  const text = (item: unknown, max: number): item is string => typeof item === 'string' && !!item.trim() && item.length <= max
  const rows = (value as {services?: unknown} | undefined)?.services
  return (Array.isArray(rows) ? rows as (Partial<ServiceName> | undefined)[] : []).slice(0, 100).flatMap(row =>
    text(row?.label, 200) && text(row.name, 120) ? [{label: row.label, name: row.name, ...(text(row.when, 120) ? {when: row.when} : {})}] : [])
}
export interface RoutinesView {routines: RoutineView[]; launch: LaunchView[]; names?: ServiceName[]; problem?: string}
export const EMPTY_ROUTINES: RoutinesView = {routines: [], launch: []}

export function routinesNeedingUser(view: RoutinesView | undefined): number {
  return (view?.routines.filter(item => item.health === 'bad').length ?? 0) + (view?.launch.filter(item => item.health === 'bad').length ?? 0) + (view?.problem ? 1 : 0)
}

interface Schedule {minutes: number[]; hours: number[]; weekdays: number[]}

function field(text: string, min: number, max: number): number[] | undefined {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part)
    if (!match) return undefined
    const step = match[3] === undefined ? 1 : Number(match[3])
    const from = match[1] === undefined ? min : Number(match[1])
    const to = match[1] === undefined ? max : match[2] !== undefined ? Number(match[2]) : match[3] !== undefined ? max : from
    if (!step || from < min || to > max || from > to) return undefined
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return [...values].sort((a, b) => a - b)
}

/** Minute, hour and weekday only: a day of the month or a month is refused rather than guessed. */
export function parseSchedule(cron: string): Schedule {
  const parts = typeof cron === 'string' ? cron.trim().split(/\s+/) : []
  if (parts.length !== 5) throw new Error('Horaire invalide : utilise 5 champs, par exemple « 30 16 * * * ».')
  if (parts[2] !== '*' || parts[3] !== '*') throw new Error('Horaire invalide : seuls les minutes, les heures et les jours de semaine sont gérés. Utilise « until » pour une date de fin.')
  const minutes = field(parts[0], 0, 59), hours = field(parts[1], 0, 23), weekdays = field(parts[4], 0, 7)
  if (!minutes || !hours || !weekdays) throw new Error('Horaire invalide.')
  const gaps = minutes.map((minute, index) => (minutes[index + 1] ?? minutes[0] + 60) - minute)
  if (Math.min(...gaps) < MIN_INTERVAL_MIN) throw new Error(`Une routine tourne au plus toutes les ${MIN_INTERVAL_MIN} minutes.`)
  return {minutes, hours, weekdays: [...new Set(weekdays.map(day => day % 7))].sort((a, b) => a - b)}
}

/**
 * The slots of one local calendar day. Each is built from its wall-clock time, so on the day clocks go forward a
 * 02:40 routine runs once at 03:40, and on the day they go back it runs once, not twice.
 */
function daySlots(schedule: Schedule, day: Date, offset: number): number[] {
  const date = new Date(day.getFullYear(), day.getMonth(), day.getDate() + offset)
  if (!schedule.weekdays.includes(date.getDay())) return []
  return schedule.hours.flatMap(hour => schedule.minutes.map(minute => new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour, minute).getTime()))
}

/** The latest slot due and not handled yet: after a sleep or a restart, older ones are dropped. */
export function dueSlot(routine: LocalRoutine, now: number): number | undefined {
  if (routine.at !== undefined) return routine.at <= now && routine.at > routine.after ? routine.at : undefined
  if (!routine.cron) return undefined
  const schedule = parseSchedule(routine.cron), day = new Date(now), limit = Math.min(now, routine.until ?? now)
  for (let offset = 0; offset >= -8; offset--) {
    const slots = daySlots(schedule, day, offset).filter(slot => slot <= limit)
    if (slots.length) {const latest = Math.max(...slots); return latest > routine.after ? latest : undefined}
  }
  return undefined
}

export function nextSlot(routine: Pick<LocalRoutine, 'cron' | 'at' | 'until' | 'after'>, now: number): number | undefined {
  if (routine.at !== undefined) return routine.at > Math.max(now, routine.after) ? routine.at : undefined
  if (!routine.cron) return undefined
  const schedule = parseSchedule(routine.cron), day = new Date(now)
  for (let offset = 0; offset <= 8; offset++) {
    const slots = daySlots(schedule, day, offset).filter(slot => slot > now)
    if (slots.length) {const next = Math.min(...slots); return routine.until !== undefined && next > routine.until ? undefined : next}
  }
  return undefined
}

const two = (value: number) => String(value).padStart(2, '0')
/** « Toutes les 4 h à :10 », « mar., ven. à 14:00 ». Anything less regular shows the raw expression. */
export function scheduleText(routine: Pick<LocalRoutine, 'cron' | 'at'>, english: boolean): string {
  if (routine.at !== undefined) return english ? 'Once' : 'Une fois'
  let schedule: Schedule
  try {schedule = parseSchedule(routine.cron ?? '')} catch {return routine.cron ?? ''}
  const {minutes, hours, weekdays} = schedule
  const daily = weekdays.length === 7
  const label = (day: number) => new Intl.DateTimeFormat(english ? 'en-GB' : 'fr-FR', {weekday: 'short'}).format(new Date(2026, 0, 4 + day))
  const step = hours.length > 1 ? hours[1] - hours[0] : 0
  if (daily && minutes.length === 1 && hours.length > 4 && hours[0] === 0 && 24 % step === 0 && hours.length === 24 / step)
    return step === 1 ? (english ? `Every hour at :${two(minutes[0])}` : `Toutes les heures à :${two(minutes[0])}`) : english ? `Every ${step} h at :${two(minutes[0])}` : `Toutes les ${step} h à :${two(minutes[0])}`
  if (minutes.length * hours.length > 4) return routine.cron!
  const times = hours.flatMap(hour => minutes.map(minute => `${two(hour)}:${two(minute)}`)).join(', ')
  const days = daily ? (english ? 'Every day' : 'Tous les jours') : weekdays.map(label).join(', ')
  return english ? `${days} at ${times}` : `${days} à ${times}`
}

export const routineOpen = (run: Pick<RoutineRun, 'state'> | undefined): boolean => run?.state === 'sending' || run?.state === 'running'

/** The text sent to the conversation. The due time is stated because a run can be a late catch-up. */
export function routinePrompt(routine: LocalRoutine, run: RoutineRun, english: boolean): string {
  const time = (at: number) => new Intl.DateTimeFormat(english ? 'en-GB' : 'fr-FR', {dateStyle: 'short', timeStyle: 'short'}).format(new Date(at))
  return english
    ? `[Apex routine: ${routine.name}]\nDue ${time(run.slot)}, sent ${time(run.at)}.\n\n${routine.prompt}\n\nEnd your reply with one line on its own: "ROUTINE OK ${run.code}", or "ROUTINE KO ${run.code}: short reason" only if you could not do this work. A bad finding you handled is still OK. Apex sends the next run itself: create no timer for it.`
    : `[Routine Apex : ${routine.name}]\nPrévue le ${time(run.slot)}, envoyée le ${time(run.at)}.\n\n${routine.prompt}\n\nTermine ta réponse par une ligne seule : « ROUTINE OK ${run.code} », ou « ROUTINE KO ${run.code} : raison courte » seulement si tu n’as pas pu faire ce travail. Un mauvais constat bien traité reste OK. Apex envoie lui-même le prochain passage : ne crée aucun minuteur pour ça.`
}

/** The verdict this run asked for, from the assistant's own replies only. The last one wins. */
export function routineVerdict(items: readonly Item[], code: string): {ok: boolean; note?: string} | undefined {
  // At the start of a line: a sentence that only quotes the expected line is not a verdict.
  const pattern = new RegExp(`^[\\s>*_\`"'«“-]*ROUTINE\\s+(OK|KO)\\s+${code}\\b[^\\S\\n]*[*_\`»"]*[^\\S\\n]*:?[^\\S\\n]*([^\\n]*)`, 'gm')
  let verdict: {ok: boolean; note?: string} | undefined
  for (const item of items) {
    if (item.kind !== 'text') continue
    for (const match of item.text.matchAll(pattern)) {
      const note = match[2].replace(/[*_`»"]+$/, '').replace(/\u2014/g, '-').trim().slice(0, 200)
      verdict = {ok: match[1] === 'OK', ...(match[1] === 'KO' && note ? {note} : {})}
    }
  }
  return verdict
}

/** A reply without the receipt Apex asked for, once Apex has read it. A failed run, or a line that says more, stays. */
export function withoutRoutineReceipt(text: string): string {
  return text.replace(/(?:^|\n)[\s>*_`"'«“-]*ROUTINE\s+OK\s+[a-f0-9]{6}[\s*_`"'»”.]*$/, '')
}

const instant = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 8.64e15
const words = (value: unknown, max: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= max
const CODE = /^[a-f0-9]{6}$/

/** A saved routine, or undefined when it cannot be trusted. */
export function savedRoutine(value: unknown): LocalRoutine | undefined {
  const raw = value as LocalRoutine
  if (!raw || typeof raw !== 'object' || !words(raw.id, 64) || !words(raw.name, 100) || !words(raw.targetId, 256) || !words(raw.prompt, MAX_ROUTINE_PROMPT)) return undefined
  if (typeof raw.enabled !== 'boolean' || !instant(raw.after) || !Number.isInteger(raw.rank) || (raw.cron === undefined) === (raw.at === undefined)) return undefined
  if (raw.at !== undefined && !instant(raw.at)) return undefined
  if (raw.until !== undefined && !instant(raw.until)) return undefined
  if (raw.cron !== undefined) try {parseSchedule(raw.cron)} catch {return undefined}
  const runs = (Array.isArray(raw.runs) ? raw.runs : []).filter(run => run && instant(run.slot) && instant(run.at) && typeof run.code === 'string' && CODE.test(run.code) && ['sending', 'running', 'ok', 'ko'].includes(run.state))
    .slice(-MAX_ROUTINE_RUNS).map(run => ({slot: run.slot, code: run.code, state: run.state, at: run.at, ...(instant(run.endedAt) ? {endedAt: run.endedAt} : {}),
      ...(typeof run.note === 'string' ? {note: run.note.slice(0, 200)} : {}), ...(run.noVerdict === true ? {noVerdict: true} : {}), ...(run.resumed === true ? {resumed: true} : {})}))
  return {id: raw.id, name: raw.name, targetId: raw.targetId, prompt: raw.prompt, ...(raw.cron !== undefined ? {cron: raw.cron} : {at: raw.at}),
    ...(raw.until !== undefined ? {until: raw.until} : {}), enabled: raw.enabled, after: raw.after, rank: raw.rank, runs}
}

/** `waiting`: since when the due slot could not be sent. */
export function routineHealth(routine: LocalRoutine, now: number, waiting?: {since: number; queued?: boolean; refused?: boolean}): RoutineHealth {
  if (!routine.enabled) return 'off'
  const run = routine.runs.at(-1)
  if (run && routineOpen(run)) return now - run.at >= ROUTINE_LONG_MS ? 'bad' : 'running'
  if (waiting) return waiting.refused || (!waiting.queued && now - waiting.since >= ROUTINE_LATE_MS) ? 'bad' : 'waiting'
  if (run?.state === 'ko') return run.noVerdict && !routine.runs.at(-2)?.noVerdict ? 'unsure' : 'bad'
  if (nextSlot(routine, now) === undefined) return 'off'
  return run ? 'ok' : 'new'
}

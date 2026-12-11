import type {RecurringTask} from './types'

export type RoutineFrequency = 'hourly' | 'daily' | 'weekdays' | 'weekly'
export interface RoutineConnector {id: string; name: string; url: string; serverName: string}
export interface RoutineCreateOptions {environmentId: string; connectors: RoutineConnector[]; connectorError?: string}
export interface RoutineCreateInput {
  requestId: string
  accountId: string
  name: string
  prompt: string
  frequency: RoutineFrequency
  time: string
  weekday: number
  timezone: string
  repositories: string
  environmentId: string
  model: string
  connectorIds: string[]
  enabled: boolean
}
export interface RoutineCreateResult {routine: RecurringTask; url: string; timezone: string}
export type RoutineCreateResponse = {created: true; result: RoutineCreateResult} | {created: false; uncertain: true; message: string}

function offsetMinutes(timezone: string, now: Date): number {
  const part = new Intl.DateTimeFormat('en', {timeZone: timezone,timeZoneName:'shortOffset'}).formatToParts(now).find((part) => part.type === 'timeZoneName')?.value
  if (part === 'GMT' || part === 'UTC') return 0
  const match = part?.match(/^GMT([+-])(\d{1,2})(?::(\d{2}))?$/)
  if (!match) throw new Error('Fuseau horaire invalide')
  return (Number(match[2]) * 60 + Number(match[3] ?? 0)) * (match[1] === '-' ? -1 : 1)
}

/** The current official routine API takes fixed UTC cron expressions. */
export function routineCron(input: Pick<RoutineCreateInput, 'frequency' | 'time' | 'weekday' | 'timezone'>, now = new Date()): string {
  if (typeof input.timezone !== 'string' || !input.timezone || input.timezone.length > 100) throw new Error('Fuseau horaire invalide')
  if (!['hourly','daily','weekdays','weekly'].includes(input.frequency) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time)) throw new Error('Programmation invalide')
  if (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6) throw new Error('Jour invalide')
  const offset = offsetMinutes(input.timezone, now)
  const [hour, minute] = input.time.split(':').map(Number)
  const utcMinutes = hour * 60 + minute - offset
  const dayShift = Math.floor(utcMinutes / 1440)
  const normalized = ((utcMinutes % 1440) + 1440) % 1440
  const utcHour = Math.floor(normalized / 60), utcMinute = normalized % 60
  const days = (values: number[]) => values.map((day) => ((day + dayShift) % 7 + 7) % 7).sort((a,b) => a-b).join(',')
  if (input.frequency === 'hourly') return `${utcMinute} * * * *`
  if (input.frequency === 'weekdays') return `${utcMinute} ${utcHour} * * ${days([1,2,3,4,5])}`
  if (input.frequency === 'weekly') return `${utcMinute} ${utcHour} * * ${days([input.weekday])}`
  return `${utcMinute} ${utcHour} * * *`
}

export function routineRepositories(value: unknown): string[] {
  if (typeof value !== 'string' || value.length > 1500) throw new Error('Dépôts GitHub invalides')
  const repositories = [...new Set(value.split(/[\s,]+/).filter(Boolean).map((repository) => repository.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '')))]
  if (repositories.length > 5 || repositories.some((repository) => !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository) || repository.endsWith('/..') || repository.endsWith('/.'))) throw new Error('Utilise le format organisation/dépôt, cinq dépôts maximum')
  return repositories.map((repository) => `https://github.com/${repository}`)
}

export function validateRoutine(input: RoutineCreateInput): void {
  if (!input || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(input.requestId)) throw new Error('Identifiant de création invalide')
  if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 100) throw new Error('Donne un nom de 100 caractères maximum')
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 20000) throw new Error('Donne des instructions de 20 000 caractères maximum')
  if (typeof input.accountId !== 'string' || !input.accountId || !/^env_[a-zA-Z0-9]+$/.test(input.environmentId) || typeof input.model !== 'string' || !/^[\w.\-[\]]{1,100}$/.test(input.model)) throw new Error('Compte, environnement ou modèle invalide')
  if (typeof input.enabled !== 'boolean' || !Array.isArray(input.connectorIds) || input.connectorIds.length > 30 || input.connectorIds.some((id) => typeof id !== 'string')) throw new Error('Configuration de routine invalide')
  routineCron(input)
  routineRepositories(input.repositories)
}

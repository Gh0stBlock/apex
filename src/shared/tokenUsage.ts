export interface TokenCounts {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  total: number
}
export interface TokenUsage extends TokenCounts {
  /** Native reported model identities. An absent breakdown is not inferred from today's selection. */
  byModel?: Record<string, TokenCounts>
  partial?: boolean
  includesSubagents?: boolean
}

export const zeroTokens = (): TokenUsage => ({input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0})
const counter = (value: unknown): number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
const KEYS=['input','output','cacheRead','cacheWrite','total'] as const

export function tokenWithModel(usage:TokenUsage,model:unknown):TokenUsage {
  if(typeof model!=='string' || !model || model.length>160)return usage
  return {...usage,byModel:{[model]:{input:usage.input,output:usage.output,cacheRead:usage.cacheRead,cacheWrite:usage.cacheWrite,total:usage.total}}}
}

export function sumTokens(values: TokenUsage[]): TokenUsage | undefined {
  if (!values.length) return undefined
  const sum = zeroTokens()
  for (const value of values) {
    sum.input += value.input; sum.output += value.output
    sum.cacheRead += value.cacheRead; sum.cacheWrite += value.cacheWrite; sum.total += value.total
    if (value.partial) sum.partial = true
    if(value.byModel) {
      const models=sum.byModel ??= Object.create(null) as Record<string,TokenCounts>
      for(const [model,counts] of Object.entries(value.byModel)) {
        const combined=models[model] ?? zeroTokens()
        models[model]=Object.fromEntries(KEYS.map(key=>[key,combined[key]+counts[key]])) as unknown as TokenCounts
      }
    }
  }
  return sum
}

/** ACP prompt receipts may count cached input and thinking inside their parent buckets.
 * Retain the provider's total and only display a breakdown when it reconciles exactly. */
export function antigravityTokens(value: unknown, model?: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return
  const raw = value as Record<string, unknown>
  const count = (key: string, optional = false): number | undefined => {
    const n = raw[key]
    if (optional && n == null) return 0
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  const input = count('inputTokens'), output = count('outputTokens'), total = count('totalTokens')
  const cacheRead = count('cachedReadTokens', true), cacheWrite = count('cachedWriteTokens', true), thought = count('thoughtTokens', true)
  if (input === undefined || output === undefined || total === undefined || cacheRead === undefined || cacheWrite === undefined || thought === undefined) return
  const cache = cacheRead + cacheWrite
  const candidates: TokenUsage[] = []
  for (const freshInput of new Set([input - cache, input])) {
    for (const completion of new Set([output, output + thought])) {
      if (freshInput >= 0 && completion >= thought && freshInput + cache + completion === total)
        candidates.push({ input: freshInput, output: completion, cacheRead, cacheWrite, total })
    }
  }
  return candidates.length === 1 ? tokenWithModel(candidates[0], model) : undefined
}

/** Per-step Antigravity transcript counters (`PLANNER_RESPONSE` entries). `input_tokens` is uncached input. */
export function antigravityTranscriptTokens(value: unknown, model?: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object') return
  const raw = value as Record<string, unknown>
  const fields = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const
  if (!fields.some((key) => typeof raw[key] === 'number')) return
  const read = (key: typeof fields[number]): number | undefined => {
    const n = raw[key]
    if (n == null) return 0
    return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined
  }
  const input = read('input_tokens'), output = read('output_tokens')
  const cacheRead = read('cache_read_tokens'), cacheWrite = read('cache_write_tokens')
  if (input === undefined || output === undefined || cacheRead === undefined || cacheWrite === undefined) return
  const total = input + output + cacheRead + cacheWrite
  return total > 0 ? tokenWithModel({ input, output, cacheRead, cacheWrite, total }, model) : undefined
}

export function claudeTokens(raw: any,model?:unknown): TokenUsage | undefined {
  if (!raw || !['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].some((key) => typeof raw[key] === 'number')) return undefined
  const input = counter(raw.input_tokens), output = counter(raw.output_tokens)
  const cacheRead = counter(raw.cache_read_input_tokens), cacheWrite = counter(raw.cache_creation_input_tokens)
  return tokenWithModel({input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite},model)
}

/** modelUsage is cumulative across turns/resumes and includes subagents. Never sum its snapshots. */
export function claudeModelTokens(raw: any): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  if (!Object.keys(raw).length) return zeroTokens()
  const models: TokenUsage[] = []
  for (const [model,value] of Object.entries(raw) as [string,any][]) {
    const usage = claudeTokens({input_tokens: value?.inputTokens ?? value?.input_tokens,
      output_tokens: value?.outputTokens ?? value?.output_tokens,
      cache_read_input_tokens: value?.cacheReadInputTokens ?? value?.cache_read_input_tokens,
      cache_creation_input_tokens: value?.cacheCreationInputTokens ?? value?.cache_creation_input_tokens},model)
    if (usage) models.push(usage)
  }
  return sumTokens(models)
}

/** Codex input includes cached input; reasoning output is already inside outputTokens. */
export function codexTokens(raw: any, model?: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const rawInput = raw.inputTokens ?? raw.input_tokens
  const rawOutput = raw.outputTokens ?? raw.output_tokens
  const rawCached = raw.cachedInputTokens ?? raw.cached_input_tokens
  const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  if (!validCount(rawInput) || !validCount(rawOutput)) return undefined
  if (rawCached !== undefined && rawCached !== null && !validCount(rawCached)) return undefined
  const allInput = rawInput, output = rawOutput, cacheRead = rawCached ?? 0
  if (cacheRead > allInput) return undefined
  return tokenWithModel({input: allInput - cacheRead, output, cacheRead, cacheWrite: 0, total: allInput + output}, model)
}

export function tokenDelta(current: TokenUsage, previous: TokenUsage): TokenUsage | undefined {
  const difference = zeroTokens()
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const) {
    if (current[key] < previous[key]) return undefined
    difference[key] = current[key] - previous[key]
  }
  if(current.byModel && (previous.byModel || previous.total===0)) {
    const entries=Object.entries(current.byModel).flatMap(([model,counts])=>{
      const before=previous.byModel?.[model] ?? zeroTokens()
      if(KEYS.some(key=>counts[key]<before[key]))return []
      const delta=Object.fromEntries(KEYS.map(key=>[key,counts[key]-before[key]])) as unknown as TokenCounts
      return delta.total>0?[[model,delta] as const]:[]
    })
    if(entries.length)difference.byModel=Object.fromEntries(entries)
  }
  return difference
}

/** A trailing assistant message can repeat message_start's placeholder output count. */
export function maxTokens(previous: TokenUsage, next: TokenUsage): TokenUsage {
  const input = Math.max(previous.input, next.input), output = Math.max(previous.output, next.output)
  const cacheRead = Math.max(previous.cacheRead, next.cacheRead), cacheWrite = Math.max(previous.cacheWrite, next.cacheWrite)
  const combined={...next, input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite}
  if(previous.byModel || next.byModel)combined.byModel=Object.fromEntries([...new Set([...Object.keys(previous.byModel ?? {}),...Object.keys(next.byModel ?? {})])].map(model=>{
    const before=previous.byModel?.[model] ?? zeroTokens(),after=next.byModel?.[model] ?? zeroTokens()
    const counts=Object.fromEntries(KEYS.map(key=>[key,Math.max(before[key],after[key])])) as unknown as TokenCounts
    counts.total=counts.input+counts.output+counts.cacheRead+counts.cacheWrite
    return [model,counts]
  }))
  return combined
}

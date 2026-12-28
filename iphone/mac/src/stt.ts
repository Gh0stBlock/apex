// Dictation (SECURITY.md section 8, `stt`): audio converted by macOS's afconvert, then transcribed on this Mac by a
// command-line engine: the user's own in `<Apex data>/dictation/bin/transcribe` when there is one, else a local whisper.cpp
// install (`<Apex data>/whisper/bin/whisper-cli` and `models/`). Without either, the iPhone transcribes alone. The user's
// own dictionary corrects the result. No listening server, fixed arguments, Mac-chosen file names in a 0700 directory,
// files removed.

import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensurePrivateDir } from './files'

const DATA = process.env.APEX_DATA_DIR || join(homedir(), 'Library/Application Support/Apex')
const WHISPER = join(DATA, 'whisper')
/** Optional, both set up by the user. `bin/transcribe --lang fr|en|auto file.wav` prints the text and nothing else. */
const OWN = join(DATA, 'dictation')
const VOCAB = 'Conversation de travail en français, avec des termes anglais. Apex, Claude, Codex, ChatGPT, GitHub, commit, push, merge, pull request, deploy, build, iPhone, Xcode.'
/** Whisper reads about 224 tokens of prompt: the user's words take what the sentence above leaves. */
const PROMPT_CHARS = 620
const MAX_DICTIONARY_BYTES = 512 * 1024
const EXT: Record<string, string> = { 'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav' }
const HALLUCINATIONS = [/sous-titr[^.\n]*(?:\.org)?\.?/gi, /merci d'avoir regard[^.\n]*\.?/gi, /abonnez-vous[^.\n]*\.?/gi, /thank you for watching[^.\n]*\.?/gi, /^\s*[[(][^\])]{0,40}[\])]\s*$/gm]
/** An engine that hangs leaves whisper enough time to answer. */
const OWN_MS = 20_000
const WHISPER_MS = 145_000

/** The user's words: how to write a term, and the spellings the engines give it. */
export interface DictationDictionary { vocabulary: string[]; heard?: RegExp; written: Map<string, string> }

const words = (value: unknown): string | undefined => {
  const text = typeof value === 'string' ? value.normalize('NFC').trim() : ''
  return text && text.length <= 120 && !/[\u0000-\u001f]/.test(text) ? text : undefined
}

const spelling = (text: string): string => text.replace(/\s+/g, ' ').toLowerCase()

/** Reads a VoiceInk export: `{vocabulary:[{term}], replacements:[{sources:[...], replacement}]}`. Anything else in it is ignored. */
export function dictationDictionary(raw: unknown): DictationDictionary {
  const file = (raw && typeof raw === 'object' ? raw : {}) as { vocabulary?: unknown; replacements?: unknown }
  const list = (value: unknown): any[] => (Array.isArray(value) ? value.slice(0, 2000) : [])
  const written = new Map<string, string>()
  for (const row of list(file.replacements)) {
    const replacement = words(row?.replacement)
    if (replacement) for (const source of list(row.sources)) { const heard = words(source); if (heard && written.size < 5000) written.set(spelling(heard), replacement) }
  }
  // One pass over the text, the longest spelling first ("claude code" before "claude"): no rule rewrites another's result.
  const heard = [...written.keys()].sort((a, b) => b.length - a.length).map(text => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&').replace(/ /g, '\\s+'))
  return {
    vocabulary: list(file.vocabulary).flatMap(row => words(typeof row === 'string' ? row : row?.term) ?? []),
    ...(heard.length ? { heard: new RegExp(`(?<![\\p{L}\\p{N}_])(?:${heard.join('|')})(?![\\p{L}\\p{N}_])`, 'giu') } : {}),
    written
  }
}

export function applyDictionary(text: string, { heard, written }: DictationDictionary): string {
  return heard ? text.normalize('NFC').replace(heard, match => written.get(spelling(match)) ?? match) : text
}

let read: { stamp: string; dictionary: DictationDictionary } | undefined
/** Read again when the file changes. A missing or broken file means no correction, never a failed dictation. */
function ownDictionary(path = join(OWN, 'dictionary.json')): DictationDictionary {
  try {
    const info = statSync(path), stamp = `${info.ino}:${info.size}:${info.mtimeMs}`
    if (read?.stamp === stamp) return read.dictionary
    if (!info.isFile() || info.size > MAX_DICTIONARY_BYTES) throw new Error('unusable')
    read = { stamp, dictionary: dictationDictionary(JSON.parse(readFileSync(path, 'utf8'))) }
    return read.dictionary
  } catch {
    return { vocabulary: [], written: new Map() }
  }
}

/** The fixed sentence, then the user's words that fit. */
export function dictationPrompt(dictionary: DictationDictionary): string {
  let prompt = VOCAB
  for (const term of dictionary.vocabulary) {
    if (prompt.length + term.length + 2 > PROMPT_CHARS) break
    if (!prompt.includes(term)) prompt = `${prompt.slice(0, -1)}, ${term}.`
  }
  return prompt
}

/** One line of text, or nothing when the engine only invented words or marks over a silence. */
export function cleanTranscript(text: string, prompt = ''): string {
  let clean = text.replace(/\s+/g, ' ').trim()
  for (const re of HALLUCINATIONS) clean = clean.replace(re, '').trim()
  return !/[\p{L}\p{N}]/u.test(clean) || (prompt && prompt.startsWith(clean.slice(0, 40))) ? '' : clean
}

const abortError = (): Error => Object.assign(new Error('aborted'), { name: 'AbortError' })
const isAbortError = (err: unknown): boolean => {
  const e = err as { name?: unknown; code?: unknown } | null
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR'
}

export function runSttCommand(bin: string, args: string[], timeout: number, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', ...(signal ? { signal } : {}) }, (err, stdout) => {
      if (err) reject(isAbortError(err) || signal?.aborted ? abortError() : err)
      else resolve(stdout)
    })
  })
}

/**
 * The engine binary runs with the phone's audio: only a real file (never a symlink), owned by this user or root and
 * not writable by group or others, so another account or a planted link cannot substitute it.
 */
export function trustedExecutable(path: string, uid = process.getuid?.()): boolean {
  try {
    const info = lstatSync(path)
    return info.isFile() && !info.isSymbolicLink() && (info.uid === uid || info.uid === 0) && (info.mode & 0o022) === 0 && (info.mode & 0o111) !== 0
  } catch {
    return false
  }
}

const ownEngine = (): string => join(OWN, 'bin/transcribe')
const whisperAvailable = (): boolean => trustedExecutable(join(WHISPER, 'bin/whisper-cli')) && existsSync(join(WHISPER, 'models/ggml-large-v3-turbo-q8_0.bin'))

export function sttAvailable(): boolean {
  return trustedExecutable(ownEngine()) || whisperAvailable()
}

function whisper(wav: string, lang: string, prompt: string, signal?: AbortSignal): Promise<string> {
  const args = ['-m', join(WHISPER, 'models/ggml-large-v3-turbo-q8_0.bin'), '-f', wav, '-l', lang, '-nt', '-np', '-t', '6', '--prompt', prompt]
  const vad = join(WHISPER, 'models/ggml-silero-v5.1.2.bin')
  if (existsSync(vad)) args.push('--vad', '-vm', vad)
  return runSttCommand(join(WHISPER, 'bin/whisper-cli'), args, WHISPER_MS, signal)
}

/** Recordings left by an Apex that stopped in the middle of a transcription. */
export function clearOldRecordings(tmpDir: string, now = Date.now()): void {
  for (const name of readdirSync(tmpDir)) {
    const path = join(tmpDir, name)
    if (/^[0-9a-f]{16}\.(?:m4a|wav|16k\.wav)$/.test(name) && now - lstatSync(path).mtimeMs > 10 * 60_000) rmSync(path, { force: true })
  }
}

/** Transcribes `audio`; `tmpDir` is a private directory of the remote module. */
export async function transcribe(tmpDir: string, audio: Buffer, contentType: string, lang: 'fr' | 'en' | 'auto', signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw abortError()
  const ext = EXT[contentType]
  if (!ext || !sttAvailable()) throw new Error('unavailable')
  ensurePrivateDir(tmpDir)
  try { clearOldRecordings(tmpDir) } catch { /* the next dictation tries again */ }
  const id = randomBytes(8).toString('hex')
  const input = join(tmpDir, `${id}.${ext}`)
  const wav = join(tmpDir, `${id}.16k.wav`)
  try {
    writeFileSync(input, audio, { mode: 0o600, flag: 'wx' })
    // Conversion takes a second: with both engines' limits the whole answer stays under the phone's 190 s.
    await runSttCommand('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, wav], 15_000, signal)
    if (signal?.aborted) throw abortError()
    const dictionary = ownDictionary(), prompt = dictationPrompt(dictionary)
    // Each binary is checked right before it gets the audio. An engine that fails or hears nothing leaves it to whisper;
    // a cancellation stops right away without falling back to whisper.
    const own = trustedExecutable(ownEngine())
      ? await runSttCommand(ownEngine(), ['--lang', lang, wav], OWN_MS, signal).then(
          (text) => cleanTranscript(text),
          (err) => { if (signal?.aborted || isAbortError(err)) throw abortError(); return undefined }
        )
      : undefined
    if (signal?.aborted) throw abortError()
    if (own === undefined && !whisperAvailable()) throw new Error('unavailable')
    if (own || !whisperAvailable()) return applyDictionary(own ?? '', dictionary)
    return applyDictionary(cleanTranscript(await whisper(wav, lang, prompt, signal), prompt), dictionary)
  } finally {
    rmSync(input, { force: true })
    rmSync(wav, { force: true })
  }
}

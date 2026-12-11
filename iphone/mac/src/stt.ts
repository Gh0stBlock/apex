// Dictation (SECURITY.md section 8, `stt`): audio converted by macOS's afconvert, transcribed by
// a local whisper.cpp install (`<Apex data>/whisper/bin/whisper-cli` and `models/`), through its
// command-line tool. Without it, dictation is transcribed on the iPhone only.
// No listening server, fixed arguments, Mac-chosen file names in a 0700 directory, files removed.

import { execFile } from 'node:child_process'
import { existsSync, lstatSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensurePrivateDir } from './files'

const WHISPER = join(process.env.APEX_DATA_DIR || join(homedir(), 'Library/Application Support/Apex'), 'whisper')
const VOCAB = 'Conversation de travail en français, avec des termes anglais. Apex, GitHub, commit, push, merge, pull request, deploy, build, Tailscale, Claude, Codex, Antigravity, iPhone, Xcode.'
const EXT: Record<string, string> = { 'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav' }
const HALLUCINATIONS = [/sous-titr[^.\n]*\.?/gi, /merci d'avoir regard[^.\n]*\.?/gi, /abonnez-vous[^.\n]*\.?/gi, /thank you for watching[^.\n]*\.?/gi, /^\s*[[(][^\])]{0,40}[\])]\s*$/gm]

function run(bin: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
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

export function sttAvailable(): boolean {
  return trustedExecutable(join(WHISPER, 'bin/whisper-cli')) && existsSync(join(WHISPER, 'models/ggml-large-v3-turbo-q8_0.bin'))
}

/** Transcribes `audio`; `tmpDir` is a private directory of the remote module. */
export async function transcribe(tmpDir: string, audio: Buffer, contentType: string, lang: 'fr' | 'en' | 'auto'): Promise<string> {
  const ext = EXT[contentType]
  if (!ext || !sttAvailable()) throw new Error('unavailable')
  ensurePrivateDir(tmpDir)
  const id = randomBytes(8).toString('hex')
  const input = join(tmpDir, `${id}.${ext}`)
  const wav = join(tmpDir, `${id}.16k.wav`)
  try {
    writeFileSync(input, audio, { mode: 0o600, flag: 'wx' })
    // Conversion takes a second; with whisper's 170 s the whole answer stays under the phone's 190 s.
    await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', input, wav], 15_000)
    const args = ['-m', join(WHISPER, 'models/ggml-large-v3-turbo-q8_0.bin'), '-f', wav, '-l', lang, '-nt', '-np', '-t', '6', '--prompt', VOCAB]
    const vad = join(WHISPER, 'models/ggml-silero-v5.1.2.bin')
    if (existsSync(vad)) args.push('--vad', '-vm', vad)
    const bin = join(WHISPER, 'bin/whisper-cli')
    if (!trustedExecutable(bin)) throw new Error('unavailable')
    let text = (await run(bin, args, 170_000)).replace(/\s+/g, ' ').trim()
    for (const re of HALLUCINATIONS) text = text.replace(re, '').trim()
    if (text && VOCAB.startsWith(text.slice(0, 40))) text = ''
    return text
  } finally {
    rmSync(input, { force: true })
    rmSync(wav, { force: true })
  }
}

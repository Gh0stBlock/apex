// Opt-in checks of the native Jarvis voice helper (build/voice/apex-voice) on synthetic audio FILES.
// Never opens the microphone and never sends `start`. Run with:
//   APEX_TEST_VOICE=1 APEX_TEST_VOICE_MODELS=<voice models dir> npm exec -- vitest run test/jarvisVoiceHelper.voice.test.ts
import {execFileSync, spawnSync} from 'node:child_process'
import {constants, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {afterAll, beforeAll, describe, expect, it} from 'vitest'
import {parse} from '../src/shared/jarvis/grammar'

const enabled = process.env.APEX_TEST_VOICE === '1'
const helper = resolve(__dirname, '..', 'build', 'voice', 'apex-voice')
const models = process.env.APEX_TEST_VOICE_MODELS ?? ''
const sandbox = '(version 1)(allow default)(deny network*)'

type Line = Record<string, any>

function run(args: string[], timeout = 120_000): {status: number | null; lines: Line[]; stderr: string} {
  // The deny-network sandbox proves file modes work fully offline.
  const result = spawnSync('/usr/bin/sandbox-exec', ['-p', sandbox, helper, ...args], {encoding: 'utf8', timeout})
  const lines = result.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line))
  return {status: result.status, lines, stderr: result.stderr}
}

function normalize(text: string) {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
}

describe.skipIf(!enabled)('apex-voice helper (files only)', () => {
  let dir = ''
  let command = ''

  beforeAll(() => {
    if (!existsSync(helper)) throw Error('build/voice/apex-voice is missing: run node scripts/build-voice-helper.cjs')
    if (!models) throw Error('APEX_TEST_VOICE_MODELS must point at a voice models directory')
    dir = mkdtempSync(join(tmpdir(), 'apex-voice-test-'))
    const aiff = join(dir, 'command.aiff')
    command = join(dir, 'command.wav')
    execFileSync('/usr/bin/say', ['-v', 'Thomas', '-o', aiff, 'Jarvis, ouvre-moi le navigateur intégré.'])
    execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, command])
  })

  afterAll(() => {
    if (dir) rmSync(dir, {recursive: true, force: true})
  })

  it('reports its name and protocol', () => {
    const output = execFileSync(helper, ['--version'], {encoding: 'utf8'}).trim()
    expect(output).toBe('{"name":"apex-voice","protocol":1}')
  })

  it('verifies the models and rejects extra or altered files', () => {
    expect(run(['--verify-models', models]).lines).toEqual([{type: 'verify', ok: true}])

    // APFS clones keep the 600 MB copy instant and leave the source untouched.
    const copy = join(dir, 'models')
    cpSync(models, copy, {recursive: true, mode: constants.COPYFILE_FICLONE})
    const extra = join(copy, 'parakeet-ultra', 'config.json')
    writeFileSync(extra, '{}')
    const withExtra = run(['--verify-models', copy])
    expect(withExtra.status).not.toBe(0)
    expect(withExtra.lines[0]).toMatchObject({type: 'verify', ok: false})
    expect(withExtra.lines[0].detail).toContain('parakeet-ultra/config.json')
    rmSync(extra)
    expect(run(['--verify-models', copy]).lines[0]).toMatchObject({ok: true})

    const metadata = join(copy, 'silero-vad', 'silero-vad-unified-256ms-v6.2.1.mlmodelc', 'metadata.json')
    const bytes = readFileSync(metadata)
    bytes[10] ^= 1
    rmSync(metadata)
    writeFileSync(metadata, bytes)
    const altered = run(['--verify-models', copy])
    expect(altered.lines[0]).toMatchObject({type: 'verify', ok: false})
    expect(altered.lines[0].detail).toContain('hash mismatch')
  }, 120_000)

  it('transcribes a French command file offline with Parakeet', () => {
    const {status, lines, stderr} = run(['--transcribe-file', command, '--models-dir', models])
    expect(status).toBe(0)
    expect(lines[0].type).toBe('transcript')
    expect(normalize(lines[0].text)).toContain('navigateur')
    expect(stderr).not.toContain('navigateur')
  }, 120_000)

  it('runs the live intake, VAD and segment path on a file', () => {
    const {status, lines} = run(['--pipeline-file', command, '--models-dir', models, '--fast'])
    expect(status).toBe(0)
    const types = lines.map(line => line.type)
    expect(types[0]).toBe('speechStart')
    expect(types).toContain('speechEnd')
    const utterances = lines.filter(line => line.type === 'utterance')
    expect(utterances).toHaveLength(1)
    expect(normalize(utterances[0].text)).toContain('navigateur')
    expect(utterances[0].echo).toBe(false)
    expect(utterances[0].endedAt).toBeGreaterThan(utterances[0].startedAt)
    expect(lines.at(-1)).toEqual({type: 'stats', drops: 0, rebuilds: 0})
  }, 120_000)

  it('understands a natural request with the local language model', () => {
    const {status,lines}=run(['--interpret-text','Tu peux retrouver notre discussion sur onboarding ?'])
    expect(status).toBe(0)
    // The model occasionally returns a false classification alongside a valid command;
    // the controller only keeps it for an explicitly phrased request and asks to confirm.
    expect(lines[0]).toMatchObject({type:'interpretation'})
    expect(parse(lines[0].command,{wake:true})).toMatchObject({kind:'nav',action:'openConversation',slot:'onboarding'})
  }, 120_000)

  it('synthesizes the installed natural French voice with networking denied', () => {
    const output=join(dir,'natural.wav')
    const {status,lines}=run(['--synthesize-file',models,'--output',output])
    expect(status).toBe(0)
    expect(lines[0]).toMatchObject({type:'synthesisTest'})
    expect(lines[0].bytes).toBeGreaterThan(1000)
    expect(readFileSync(output).subarray(0,4).toString()).toBe('RIFF')
  }, 120_000)

  it('drops buffers on overflow and keeps going to the end', () => {
    const {status, lines} = run(['--pipeline-file', command, '--models-dir', models, '--queue', '4', '--stall-ms', '300'])
    expect(status).toBe(0)
    expect(lines.some(line => line.type === 'error')).toBe(false)
    const stats = lines.at(-1)!
    expect(stats.type).toBe('stats')
    expect(stats.drops).toBeGreaterThan(0)
  }, 120_000)
})

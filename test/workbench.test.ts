import { afterEach, expect, it, vi } from 'vitest'
import { access, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { compareWorktrees, localSourcePath, replayReview, savedRubric } from '../src/main/workbench'
import { localPreview } from '../src/shared/workbench'
import type { Account } from '../src/shared/types'
import * as git from '../src/main/deliveryGit'

const dirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
const fixture = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apex-review-'))
  dirs.push(dir)
  return dir
}
const account = (id: string) => ({ id, provider: 'codex', loggedIn: true }) as Account
it('compares isolated checkouts from the same commit and recovers a partial start', async () => {
  const dir = await fixture(),
    repo = join(dir, 'repo')
  await mkdir(repo)
  const cmd = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
  cmd('init', '-q')
  cmd(
    '-c',
    'user.name=Tester',
    '-c',
    'user.email=test@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'Initial'
  )
  const launch = vi.fn(async (side: number, cwd: string) => {
    expect(execFileSync('/usr/bin/git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(
      cmd('rev-parse', 'HEAD')
    )
    if (side === 1 && launch.mock.calls.length === 2) throw Error('offline')
    return { conversationId: 'worker-' + side, delivery: 'started' }
  })
  const input = { requestId: crypto.randomUUID(), accounts: ['a', 'b'], brief: 'Build the same screen.' }
  const run = () => compareWorktrees(dir, 'parent', repo, input, account, launch)
  const [first, duplicate] = await Promise.all([run(), run()])
  expect(first).toEqual(duplicate)
  expect(first.sides.map((s) => s.state)).toEqual(['started', 'error'])
  expect((await run()).sides.map((s) => s.state)).toEqual(['started', 'started'])
  expect(launch.mock.calls.map((call) => call[0])).toEqual([0, 1, 1])
  expect(new Set(launch.mock.calls.map((call) => call[1])).size).toBe(2)
  expect(cmd('status', '--porcelain')).toBe('')
})
it('does not check out a repository that names its own filter program, and says why', async () => {
  const dir = await fixture(),
    repo = join(dir, 'repo'),
    mark = join(dir, 'ran')
  await mkdir(repo)
  const cmd = (...args: string[]) =>
    execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=Tester', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' })
  cmd('init', '-q')
  await writeFile(join(repo, '.gitattributes'), '* filter=x\n')
  cmd('add', '-A')
  cmd('commit', '-qm', 'Initial')
  cmd('config', 'filter.x.smudge', `sh -c "echo ran > '${mark}'; cat"`)
  const launch = vi.fn(async () => ({ conversationId: 'worker', delivery: 'started' }))
  const input = { requestId: crypto.randomUUID(), accounts: ['a', 'b'], brief: 'Build the same screen.' }
  const result = await compareWorktrees(dir, 'parent', repo, input, account, launch)
  expect(result.sides.map((side) => side.state)).toEqual(['error', 'error'])
  expect(result.sides[0].error).toContain('filter')
  expect(launch).not.toHaveBeenCalled()
  await expect(access(mark)).rejects.toThrow()
})
it('keeps the expected regression out of a blind review and excludes sensitive paths', async () => {
  vi.spyOn(git, 'readDeliveryGit').mockResolvedValue('https://github.com/example/demo.git')
  const info = { sha: 'a'.repeat(40), count: 2, merged: true }
  vi.spyOn(git, 'readDeliveryGh')
    .mockResolvedValueOnce(info)
    .mockResolvedValueOnce([
      { filename: 'src/view.ts', patch: '+ changed' },
      { filename: '.env', patch: 'PRIVATE_FIXTURE' }
    ])
    .mockResolvedValueOnce(info)
  const reviewer = vi
    .fn(async (_account: string, _rules: string, _data: string) => 'A finding')
    .mockResolvedValueOnce('A finding')
    .mockResolvedValueOnce(JSON.stringify({ caught: true, falseAlarms: 0 }))
  const result = await replayReview(
    '/work',
    'a',
    { pr: 7, expected: 'HIDDEN_GROUND_TRUTH' },
    'Review resizing',
    reviewer
  )
  expect(JSON.stringify(reviewer.mock.calls[0])).not.toMatch(/HIDDEN_GROUND_TRUTH|PRIVATE_FIXTURE/)
  expect(JSON.stringify(reviewer.mock.calls)).toContain('src/view.ts')
  expect(result.expected).toBe('HIDDEN_GROUND_TRUTH')
  expect(result.suggested).toEqual({ caught: true, falseAlarms: 0 })
  expect(reviewer.mock.calls[1][2]).toContain('HIDDEN_GROUND_TRUTH')
})
it('uses the project review policy and reports a missing policy on a cold start', async () => {
  const dir = await fixture()
  await expect(savedRubric(dir, dir)).rejects.toThrow()
  await writeFile(join(dir, 'REVIEW.md'), 'Check keyboard navigation.')
  expect(await savedRubric(dir, dir)).toEqual({ name: 'REVIEW.md', value: 'Check keyboard navigation.' })
})
it('allows only local preview surfaces and reviewable files', () => {
  expect(localPreview('http://127.0.0.1:3000')).toBe(true)
  expect(localPreview('https://localhost.example.com')).toBe(false)
  expect(localSourcePath('src/App.tsx')).toBe(true)
  for (const path of ['.env.local', '../src/main.ts', 'credentials.json', '.aws/config.json'])
    expect(localSourcePath(path)).toBe(false)
})

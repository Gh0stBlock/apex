import { afterEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Account } from '../src/shared/types'
import { cloudCapability, cloudReceipt, launchCloud } from '../src/main/workbenchCloud'
import * as env from '../src/main/env'
import * as git from '../src/main/deliveryGit'
const paths: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})
it('refuses an older CLI and submits exactly once on a compatible one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apex-cloud-test-'))
  paths.push(dir)
  const bin = join(dir, 'codex'),
    marker = join(dir, 'starts'),
    repo = join(dir, 'repo')
  await mkdir(repo)
  await writeFile(bin, '#!/bin/sh\necho old\n', { mode: 0o700 })
  vi.spyOn(env, 'codexBin').mockResolvedValue(bin)
  vi.spyOn(env, 'codexEnv').mockResolvedValue({ PATH: '/bin:/usr/bin', STARTS: marker })
  const sha = 'a'.repeat(40)
  vi.spyOn(git, 'readDeliveryGit').mockImplementation(async (_cwd, args) =>
    args[0] === 'remote' ? 'https://github.com/example/demo.git' : args[0] === 'status' ? '' : sha
  )
  vi.spyOn(git, 'readDeliveryGh').mockResolvedValue({ sha })
  const id = crypto.randomUUID(),
    account = { provider: 'codex', loggedIn: true, configDir: null } as Account
  const run = () => launchCloud(dir, 'owner', repo, id, account, 'Check docs', '')
  expect(await cloudCapability()).toBe(false)
  await expect(run()).rejects.toThrow('does not support')
  expect(cloudReceipt(dir, 'owner', id)).toBeNull()
  await writeFile(
    bin,
    [
      '#!/bin/sh',
      'if test "$2" = "--help"; then echo " --cloud --cloud-env"; exit 0; fi',
      'test "$*" = "exec --cloud --json -" || exit 2',
      'cat >/dev/null',
      'echo 1 >> "$STARTS"',
      'echo \'{"type":"thread.started","thread_id":"12345678-0000-0000-0000-123456789012"}\'',
      'echo \'{"type":"item.completed","item":{"type":"agent_message","text":"Done"}}\'',
      'echo \'{"type":"turn.completed"}\''
    ].join('\n')
  )
  await Promise.all([run(), run()])
  await vi.waitFor(() => expect(cloudReceipt(dir, 'owner', id)?.state).toBe('completed'))
  expect((await run()).report).toBe('Done')
  expect(await readFile(marker, 'utf8')).toBe('1\n')
  // The same request with other work is refused: the first answer is not the answer to it.
  const again = (cwd: string, who: Account, prompt: string, environment: string) =>
    launchCloud(dir, 'owner', cwd, id, who, prompt, environment)
  await expect(again(repo, account, 'Delete docs', '')).rejects.toThrow('different cloud task')
  await expect(again(repo, account, 'Check docs', 'other')).rejects.toThrow('different cloud task')
  await expect(again(dir, account, 'Check docs', '')).rejects.toThrow('different cloud task')
  await expect(again(repo, { ...account, id: 'second' }, 'Check docs', '')).rejects.toThrow('different cloud task')
  expect((await run()).report).toBe('Done')
  expect(await readFile(marker, 'utf8')).toBe('1\n')
})
it('still answers from a receipt an earlier version saved without its request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apex-cloud-test-')),
    id = crypto.randomUUID()
  paths.push(dir)
  await mkdir(join(dir, 'cloud-runs'))
  const name = createHash('sha256').update('owner\0' + id).digest('hex')
  await writeFile(join(dir, 'cloud-runs', name + '.json'), JSON.stringify({ state: 'completed', report: 'Earlier' }))
  const account = { provider: 'codex', loggedIn: true, configDir: null } as Account
  expect(cloudReceipt(dir, 'owner', id)).toEqual({ state: 'completed', report: 'Earlier' })
  expect((await launchCloud(dir, 'owner', dir, id, account, 'Check docs', '')).report).toBe('Earlier')
})

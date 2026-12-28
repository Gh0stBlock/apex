import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { antigravityProfile, isolatedGoogleAccount, isolatedGoogleIdentity, prepareMirrorHome, removeMirrorHome, syncNativeOnboarding } from '../src/main/antigravityProfiles'
import { antigravityEnvironment } from '../src/main/antigravityRpc'
import { ANTIGRAVITY_ACCOUNT_ID, isGoogleAccountId } from '../src/shared/antigravity'

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })
const temp = (name: string) => { const dir = mkdtempSync(join(tmpdir(), name)); dirs.push(dir); return dir }
const tree = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()

function realHome() {
  const home = temp('apex-real-home-')
  writeFileSync(join(home, '.gitconfig'), '[user]\n')
  writeFileSync(join(home, '.zshenv'), 'export APEX_MARKER=real\n')
  mkdirSync(join(home, 'Google Drive', 'Docs'), { recursive: true })
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  mkdirSync(join(home, 'Library', 'Keychains'), { recursive: true })
  writeFileSync(join(home, 'Library', 'Keychains', 'login.keychain-db'), 'secret')
  mkdirSync(join(home, 'Library', 'Keyboard Layouts'), { recursive: true })
  mkdirSync(join(home, 'Library', 'Keyboard'), { recursive: true })
  return home
}

describe('Google account profiles', () => {
  it('keeps the first account on the native profile and isolates every other account', () => {
    const root = temp('apex-root-')
    expect(antigravityProfile(root, ANTIGRAVITY_ACCOUNT_ID)).toEqual({ profileDir: join(root, 'antigravity-profile') })
    const id = 'antigravity-10bfe576-808a-4424-a40b-d6ff724b3759'
    expect(antigravityProfile(root, id)).toEqual({ home: join(root, 'antigravity-accounts', id, 'home'), profileDir: join(root, 'antigravity-accounts', id, 'home', '.gemini') })
    expect(antigravityProfile(root, id, '/apps/google-accounts').home).toBe(join('/apps/google-accounts', id, 'home'))
    expect(() => antigravityProfile(root, '../escape')).toThrow('invalide')
    expect([isolatedGoogleAccount(ANTIGRAVITY_ACCOUNT_ID), isolatedGoogleAccount(id)]).toEqual([false, true])
    expect([isGoogleAccountId(id), isGoogleAccountId(ANTIGRAVITY_ACCOUNT_ID), isGoogleAccountId('p-1234abcd'), isGoogleAccountId('codex-1'), isGoogleAccountId(undefined)]).toEqual([true, true, false, false, false])
  })

  it('mirrors the real HOME without the keychain or the shared Google profile, and never writes into it', () => {
    const real = realHome(), home = join(temp('apex-mirror-'), 'home'), before = tree(real)
    prepareMirrorHome(home, real)
    prepareMirrorHome(home, real)
    expect(tree(real)).toEqual(before)
    for (const name of ['.gitconfig', 'Google Drive', 'Library/Keyboard Layouts', 'Library/Keyboard']) expect(lstatSync(join(home, name)).isSymbolicLink()).toBe(true)
    expect(existsSync(join(home, 'Library', 'Keychains'))).toBe(false)
    expect(lstatSync(join(home, 'Library')).isDirectory()).toBe(true)
    expect(lstatSync(join(home, '.gemini')).isDirectory()).toBe(true)
    expect(readdirSync(join(home, '.gemini'))).toEqual([])
    expect(lstatSync(join(home, '.zshenv')).isFile()).toBe(true)
    expect(readFileSync(join(home, '.zshenv'), 'utf8')).toContain(`export HOME=${JSON.stringify(real)}`)
  })

  it('drops links to removed entries and leaves files the engine created in the mirror', () => {
    const real = realHome(), home = join(temp('apex-mirror-'), 'home')
    prepareMirrorHome(home, real)
    writeFileSync(join(home, '.engine-cache'), 'kept')
    rmSync(join(real, '.gitconfig'))
    writeFileSync(join(real, '.npmrc'), '')
    prepareMirrorHome(home, real)
    expect(existsSync(join(home, '.gitconfig'))).toBe(false)
    expect(lstatSync(join(home, '.npmrc')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(home, '.engine-cache'), 'utf8')).toBe('kept')
  })

  it.runIf(existsSync('/bin/zsh'))('gives commands run by the model the real HOME and its zsh environment without the keyring bypass var', () => {
    const real = realHome(), home = join(temp('apex-mirror-'), 'home')
    prepareMirrorHome(home, real)
    const env = antigravityEnvironment('/usr/bin:/bin', home, undefined, real)
    expect(env.WSL_INTEROP).toBe('disabled')
    const output = execFileSync('/bin/zsh', ['-c', 'print -r -- "$HOME|$APEX_MARKER|${WSL_INTEROP-unset}"'], { env, encoding: 'utf8' })
    expect(output.trim()).toBe(`${real}|real|unset`)
  })

  it('bypasses the macOS keychain only for isolated Google accounts', () => {
    const real = realHome(), home = join(temp('apex-mirror-'), 'home')
    expect(antigravityEnvironment('/usr/bin:/bin', real, undefined, real).WSL_INTEROP).toBeUndefined()
    expect(antigravityEnvironment('/usr/bin:/bin', `${real}/`, undefined, real).WSL_INTEROP).toBeUndefined()
    const isolated = antigravityEnvironment('/usr/bin:/bin', home, '/no-browser', real)
    expect(isolated.HOME).toBe(home)
    expect(isolated.PATH).toBe('/no-browser:/usr/bin:/bin')
    expect(isolated.WSL_INTEROP).toBe('disabled')
  })

  it('refuses a linked Library or profile, and removes a mirror without touching the real HOME', () => {
    const real = realHome(), before = tree(real)
    const linked = join(temp('apex-mirror-'), 'acct', 'home')
    mkdirSync(linked, { recursive: true })
    symlinkSync(join(real, 'Library'), join(linked, 'Library'))
    expect(() => prepareMirrorHome(linked, real)).toThrow('invalide')
    const sharedProfile = join(temp('apex-mirror-'), 'acct', 'home')
    mkdirSync(sharedProfile, { recursive: true })
    symlinkSync(join(real, '.gemini'), join(sharedProfile, '.gemini'))
    expect(() => prepareMirrorHome(sharedProfile, real)).toThrow('invalide')
    const home = join(temp('apex-mirror-'), 'acct', 'home')
    prepareMirrorHome(home, real)
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{}')
    removeMirrorHome(home)
    expect(existsSync(join(home, '..'))).toBe(false)
    expect(tree(real)).toEqual(before)
    expect(readFileSync(join(real, 'Library', 'Keychains', 'login.keychain-db'), 'utf8')).toBe('secret')
  })

  it('reads only the saved Google email from an isolated profile', () => {
    const profile = temp('apex-google-profile-'), token = join(profile, 'antigravity-cli', 'antigravity-oauth-token')
    expect(isolatedGoogleIdentity(profile)).toEqual({ saved: false })
    mkdirSync(join(profile, 'antigravity-cli'))
    writeFileSync(token, JSON.stringify({ token: { access_token: 'never-returned', refresh_token: 'never-returned' }, auth_method: 'consumer', id_token_email: 'Work@Example.com' }))
    expect(isolatedGoogleIdentity(profile)).toEqual({ saved: true, email: 'work@example.com' })
    writeFileSync(token, 'not json')
    expect(isolatedGoogleIdentity(profile)).toEqual({ saved: true })
  })

  it('links shared GEMINI.md and skills into an isolated profile without exposing auth or mcp_config, and removes cleanly', () => {
    const real = realHome(), home = join(temp('apex-mirror-'), 'acct', 'home')
    mkdirSync(join(real, '.gemini', 'config', 'skills', 'ship'), { recursive: true })
    writeFileSync(join(real, '.gemini', 'config', 'GEMINI.md'), '# Style\n')
    writeFileSync(join(real, '.gemini', 'config', 'mcp_config.json'), '{"secret":1}\n')
    writeFileSync(join(real, '.gemini', 'config', 'skills', 'ship', 'SKILL.md'), 'ship\n')
    const before = tree(real)

    prepareMirrorHome(home, real)
    prepareMirrorHome(home, real)
    expect(lstatSync(join(home, '.gemini', 'config')).isDirectory()).toBe(true)
    expect(lstatSync(join(home, '.gemini', 'config', 'GEMINI.md')).isSymbolicLink()).toBe(true)
    expect(lstatSync(join(home, '.gemini', 'config', 'skills')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(home, '.gemini', 'config', 'mcp_config.json'))).toBe(false)
    expect(existsSync(join(home, '.gemini', 'antigravity-cli'))).toBe(false)

    // Existing local file is never overwritten by a link.
    const home2 = join(temp('apex-mirror-'), 'acct2', 'home')
    mkdirSync(join(home2, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(home2, '.gemini', 'config', 'GEMINI.md'), 'custom\n')
    prepareMirrorHome(home2, real)
    expect(lstatSync(join(home2, '.gemini', 'config', 'GEMINI.md')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(home2, '.gemini', 'config', 'GEMINI.md'), 'utf8')).toBe('custom\n')

    removeMirrorHome(home)
    expect(existsSync(join(home, '..'))).toBe(false)
    expect(tree(real)).toEqual(before)
    expect(readFileSync(join(real, '.gemini', 'config', 'skills', 'ship', 'SKILL.md'), 'utf8')).toBe('ship\n')
  })

  it('copies the terminal CLI onboarding into the first account profile, starting from nothing, and never invents one', () => {
    const home = realHome(), profile = join(temp('apex-native-'), 'antigravity-profile')
    const source = join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json')
    const target = join(profile, 'antigravity-cli', 'cache', 'onboarding.json')
    const done = { consumerOnboardingComplete: true, enterpriseOnboardingComplete: false, onboardingComplete: true }
    // Nothing onboarded anywhere: nothing is written, not even the profile folder.
    expect(syncNativeOnboarding(profile, home)).toBe(false)
    expect(existsSync(profile)).toBe(false)
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'cache'), { recursive: true })
    writeFileSync(source, JSON.stringify({ ...done, consumerOnboardingComplete: false, onboardingComplete: false }))
    expect(syncNativeOnboarding(profile, home)).toBe(false)
    writeFileSync(source, '{broken')
    expect(syncNativeOnboarding(profile, home)).toBe(false)
    expect(existsSync(target)).toBe(false)
    // Cold profile: the engine never wrote a record yet.
    writeFileSync(source, JSON.stringify(done))
    expect(syncNativeOnboarding(profile, home)).toBe(true)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(done)
    expect(lstatSync(target).mode & 0o777).toBe(0o600)
    expect(syncNativeOnboarding(profile, home)).toBe(false)
    // The engine's own incomplete record is completed, keeping fields it added, via atomic replacement (new inode).
    writeFileSync(target, JSON.stringify({ consumerOnboardingComplete: false, onboardingComplete: false, extra: 1 }))
    const beforeIno = lstatSync(target).ino
    expect(syncNativeOnboarding(profile, home)).toBe(true)
    expect(lstatSync(target).ino).not.toBe(beforeIno)
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ ...done, extra: 1 })
    // Never writes through a link.
    rmSync(target)
    const elsewhere = join(temp('apex-elsewhere-'), 'onboarding.json')
    writeFileSync(elsewhere, '{}')
    symlinkSync(elsewhere, target)
    expect(syncNativeOnboarding(profile, home)).toBe(false)
    expect(readFileSync(elsewhere, 'utf8')).toBe('{}')
    expect(JSON.parse(readFileSync(source, 'utf8'))).toEqual(done)
  })
})

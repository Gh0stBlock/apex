#!/usr/bin/env node
// account-config.cjs: which Claude account and cloud environment a /ship round runs on. Never a credential:
// the official `claude` CLI owns authentication; this only picks the profile directory and the environment id.
//
//   node account-config.cjs [<account id | letter | email | label>]
//
// Prints one JSON object: { id, label, email, orgId, envId, configDir, configFile }.
//
// Where accounts come from, in order:
//   1. `claude.accounts` in the /ship settings (ship-config.cjs): your own list, each with its environment id;
//   2. Apex's account list (`claude.apexStateFile`, or the APEX_STATE_FILE environment variable), with the
//      environment ids of `claude.environments` merged in when the organization matches;
//   3. neither: the CLI's own login, with `claude.environmentId` (or remote.defaultEnvironmentId of the CLI's
//      settings.json) and the optional `claude.orgId` guard.
// With no selector, the account whose profile directory is the inherited CLAUDE_CONFIG_DIR wins, so a conversation
// launched from a given profile keeps its own account. It never falls back silently to another account.
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { loadConfig, expandHome } = require('./ship-config.cjs')

const ENV_ID_RE = /^env_[A-Za-z0-9]{8,64}$/

function canonical(p) {
  if (!p) return ''
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

// Environment ids recorded per account id (`claude.environments`): applied only when the organization matches,
// never to a non-Claude account, never over an environment the account already has.
function mergeEnvironments(accounts, environments) {
  return accounts.map((a) => {
    const entry = environments[a.id]
    return (!a.provider || a.provider === 'claude') && !a.cloudEnvId && entry && entry.orgId === a.orgId
      ? { ...a, cloudEnvId: entry.environmentId }
      : a
  })
}

function resolveAccount(accounts, selector = '', inheritedDir = '', home = os.homedir(), fallbackEnv = '', fallbackOrg = '') {
  const claude = accounts.filter((a) => !a.provider || a.provider === 'claude')
  let matches
  if (selector) {
    matches = claude.filter((a) => a.id === selector)
    if (!matches.length) {
      matches = claude.filter((a) => [a.letter, a.email, a.label].some((s) => String(s ?? '').toLowerCase() === selector.toLowerCase()))
    }
  } else if (inheritedDir && canonical(inheritedDir) !== canonical(path.join(home, '.claude'))) {
    matches = claude.filter((a) => canonical(a.configDir) === canonical(inheritedDir))
  } else {
    matches = claude.filter((a) => a.kind === 'cli')
  }
  if (matches.length > 1) throw new Error('Several accounts match: select the exact account id with --account.')
  let a = matches[0]
  // `cli` is the id this fallback prints: the WAIT_CMD of the launchers passes it back as --account.
  if (!a && !accounts.length && (selector ? selector === 'cli' : !inheritedDir)) {
    a = { id: 'cli', label: 'Claude CLI login', kind: 'cli', orgId: fallbackOrg, loggedIn: true, cloudEnvId: fallbackEnv }
  }
  if (!a) throw new Error('Claude account not found. Select its id, letter or email with --account.')
  if (a.loggedIn === false) throw new Error(`Account ${a.label} is not signed in. Sign in with the official CLI first.`)
  if (!a.orgId && a.kind !== 'cli') throw new Error(`Account ${a.label} has no verified organization.`)
  const envId = a.cloudEnvId || (a.kind === 'cli' ? fallbackEnv : '')
  if (!ENV_ID_RE.test(envId)) {
    throw new Error(
      `Account ${a.label} has no cloud environment configured. Create or pick one at claude.ai/code, then put its env_ id in the /ship settings (claude.environmentId, or the account's environmentId).`
    )
  }
  const configDir = a.kind === 'profile' ? a.configDir : ''
  if (a.kind === 'profile' && !configDir) throw new Error(`Account ${a.label} is a profile without a configDir.`)
  return {
    id: a.id,
    label: a.label,
    email: a.email || '',
    orgId: a.orgId || '',
    envId,
    configDir: configDir || '',
    configFile: configDir ? path.join(configDir, '.claude.json') : path.join(home, '.claude.json'),
  }
}

// Accounts written in the /ship settings use `environmentId`; Apex's list uses `cloudEnvId`.
function accountsFromSettings(list) {
  return (list || []).map((a) => ({
    kind: a.configDir ? 'profile' : 'cli',
    loggedIn: true,
    ...a,
    configDir: a.configDir ? path.resolve(expandHome(a.configDir)) : '',
    cloudEnvId: a.cloudEnvId || a.environmentId || '',
  }))
}

/** The signed-in accounts whose own profile already trusts one of these folders. Reads that flag only, writes nothing. */
function trustingAccounts(accounts, folders, home = os.homedir(), fallbackEnv = '', fallbackOrg = '') {
  return accounts
    .filter((a) => !a.provider || a.provider === 'claude')
    .map((a) => a.id)
    .filter((id) => {
      try {
        const { configFile } = resolveAccount(accounts, id, '', home, fallbackEnv, fallbackOrg)
        const { projects } = JSON.parse(fs.readFileSync(configFile, 'utf8'))
        return folders.some((folder) => projects?.[folder]?.hasTrustDialogAccepted === true)
      } catch {
        return false
      }
    })
}

if (require.main === module) {
  try {
    const home = os.homedir()
    const cfg = loadConfig()
    let accounts = accountsFromSettings(cfg.claude.accounts)
    const apexState = process.env.APEX_STATE_FILE || cfg.claude.apexStateFile
    if (!accounts.length && apexState && fs.existsSync(apexState)) {
      accounts = mergeEnvironments(JSON.parse(fs.readFileSync(apexState, 'utf8')).accounts || [], cfg.claude.environments || {})
    }
    let fallbackEnv = cfg.claude.environmentId || ''
    if (!fallbackEnv) {
      const settingsDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
      try {
        fallbackEnv = JSON.parse(fs.readFileSync(path.join(settingsDir, 'settings.json'), 'utf8')).remote?.defaultEnvironmentId || ''
      } catch {
        // no settings file: the environment must then come from the /ship settings
      }
    }
    if (process.argv[2] === '--trusting') {
      console.log(trustingAccounts(accounts, process.argv.slice(3), home, fallbackEnv, cfg.claude.orgId || '').join('\n'))
    } else {
      const selected = resolveAccount(accounts, process.argv[2] || '', process.env.CLAUDE_CONFIG_DIR || '', home, fallbackEnv, cfg.claude.orgId || '')
      console.log(JSON.stringify(selected))
    }
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  }
}

module.exports = { resolveAccount, mergeEnvironments, accountsFromSettings, trustingAccounts }

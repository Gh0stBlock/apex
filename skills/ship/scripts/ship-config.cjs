#!/usr/bin/env node
// ship-config.cjs: the one place where every /ship script reads its settings.
//
//   node ship-config.cjs              print the merged settings as JSON (used by the Python and zsh scripts)
//   node ship-config.cjs get <key>    print one value (dotted key, e.g. merge.requiredChecks); strings print raw
//
// The settings file is the JSON file named by the SHIP_CONFIG environment variable, else ~/.ship/config.json,
// else nothing (built-in defaults below). A key missing from the file keeps its default; objects merge key by
// key, arrays and scalars replace. ship.config.example.json (next to SKILL.md) documents every key.
//
// The file is read on the Mac only: nothing here travels to a cloud session, and the branch under review
// never supplies its own settings (a branch must not be able to loosen the checks that judge it).
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DEFAULTS = {
  stateDir: '~/.ship',
  knownIssuesFile: '',
  specsDir: '',
  auditsDir: '',
  campaignsDir: '',
  releasesDir: '',
  language: 'English',
  remote: 'origin',
  baseBranch: 'dev',
  releaseBranch: 'main',
  protectedBranches: ['dev', 'main', 'master'],
  githubRepo: '',
  packageManager: 'pnpm',
  sharedNodeModules: '',
  referenceProduct: '',
  monitoringRoute: '**/monitoring**',
  maxParallelAudits: 3,
  sourceDir: 'src/',
  roundCap: 6,
  forbidEmDash: false,
  install: {
    command: 'pnpm install --frozen-lockfile',
    postCommand: '',
  },
  gates: {
    static: ['pnpm type-check', 'pnpm lint'],
    test: 'pnpm test',
    relatedTests: 'pnpm exec vitest related --run',
    testFiles: 'pnpm exec vitest run',
    build: 'pnpm build',
  },
  proof: {
    runner: 'pnpm exec vitest run',
  },
  commits: {
    subjectMaxLength: 100,
    conventional: true,
    forbidTrailers: true,
  },
  preflight: {
    eslint: true,
    prettier: true,
    lintPattern: '\\.(ts|tsx|js|jsx|mjs|cjs)$',
    packageScripts: [],
    addedLineRules: [],
    scanExclude: ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock'],
  },
  nonBehaviourPaths: ['\\.md$'],
  typescriptPath: '',
  riskGrade: {
    zones: {
      C: ['(^|/)(payments?|billing|checkout|wallets?|transfers?|payouts?|withdrawals?)(/|[.-])'],
      B: ['(^|/)(api|server|auth|db|database|migrations?)(/|[.-])'],
    },
    size: {
      A: { files: 3, lines: 40 },
      B: { files: 8, lines: 150 },
    },
    testPatterns: ['\\.(test|spec)\\.[cm]?[jt]sx?$', '(^|/)__tests__/', '(^|/)__snapshots__/'],
    ignorePatterns: ['\\.md$'],
    configPatterns: [
      '(^|/)tsconfig[^/]*\\.json$',
      '(^|/)[^/]+\\.config\\.[cm]?[jt]s$',
      '(^|/)\\.(eslintrc|prettierrc|npmrc|nvmrc)[^/]*$',
      '(^|/)(Dockerfile|docker-compose[^/]*)$',
      '^\\.github/',
    ],
    justify: [
      { label: 'new environment variable read', pattern: '\\bprocess\\.env\\b|\\bimport\\.meta\\.env\\b' },
      { label: 'new URL or network call', pattern: 'https?://|\\bfetch\\(|new WebSocket\\(|\\bXMLHttpRequest\\b' },
    ],
  },
  merge: {
    allowedBase: '',
    requiredChecks: [],
    requiredStatuses: [],
    authorEmail: '',
    localChecks: [],
    recheckOverlap: true,
  },
  claude: {
    model: 'opus',
    environmentId: '',
    orgId: '',
    accounts: [],
    environments: {},
    apexStateFile: '',
  },
  google: {
    accountsFile: '',
    project: '',
    reviewModel: 'gemini-4-neon-xhigh',
    shardModel: 'gemini-4-hydrogen-low',
    testShards: 0,
    timeout: 2700,
    shardTimeout: 1200,
    cliPath: '',
    pushUrl: '',
  },
  openai: {
    model: '',
    effort: '',
    environmentsFile: '',
    cliPath: '',
    codexHome: '',
    quotaStop: 98,
  },
  orchestrate: {
    humanReview: false,
  },
  release: {
    approvers: [],
    promote: 'maintainer',
    hosting: 'vercel',
    productionUrl: '',
    smokeRoutes: ['/'],
    uiTriggerPaths: [
      '\\.(css|scss)$',
      '(^|/)(layout|header|nav|navigation)[^/]*\\.[cm]?[jt]sx?$',
      '(^|/)[^/]*feature-?flags?[^/]*$',
      '(^|/)locales?/',
    ],
    announce: '',
    tracker: '',
    pushUrl: '',
  },
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function merge(base, over) {
  const out = { ...base }
  for (const [key, value] of Object.entries(over || {})) {
    if (key.startsWith('_')) continue // "_comment" style notes in the settings file
    out[key] = isObject(value) && isObject(base[key]) ? merge(base[key], value) : value
  }
  return out
}

function expandHome(p) {
  if (typeof p !== 'string' || !p) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2))
  return p
}

function configPath(env = process.env) {
  return env.SHIP_CONFIG ? path.resolve(expandHome(env.SHIP_CONFIG)) : path.join(os.homedir(), '.ship', 'config.json')
}

function loadConfig(env = process.env) {
  const file = configPath(env)
  let user = {}
  if (fs.existsSync(file)) {
    try {
      user = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (err) {
      throw new Error(`${file} is not valid JSON: ${err.message}`)
    }
  } else if (env.SHIP_CONFIG) {
    throw new Error(`SHIP_CONFIG names a file that does not exist: ${file}`)
  }
  const cfg = merge(structuredClone(DEFAULTS), user) // a copy: the derived values below must never touch DEFAULTS
  cfg.stateDir = path.resolve(expandHome(cfg.stateDir))
  cfg.runsDir = path.join(cfg.stateDir, 'runs')
  cfg.tasksDir = path.join(cfg.stateDir, 'tasks')
  cfg.knownIssuesFile = cfg.knownIssuesFile ? path.resolve(expandHome(cfg.knownIssuesFile)) : path.join(cfg.stateDir, 'known-issues.md')
  // Working folders of the sibling skills (spec, audit, orchestrate, release). A relative value (for example
  // docs/specs) stays relative: those skills read it from the main checkout.
  for (const [key, name] of [['specsDir', 'specs'], ['auditsDir', 'audits'], ['campaignsDir', 'campaigns'], ['releasesDir', 'releases']]) {
    cfg[key] = cfg[key] ? expandHome(cfg[key]) : path.join(cfg.stateDir, name)
  }
  cfg.sharedNodeModules = expandHome(cfg.sharedNodeModules)
  cfg.typescriptPath = cfg.typescriptPath ? path.resolve(expandHome(cfg.typescriptPath)) : ''
  cfg.claude.apexStateFile = cfg.claude.apexStateFile ? path.resolve(expandHome(cfg.claude.apexStateFile)) : ''
  cfg.google.accountsFile = cfg.google.accountsFile
    ? path.resolve(expandHome(cfg.google.accountsFile))
    : path.join(cfg.stateDir, 'google-accounts.json')
  cfg.google.cliPath = expandHome(cfg.google.cliPath)
  cfg.openai.environmentsFile = cfg.openai.environmentsFile
    ? path.resolve(expandHome(cfg.openai.environmentsFile))
    : path.join(cfg.stateDir, 'openai-environments.json')
  cfg.openai.cliPath = expandHome(cfg.openai.cliPath)
  cfg.merge.allowedBase = cfg.merge.allowedBase || cfg.baseBranch
  cfg.baseRef = `${cfg.remote}/${cfg.baseBranch}`
  cfg.configFile = fs.existsSync(file) ? file : ''
  return cfg
}

function get(cfg, dotted) {
  return String(dotted)
    .split('.')
    .reduce((value, key) => (value !== undefined && value !== null ? value[key] : undefined), cfg)
}

if (require.main === module) {
  try {
    const cfg = loadConfig()
    const [cmd, key] = process.argv.slice(2)
    if (cmd === 'get') {
      const value = get(cfg, key)
      if (value === undefined) throw new Error(`unknown setting: ${key}`)
      process.stdout.write(typeof value === 'string' ? `${value}\n` : `${JSON.stringify(value)}\n`)
    } else if (!cmd) {
      process.stdout.write(`${JSON.stringify(cfg, null, 2)}\n`)
    } else {
      throw new Error('usage: node ship-config.cjs [get <key>]')
    }
  } catch (err) {
    process.stderr.write(`ship-config: ${err.message}\n`)
    process.exitCode = 1
  }
}

module.exports = { DEFAULTS, loadConfig, get, merge, expandHome, configPath }

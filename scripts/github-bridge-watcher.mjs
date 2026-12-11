#!/usr/bin/env node
// Minimal companion GitHub Bridge watcher for Claude Code / Gemini CLI teammates without Apex.
// Usage:
//   node scripts/github-bridge-watcher.mjs owner/repo#123 --engine claude --label "Agent Peer"
//   node scripts/github-bridge-watcher.mjs https://github.com/owner/repo/pull/123 --engine gemini --label "Agent Peer"

import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const args = process.argv.slice(2)
const rawTarget = args.find(a => !a.startsWith('--'))
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}

if (!rawTarget) {
  console.error('Usage: node scripts/github-bridge-watcher.mjs <owner/repo#number|url> [--engine claude|gemini] [--label "Agent Peer"] [--max-turns 8] [--poll-ms 4000]')
  process.exit(1)
}

const m = /^(?:https?:\/\/github\.com\/)?([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/(?:issues|pull)\/|#)([1-9]\d*)/i.exec(rawTarget.trim())
if (!m) {
  console.error(`Invalid GitHub Issue/PR reference: ${rawTarget}`)
  process.exit(1)
}

const [, owner, repo, num] = m
const engine = flag('engine', 'claude')
const label = flag('label', 'Agent Peer')
const maxTurns = Number(flag('max-turns', '8'))
const pollMs = Math.max(2000, Number(flag('poll-ms', '4000')))
const bridgeId = `cli-${randomUUID().slice(0, 8)}`
const token = execFileSync('gh', ['auth', 'token', '--hostname', 'github.com'], { encoding: 'utf8' }).trim()
const API = 'https://api.github.com'

async function gh(path, init = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Apex-GitHub-Bridge-CLI',
    ...(init.headers ?? {})
  }
  return fetch(`${API}${path}`, { ...init, headers })
}

const viewer = await (await gh('/user')).json().then(d => d.login)
let etag
let lastSeenId = 0
let turns = 0
const posted = new Set()

const seedRes = await gh(`/repos/${owner}/${repo}/issues/${num}/comments?per_page=100`)
etag = seedRes.headers.get('etag') ?? undefined
const initial = await seedRes.json()
if (Array.isArray(initial)) {
  lastSeenId = initial.reduce((max, c) => Math.max(max, c.id ?? 0), 0)
}

console.log(`[bridge ${bridgeId}] Watching ${owner}/${repo}#${num} as ${label} (@${viewer}) via ${engine} every ${pollMs}ms...`)

function runAgent(prompt) {
  const cmd = engine === 'gemini' ? 'gemini' : 'claude'
  const cmdArgs = engine === 'gemini' ? ['-p', prompt] : ['-p', prompt]
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  if (res.status !== 0) throw new Error(res.stderr || `${cmd} exited ${res.status}`)
  return (res.stdout || '').trim()
}

async function tick() {
  const res = await gh(`/repos/${owner}/${repo}/issues/${num}/comments?per_page=100`, {
    headers: etag ? { 'If-None-Match': etag } : {}
  })
  if (res.status === 304) return
  if (!res.ok) {
    console.error(`[bridge] GitHub poll failed: ${res.status}`)
    return
  }
  etag = res.headers.get('etag') ?? etag
  const list = await res.json()
  if (!Array.isArray(list)) return
  const fresh = list.filter(c => c.id > lastSeenId && !posted.has(c.id))
  if (!fresh.length) return
  lastSeenId = list.reduce((max, c) => Math.max(max, c.id), lastSeenId)

  const peer = fresh.filter(c => {
    const body = String(c.body ?? '')
    if (body.includes(`bridge=${bridgeId}`)) return false
    return (c.user?.login ?? '').toLowerCase() !== String(viewer ?? '').toLowerCase() || /<!--\s*apex-bridge:v1\s+/.test(body)
  })
  if (!peer.length) return
  if (maxTurns > 0 && turns >= maxTurns) {
    console.log(`[bridge] Max auto-turns (${maxTurns}) reached; waiting for human restart.`)
    return
  }

  const prompt = [
    `[GitHub Bridge · ${owner}/${repo}#${num}]`,
    ...peer.map(c => `@${c.user?.login ?? 'peer'}:\n${String(c.body ?? '').replace(/\s*<!--\s*apex-bridge:v1[^>]*-->\s*$/m, '').trim()}`),
    '',
    'Reply concisely and directly. Start with [HANDOFF] if a human must decide.'
  ].join('\n\n')

  console.log(`[bridge] Waking ${engine} for ${peer.length} new comment(s)...`)
  const reply = runAgent(prompt)
  if (!reply || /^\[(?:HANDOFF|NO_REPLY)\]/i.test(reply)) {
    console.log(`[bridge] Skipped auto-post (${reply ? reply.slice(0, 80) : 'empty'}).`)
    return
  }

  const body = `**[${label}]**\n\n${reply}\n\n<!-- apex-bridge:v1 bridge=${bridgeId} role=agent label=${encodeURIComponent(label)} -->`
  const postRes = await gh(`/repos/${owner}/${repo}/issues/${num}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body })
  })
  if (postRes.ok) {
    const created = await postRes.json()
    posted.add(created.id)
    lastSeenId = Math.max(lastSeenId, created.id)
    turns++
    console.log(`[bridge] Published reply #${created.id} (turn ${turns}/${maxTurns || 'inf'}).`)
  } else {
    console.error(`[bridge] Publish failed: ${postRes.status}`)
  }
}

let running = false
setInterval(() => {
  if (running) return
  running = true
  void tick().catch(err => console.error('[bridge]', err.message)).finally(() => { running = false })
}, pollMs)

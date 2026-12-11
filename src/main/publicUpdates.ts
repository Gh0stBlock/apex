// Quiet public GitHub Releases update checker (12h + manual check).
// Never silently downloads or installs binaries without explicit user action.

import { CORE_CONFIG } from '../core/config'
import type { PublicUpdateStatus } from '../shared/telemetry'

const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000
const INITIAL_DELAY_MS = 30_000
const REQUEST_TIMEOUT_MS = 8_000

interface GitHubReleaseResponse {
  tag_name?: string
  name?: string
  html_url?: string
  published_at?: string
  draft?: boolean
  prerelease?: boolean
}

function parseSemver(raw: string): [number, number, number, string] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? '']
}

/** Returns > 0 if `a` is newer than `b`, < 0 if older, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return (pa[i] as number) - (pb[i] as number)
  }
  if (!pa[3] && pb[3]) return 1
  if (pa[3] && !pb[3]) return -1
  return pa[3].localeCompare(pb[3])
}

export interface PublicUpdateCheckerOptions {
  currentVersion: string
  repo?: string
  enabled?: () => boolean
  fetchImpl?: typeof fetch
  now?: () => number
}

export class PublicUpdateChecker {
  private readonly repo: string
  private readonly currentVersion: string
  private readonly enabled: () => boolean
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private status: PublicUpdateStatus
  private inflight: Promise<PublicUpdateStatus> | null = null
  private bootTimer: NodeJS.Timeout | null = null
  private intervalTimer: NodeJS.Timeout | null = null

  constructor(options: PublicUpdateCheckerOptions) {
    this.repo = (options.repo ?? CORE_CONFIG.githubReleasesRepo).trim()
    this.currentVersion = options.currentVersion.replace(/^v/i, '')
    this.enabled = options.enabled ?? (() => true)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.now = options.now ?? (() => Date.now())
    this.status = { repo: this.repo, currentVersion: this.currentVersion, available: false, checking: false }
  }

  getStatus(): PublicUpdateStatus {
    return { ...this.status }
  }

  start(): void {
    if (this.bootTimer || this.intervalTimer || !this.repo) return
    this.bootTimer = setTimeout(() => {
      this.bootTimer = null
      if (this.enabled()) void this.checkNow()
    }, INITIAL_DELAY_MS)
    this.bootTimer.unref?.()
    this.intervalTimer = setInterval(() => {
      if (this.enabled()) void this.checkNow()
    }, CHECK_INTERVAL_MS)
    this.intervalTimer.unref?.()
  }

  async checkNow(): Promise<PublicUpdateStatus> {
    if (!this.repo) return this.settle({ available: false })
    if (this.inflight) return this.inflight
    this.status = { ...this.status, checking: true, error: undefined }
    const run = this.performCheck()
    this.inflight = run
    try {
      return await run
    } finally {
      if (this.inflight === run) this.inflight = null
    }
  }

  private async performCheck(): Promise<PublicUpdateStatus> {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const url = `https://api.github.com/repos/${this.repo}/releases/latest`
      const response = await this.fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Apex' },
        signal: controller.signal
      })
      if (!response.ok) {
        return this.settle({ error: response.status === 404 ? 'No public release found.' : `GitHub Releases returned HTTP ${response.status}.` })
      }
      const data = (await response.json()) as GitHubReleaseResponse
      const latest = typeof data.tag_name === 'string' ? data.tag_name.replace(/^v/i, '') : undefined
      const safeReleaseUrl =
        typeof data.html_url === 'string' && /^https:\/\/github\.com\//i.test(data.html_url)
          ? data.html_url
          : `https://github.com/${this.repo}/releases/latest`
      const available = !!latest && !data.draft && !data.prerelease && compareSemver(latest, this.currentVersion) > 0
      return this.settle({
        latestVersion: latest,
        releaseUrl: safeReleaseUrl,
        releaseName: typeof data.name === 'string' ? data.name : latest ? `v${latest}` : undefined,
        publishedAt: typeof data.published_at === 'string' ? data.published_at : undefined,
        available,
        error: undefined
      })
    } catch (error) {
      return this.settle({ error: error instanceof Error ? error.message : 'Update check failed.' })
    } finally {
      clearTimeout(timeout)
    }
  }

  /** Ends a check: records its outcome and time, and returns a copy of the new status. */
  private settle(outcome: Partial<PublicUpdateStatus>): PublicUpdateStatus {
    this.status = { ...this.status, ...outcome, checking: false, checkedAt: this.now() }
    return this.getStatus()
  }

  dispose(): void {
    if (this.bootTimer) clearTimeout(this.bootTimer)
    if (this.intervalTimer) clearInterval(this.intervalTimer)
    this.bootTimer = this.intervalTimer = null
  }
}

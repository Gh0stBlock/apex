import { describe, expect, it, vi } from 'vitest'
import { compareSemver, PublicUpdateChecker } from '../src/main/publicUpdates'

describe('compareSemver', () => {
  it('compares release and prerelease versions accurately', () => {
    expect(compareSemver('0.6.0', '0.5.133')).toBeGreaterThan(0)
    expect(compareSemver('v0.5.133', '0.5.133')).toBe(0)
    expect(compareSemver('0.5.132', '0.5.133')).toBeLessThan(0)
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0)
  })
})

describe('PublicUpdateChecker', () => {
  it('detects a newer GitHub Release without silently downloading anything', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.6.0',
      name: 'Apex v0.6.0',
      html_url: 'https://github.com/Gh0stBlock/apex/releases/tag/v0.6.0',
      published_at: '2026-12-10T12:00:00Z',
      draft: false,
      prerelease: false
    }), { status: 200 }))

    const checker = new PublicUpdateChecker({
      currentVersion: '0.5.133',
      repo: 'Gh0stBlock/apex',
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => 1700000000000
    })

    const status = await checker.checkNow()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(status.available).toBe(true)
    expect(status.latestVersion).toBe('0.6.0')
    expect(status.releaseUrl).toBe('https://github.com/Gh0stBlock/apex/releases/tag/v0.6.0')
    expect(status.checkedAt).toBe(1700000000000)
    expect(status.error).toBeUndefined()
  })

  it('reports up-to-date when latest release matches or is older', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      tag_name: 'v0.5.133',
      html_url: 'https://github.com/Gh0stBlock/apex/releases/tag/v0.5.133'
    }), { status: 200 }))

    const checker = new PublicUpdateChecker({
      currentVersion: '0.5.133',
      repo: 'acme/fork',
      fetchImpl: fetchMock as unknown as typeof fetch
    })

    const status = await checker.checkNow()
    expect(status.available).toBe(false)
    expect(status.repo).toBe('acme/fork')
  })

  it('handles HTTP 404 and network errors gracefully', async () => {
    const checker404 = new PublicUpdateChecker({
      currentVersion: '0.5.133',
      repo: 'acme/private-repo',
      fetchImpl: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch
    })
    const status404 = await checker404.checkNow()
    expect(status404.available).toBe(false)
    expect(status404.error).toContain('No public release found')

    const checkerNet = new PublicUpdateChecker({
      currentVersion: '0.5.133',
      repo: 'acme/offline',
      fetchImpl: (async () => { throw new Error('offline') }) as unknown as typeof fetch
    })
    const statusNet = await checkerNet.checkNow()
    expect(statusNet.available).toBe(false)
    expect(statusNet.error).toBe('offline')
  })
})

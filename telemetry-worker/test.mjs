import test from 'node:test'
import assert from 'node:assert/strict'
import worker, { MAX_BODY_BYTES, SUPPRESSION_THRESHOLD, suppressSmallCells, validateTier0, validateTier1 } from './src/index.ts'

function validTier1(overrides = {}) {
  return {
    schema: 1,
    v: '0.6.0',
    os: '26',
    arch: 'arm64',
    lang: 'en',
    c: '2026-12',
    d: 1,
    w: 0,
    m: 0,
    providers: ['claude', 'codex'],
    accounts: '2',
    models: ['claude-opus', 'gpt-5'],
    modules: ['remote', 'githubBridge'],
    iphone: 'paired',
    agentChatPeople: '2-5',
    cloud: '1',
    autoSwitch: true,
    permDefault: 'acceptEdits',
    activity: '6-20',
    onboarding: 'done',
    crashes: { renderer: 0, main: 0, engineExit: 1, bridge: 0 },
    ...overrides
  }
}

test('GET /v1/update accepts valid Tier 0 query with and without counting flags', async () => {
  const points = []
  const env = {
    LATEST_VERSION: '0.6.1',
    TELEMETRY_AE: { writeDataPoint: (pt) => points.push(pt) }
  }

  const resWithCounts = await worker.fetch(
    new Request('https://t.apex.app/v1/update?v=0.6.0&arch=arm64&os=26&ch=stable&d=1&w=1&m=0&c=2026-12', {
      headers: { 'CF-Connecting-IP': '203.0.113.42', 'User-Agent': 'Secret-UA/99' }
    }),
    env
  )
  assert.equal(resWithCounts.status, 200)
  const manifest = await resWithCounts.json()
  assert.equal(manifest.latestVersion, '0.6.1')
  assert.equal(points.length, 1)
  assert.equal(JSON.stringify(points[0]).includes('203.0.113.42'), false)
  assert.equal(JSON.stringify(points[0]).includes('Secret-UA'), false)

  // Counting flags omitted (DNT / anonymousInstallCount=false): still serves update manifest, writes 0 data points.
  const resMinimal = await worker.fetch(
    new Request('https://t.apex.app/v1/update?v=0.6.0&arch=arm64&os=26&ch=stable'),
    env
  )
  assert.equal(resMinimal.status, 200)
  assert.equal(points.length, 1)
})

test('GET /v1/update rejects unknown query keys and PII fields', async () => {
  const res = await worker.fetch(
    new Request('https://t.apex.app/v1/update?v=0.6.0&arch=arm64&os=26&ch=stable&installId=abc123')
  )
  assert.equal(res.status, 400)
  const body = await res.json()
  assert.equal(body.error, 'unknown_key:installId')
})

test('POST /v1/usage accepts valid Tier 1 payload and never stores IP or User-Agent', async () => {
  const points = []
  const env = { TELEMETRY_AE: { writeDataPoint: (pt) => points.push(pt) } }
  const req = new Request('https://t.apex.app/v1/usage', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '198.51.100.77',
      'User-Agent': 'CustomUA/1.0'
    },
    body: JSON.stringify(validTier1())
  })
  req.cf = { country: 'FR' }

  const res = await worker.fetch(req, env)
  assert.equal(res.status, 204)
  assert.equal(points.length, 1)
  assert.ok(points[0].blobs.includes('FR'))
  assert.equal(JSON.stringify(points[0]).includes('198.51.100.77'), false)
  assert.equal(JSON.stringify(points[0]).includes('CustomUA'), false)
})

test('POST /v1/usage rejects unknown keys, PII, apexChats module, and bodies > 2 KB', async () => {
  const unknownKey = validateTier1(validTier1({ email: 'user@example.com' }))
  assert.equal(unknownKey.ok, false)
  assert.equal(unknownKey.error, 'unknown_key:email')

  const installId = validateTier1(validTier1({ installId: 'uuid-123' }))
  assert.equal(installId.ok, false)

  const devModule = validateTier1(validTier1({ modules: ['apexChats'] }))
  assert.equal(devModule.ok, false)

  const oversized = new Request('https://t.apex.app/v1/usage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(validTier1()) + ' '.repeat(MAX_BODY_BYTES + 10)
  })
  const resLarge = await worker.fetch(oversized)
  assert.equal(resLarge.status, 413)
})

test('GET /v1/stats suppresses every cell with count < 10', async () => {
  const rows = [
    { day: '2026-12-10', metric: 'version', bucket: '0.6.0', count: 42 },
    { day: '2026-12-10', metric: 'module', bucket: 'jarvis', count: 9 },
    { day: '2026-12-10', metric: 'module', bucket: 'remote', count: 10 },
    { day: '2026-12-10', metric: 'module', bucket: 'testWallet', count: 1 }
  ]
  assert.deepEqual(
    suppressSmallCells(rows).map((r) => [r.bucket, r.count]),
    [['0.6.0', 42], ['remote', 10]]
  )

  const env = {
    TELEMETRY_DB: {
      prepare() {
        return {
          bind() {
            return {
              async all() {
                return { results: rows }
              },
              async run() { return {} }
            }
          },
          async all() { return { results: rows } }
        }
      }
    }
  }
  const res = await worker.fetch(new Request('https://t.apex.app/v1/stats'), env)
  assert.equal(res.status, 200)
  const payload = await res.json()
  assert.equal(payload.suppressionThreshold, SUPPRESSION_THRESHOLD)
  assert.deepEqual(payload.rollups.map((r) => r.bucket), ['0.6.0', 'remote'])
})

test('validateTier0 rejects invalid cohort or flags', () => {
  assert.equal(validateTier0(new URLSearchParams('v=0.6.0&arch=arm64&os=26&ch=stable&c=2026-12-10')).ok, false)
  assert.equal(validateTier0(new URLSearchParams('v=0.6.0&arch=arm64&os=26&ch=stable&d=2')).ok, false)
})

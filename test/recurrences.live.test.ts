import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Accounts } from '../src/main/accounts'
import { Recurrences } from '../src/main/recurrences'
import { Store } from '../src/main/store'

it.skipIf(process.env.APEX_LIVE_ROUTINES !== '1')('reads real cloud routines and connector options through the official CLI without a model', async () => {
  const store = new Store(mkdtempSync(join(tmpdir(), 'apex-routine-live-')))
  const accounts = new Accounts(store, () => undefined)
  const auth = await accounts.authStatus(null)
  expect(auth?.loggedIn).toBe(true)
  store.state.accounts = [{ id: 'cli', kind: 'cli', configDir: null, label: 'Native CLI', letter: 'J', color: '#000', ...auth, loggedIn: true }]
  const service = new Recurrences(accounts)
  try {
    const result = await service.cloud('cli')
    expect(Array.isArray(result.tasks)).toBe(true)
    expect(result.tasks.every((task) => task.source === 'cloud' && task.accountId === 'cli')).toBe(true)
    const options = await service.options('cli')
    expect(options.connectors.every((connector) => connector.url.startsWith('https:'))).toBe(true)
    console.log('Native routine metadata:', JSON.stringify({count:result.tasks.length,connectors:options.connectors.map((connector)=>connector.name),connectorError:options.connectorError}))
  } finally {service.dispose()}
}, 110000)

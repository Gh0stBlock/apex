import {afterEach,expect,it,vi} from 'vitest'
import {childEnv,resolveUserDataDir} from '../src/main/env'
afterEach(()=>vi.unstubAllEnvs())
it('does not inherit another inference route, credential descriptor or remote mode into a selected Claude account',async()=>{
  for(const name of ['ANTHROPIC_BASE_URL','ANTHROPIC_API_KEY','ANTHROPIC_CUSTOM_HEADERS','CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR','CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_USE_GATEWAY','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_REMOTE'])vi.stubEnv(name,'fixture-only')
  const env=await childEnv('/fixture/profile')
  expect(env.CLAUDE_CONFIG_DIR).toBe('/fixture/profile');expect(env.DISABLE_AUTOUPDATER).toBe('1')
  expect(Object.keys(env).some(key=>key.startsWith('ANTHROPIC_'))).toBe(false)
  for(const name of ['CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR','CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_USE_GATEWAY','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_REMOTE'])expect(env[name]).toBeUndefined()
})
it('keeps legacy Relais userData when iPhone remote, browser partitions, Google homes or state.json exist, and defaults fresh installs to Apex',()=>{
  expect(resolveUserDataDir('/appData',()=>false)).toBe('/appData/Apex')
  for(const entry of ['state.json','remote','google-accounts','Partitions']){
    expect(resolveUserDataDir('/appData',p=>p===`/appData/Relais/${entry}`)).toBe('/appData/Relais')
  }
})

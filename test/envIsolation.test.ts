import {afterEach,expect,it,vi} from 'vitest'
import {childEnv,codexEnv,resolveUserDataDir,setEngineEnv} from '../src/main/env'
import {scrubbedClaudeEnv} from '../src/main/apiKeyAccounts'
import {engineTelemetryEnv} from '../src/shared/telemetry'
afterEach(()=>{vi.unstubAllEnvs();setEngineEnv(()=>({}))})
it('passes the telemetry opt-outs to the local engines only while the switch is on',async()=>{
  const OPT_OUTS=['DISABLE_TELEMETRY','DISABLE_ERROR_REPORTING','CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'],prefs={silenceEngineTelemetry:false}
  for(const name of OPT_OUTS)vi.stubEnv(name,undefined)
  const before=await childEnv(null)
  setEngineEnv(()=>engineTelemetryEnv(prefs))
  expect(await childEnv(null)).toEqual(before);for(const name of OPT_OUTS)expect(before).not.toHaveProperty(name)
  prefs.silenceEngineTelemetry=true
  for(const env of [await childEnv('/fixture/profile'),await codexEnv('/fixture/profile')])for(const name of OPT_OUTS)expect(env[name]).toBe('1')
  prefs.silenceEngineTelemetry=false
  expect(await childEnv(null)).toEqual(before)
})
it('removes the same inherited variables for a subscription and for an API account',async()=>{
  const names=['ANTHROPIC_BASE_URL','CLAUDE_CODE_OAUTH_TOKEN','CLAUDECODE','CLAUDE_CODE_ENTRYPOINT','CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR','CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_USE_GATEWAY','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_REMOTE','CLAUDE_CODE_SUBAGENT_MODEL','CLAUDE_CODE_AUTO_COMPACT_WINDOW','NODE_CHANNEL_FD']
  for(const name of names)vi.stubEnv(name,'fixture-only')
  const subscription=await childEnv('/fixture/profile'),api=scrubbedClaudeEnv({...process.env,CLAUDE_CONFIG_DIR:'/fixture/profile'})
  for(const name of names){expect.soft(subscription[name],name).toBeUndefined();expect.soft(api[name],name).toBeUndefined()}
  expect(api.CLAUDE_CONFIG_DIR).toBe('/fixture/profile')
})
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

import {afterEach,expect,it,vi} from 'vitest'
import {childEnv,codexEnv,grokEnv,resolveUserDataDir,setEngineEnv} from '../src/main/env'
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
  for(const env of [await childEnv('/fixture/profile'),await codexEnv('/fixture/profile'),await grokEnv('/fixture/grok')])for(const name of OPT_OUTS)expect(env[name]).toBe('1')
  prefs.silenceEngineTelemetry=false
  expect(await childEnv(null)).toEqual(before)
})
it('isolates Grok OAuth and API key environments and scrubs unrelated provider keys',async()=>{
  for(const name of ['XAI_API_KEY','XAI_BASE_URL','GROK_HOME','GROK_AUTO_UPDATE','ANTHROPIC_API_KEY','OPENAI_API_KEY','CODEX_HOME'])vi.stubEnv(name,'leaked-value')
  const oauth=await grokEnv('/fixture/grok-oauth')
  expect(oauth.GROK_HOME).toBe('/fixture/grok-oauth')
  expect(oauth.GROK_DISABLE_AUTOUPDATER).toBe('1')
  expect(oauth.GROK_DISABLE_API_KEY_AUTH).toBe('1')
  expect(oauth.XAI_API_KEY).toBeUndefined()
  expect(oauth.XAI_BASE_URL).toBeUndefined()
  expect(oauth.ANTHROPIC_API_KEY).toBeUndefined()
  expect(oauth.OPENAI_API_KEY).toBeUndefined()
  const api=await grokEnv('/fixture/grok-api',{apiKey:'xai-secret-test-key'})
  expect(api.GROK_HOME).toBe('/fixture/grok-api')
  expect(api.GROK_DISABLE_AUTOUPDATER).toBe('1')
  expect(api.GROK_DISABLE_API_KEY_AUTH).toBeUndefined()
  expect(api.XAI_API_KEY).toBe('xai-secret-test-key')
  expect(api.ANTHROPIC_API_KEY).toBeUndefined()
  expect(api.OPENAI_API_KEY).toBeUndefined()
  const claude=await childEnv('/fixture/claude')
  expect(claude.XAI_API_KEY).toBeUndefined()
  expect(claude.GROK_HOME).toBeUndefined()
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

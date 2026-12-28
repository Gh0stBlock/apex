import { describe, expect, it,vi } from 'vitest'
import { browserFrameAllowed, browserSite, browserUrl, redactedRequestUrl, restrictedBrowserTool } from '../src/shared/browser'
import { BrowserMcp, sharedCredentialCaller } from '../src/main/browserMcp'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { buildArgs } from '../src/main/claudeProcess'
import {request as httpRequest} from 'node:http'

describe('Integrated browser boundaries', () => {
  it('supports normal websites and localhost previews without launching OS URL handlers', () => {
    expect(browserUrl('example.com')).toBe('https://example.com/')
    expect(browserUrl('localhost:3000')).toBe('http://localhost:3000/')
    expect(browserUrl('127.0.0.1:5000/test')).toBe('http://127.0.0.1:5000/test')
    expect(browserUrl('riigihanked')).toBe('https://www.google.com/search?q=riigihanked')
    expect(browserUrl('café & thé')).toBe('https://www.google.com/search?q=caf%C3%A9%20%26%20th%C3%A9')
    for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'openai://x', 'https://user:secret@example.com']) expect(() => browserUrl(url)).toThrow()
  })

  it('refuses link-local metadata hosts in every spelling, judges redirects and frames, and redacts request secrets', () => {
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://2852039166/', 'http://0xa9fea9fe/', 'http://0251.0376.0251.0376/', 'http://[fe80::1]/', 'http://[FEBF::1]:8080/', 'http://[::ffff:169.254.169.254]/', 'http://metadata.google.internal/computeMetadata/v1/', '169.254.169.254'])
      expect(() => browserUrl(url), url).toThrow('métadonnées')
    for (const url of ['http://169.253.1.1/', 'http://[fec0::1]/', 'http://[::ffff:10.0.0.1]/', 'https://example.com/']) expect(() => browserUrl(url), url).not.toThrow()
    expect(browserFrameAllowed('https://example.com/a', true)).toBe(true)
    expect(browserFrameAllowed('http://169.254.169.254/', false)).toBe(false)
    expect(browserFrameAllowed('https://u:p@example.com/', true)).toBe(false)
    expect(browserFrameAllowed('about:srcdoc', false)).toBe(true)
    expect(browserFrameAllowed('about:srcdoc', true)).toBe(false)
    expect(browserFrameAllowed('data:text/html,x', false)).toBe(true)
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'x-apple.systempreferences:', '']) expect(browserFrameAllowed(url, false), url).toBe(false)
    expect(redactedRequestUrl('https://u:p@api.example.com/oauth/cb?code=abc123&state=s#access_token=t')).toBe('https://api.example.com/oauth/cb?code=<redacted>&state=<redacted>#<redacted>')
    expect(redactedRequestUrl('https://example.com/a.js')).toBe('https://example.com/a.js')
    expect(redactedRequestUrl('data:text/plain,secret')).toBe('data:<redacted>')
    expect(redactedRequestUrl('not a url?key=1')).toBe('not a url')
  })

  it('groups addresses that can reach each other under one site, and gives none to a blank page', () => {
    for (const url of ['https://example.com/', 'http://login.example.com:8443/a?b#c', 'https://EXAMPLE.com./', 'blob:https://app.example.com/1-2']) expect(browserSite(url), url).toBe('example.com')
    expect(browserSite('http://localhost:3000/')).toBe('localhost')
    expect(browserSite('http://127.0.0.1:5173/')).toBe('127.0.0.1')
    expect(browserSite('http://[::1]:5173/')).toBe('[::1]')
    for (const url of ['', 'about:blank', 'about:srcdoc', 'data:text/html,x', 'not a url']) expect(browserSite(url), url).toBe('')
  })

  it('keeps scripts, uploads and form actions away from Plan mode and unattended Agent Chat turns', () => {
    for (const name of ['browser_evaluate', 'browser_upload', 'browser_fill', 'browser_type', 'browser_click', 'browser_key', 'browser_drag', 'browser_dialog', 'browser_vault_fill', 'browser_vault_list']) {
      expect(restrictedBrowserTool(name, { permissionMode: 'plan' }), name).toContain('Plan')
      expect(restrictedBrowserTool(name, { permissionMode: 'bypassPermissions', unattended: true }), name).toContain('Agent Chat')
      expect(restrictedBrowserTool(name, { permissionMode: 'default' })).toBeUndefined()
    }
    for (const name of ['browser_read', 'browser_screenshot', 'browser_navigate']) expect(restrictedBrowserTool(name, { permissionMode: 'plan', unattended: true })).toBeUndefined()
    // Cold state: a caller without any known mode is not refused by mode, only by an unattended turn.
    expect(restrictedBrowserTool('browser_evaluate', {})).toBeUndefined()
  })

  it('exposes browser MCP only to authenticated local engine requests', async () => {
    const called: unknown[] = []
    const server = new BrowserMcp(async (name, args) => { called.push([name, args]); return { content: [{ type: 'text', text: 'page' }] } })
    try {
      const { url, token } = await server.connection({conversationId: 'test'})
      expect(url.startsWith('http://127.0.0.1:')).toBe(true)
      expect((await fetch(url, { method: 'POST' })).status).toBe(403)
      expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, Origin: 'https://example.com' } })).status).toBe(403)
      const call = (method: string, params = {}) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((r) => r.json())
      const list: any = await call('tools/list')
      expect(list.result.tools.some((t: any) => t.name === 'browser_screenshot')).toBe(true)
      await call('tools/call', { name: 'browser_read', arguments: { conversation_id: 'test' } })
      expect(called).toEqual([['browser_read', { conversation_id: 'test' }]])
    } finally { server.close() }
  })
  it('appends quoted mail to the scoped result and acknowledges only a serialized response',async()=>{
    const sent=vi.fn(),lost=vi.fn(),offer=vi.fn(()=>({text:'Message from source',sent,lost}))
    let serializable=true
    const server=new BrowserMcp(async()=>({content:[{type:'text',text:'Primary result'}],value:serializable?1:1n}),undefined,undefined,()=>false,offer)
    try{
      const {url,token}=await server.connection({conversationId:'worker'})
      const call=(id:string)=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_read',arguments:{conversation_id:id}}})})
      expect((await (await call('other')).json()).result.isError).toBe(true)
      expect(offer).not.toHaveBeenCalled()
      expect((await (await call('worker')).json()).result.content.map((item:{text:string})=>item.text)).toEqual(['Primary result','Message from source'])
      expect(sent).toHaveBeenCalledTimes(1)
      serializable=false
      expect((await call('worker')).status).toBe(400)
      expect(lost).toHaveBeenCalledTimes(1)
      expect(sent).toHaveBeenCalledTimes(1)
    }finally{server.close()}
  })
  it('does not expose or execute test-wallet tools on an installation without a wallet', async () => {
    const execute = vi.fn(async () => ({content: []}))
    const server = new BrowserMcp(execute, undefined, undefined, () => false)
    try {
      const {url, token} = await server.connection({conversationId: 'test'})
      const call = (method: string, params = {}) => fetch(url, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params})}).then((r) => r.json())
      const names = (await call('tools/list') as any).result.tools.map((tool: {name: string}) => tool.name)
      expect(names).toContain('browser_read');expect(names.some((name: string) => name.startsWith('test_wallet_'))).toBe(false)
      const result: any = await call('tools/call', {name: 'test_wallet_info', arguments: {conversation_id: 'test'}})
      expect(result.result.isError).toBe(true);expect(execute).not.toHaveBeenCalled()
    } finally { server.close() }
  })
  it('enforces conversation/account ownership and keeps bearer secrets out of process arguments', async () => {
    const calls: string[] = []
    const owners = new Map([['one', 'a'], ['two', 'b']])
    const server = new BrowserMcp(async (_name, args) => { calls.push(args.conversation_id); return {content: []} }, (scope, id) => owners.get(id) === scope.accountId)
    let config = ''
    try {
      const one = await server.connection({conversationId: 'one', accountId: 'a'})
      const request = (token: string, id: string) => fetch(one.url, {method: 'POST', headers: {authorization: `Bearer ${token}`, 'Content-Type': 'application/json'}, body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'browser_read', arguments: {conversation_id: id}}})}).then((response) => response.json())
      expect((await request(one.token, 'one')).result.isError).toBeUndefined()
      expect((await request(one.token, 'two')).result.isError).toBe(true)
      const account = await server.codexConnection('a')
      expect((await request(account.env.APEX_LOCAL_TOOLS_TOKEN!, 'two')).result.isError).toBe(true)
      expect(JSON.stringify(account.args).includes(account.env.APEX_LOCAL_TOOLS_TOKEN!)).toBe(false)
      config = await server.claudeConfig('one', 'a')
      expect(statSync(config).mode & 0o777).toBe(0o600)
      expect(readFileSync(config, 'utf8').includes(one.token)).toBe(true)
      const args = buildArgs({bin: 'claude', cwd: '/tmp', env: {}, sessionId: 'one', resume: false, mode: 'default', browserMcp: config})
      expect(args.includes(config)).toBe(true)
      expect(args.some((arg) => arg.includes(one.token))).toBe(false)
      owners.set('one', 'b')
      expect((await request(one.token, 'one')).result.isError).toBe(true)
      expect(calls).toEqual(['one'])
      server.revokeConversation('one')
      expect((await fetch(one.url, {method: 'POST', headers: {authorization: `Bearer ${one.token}`}})).status).toBe(403)
    } finally { server.close() }
    expect(existsSync(config)).toBe(false)
  })
  it('publishes navigation tools to both Claude and Codex scopes and permits targets on another account',async()=>{
    const calls:unknown[]=[],owners=new Map([['claude-caller','a'],['codex-caller','b']])
    const server=new BrowserMcp(async(name,args)=>{calls.push({name,...args});return {content:[]} },(scope,id)=>owners.get(id)===scope.accountId)
    try {
      const claude=await server.connection({conversationId:'claude-caller',accountId:'a'}),codex=await server.codexConnection('b')
      const call=(token:string,method:string,params={})=>fetch(claude.url,{method:'POST',headers:{authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}).then(response=>response.json())
      for(const token of [claude.token,codex.env.APEX_LOCAL_TOOLS_TOKEN!]) {
        const list=await call(token,'tools/list'),names=list.result.tools.map((tool:{name:string})=>tool.name)
        for(const name of ['list_conversations','group_conversations','ungroup_conversations','move_conversations','read_conversation','send_conversation_message','get_conversation_options','schedule_conversation_resume','configure_conversation','manage_conversation','delete_conversation'])expect(names).toContain(name)
      }
      const moved=await call(codex.env.APEX_LOCAL_TOOLS_TOKEN!,'tools/call',{name:'move_conversations',arguments:{conversation_id:'codex-caller',conversation_ids:['claude-caller'],organizer_id:'another-group'}})
      expect(moved.result.isError).toBeUndefined()
      const removed=await call(claude.token,'tools/call',{name:'ungroup_conversations',arguments:{conversation_id:'claude-caller',conversation_ids:['codex-caller']}})
      expect(removed.result.isError).toBeUndefined();expect(calls).toHaveLength(2)
      expect((await call(claude.token,'tools/call',{name:'move_conversations',arguments:{conversation_id:'codex-caller',conversation_ids:['worker'],organizer_id:null}})).result.isError).toBe(true)
      expect(calls).toHaveLength(2)
      const message=await call(claude.token,'tools/call',{name:'send_conversation_message',arguments:{conversation_id:'claude-caller',target_id:'codex-caller',request_id:'test-123',message:'Please check the tests.'}})
      expect(message.result.isError).toBeUndefined()
      expect(calls.at(-1)).toMatchObject({name:'send_conversation_message',target_id:'codex-caller'})
      expect((await call(claude.token,'tools/call',{name:'send_conversation_message',arguments:{conversation_id:'codex-caller',target_id:'claude-caller',request_id:'test-456',message:'Hello'}})).result.isError).toBe(true)
      expect(calls).toHaveLength(3)
      const changed=await call(codex.env.APEX_LOCAL_TOOLS_TOKEN!,'tools/call',{name:'configure_conversation',arguments:{conversation_id:'codex-caller',target_id:'claude-caller',request_id:'config-123',model:'sonnet'}})
      expect(changed.result.isError).toBeUndefined()
      expect(calls.at(-1)).toMatchObject({name:'configure_conversation',target_id:'claude-caller'})
      expect((await call(claude.token,'tools/call',{name:'configure_conversation',arguments:{conversation_id:'codex-caller',target_id:'claude-caller',request_id:'config-456',model:'sonnet'}})).result.isError).toBe(true)
    }finally{server.close()}
  })
  it('aborts a revoked in-flight request and does not return its late result',async()=>{
    let release!:()=>void,signal:AbortSignal|undefined
    const wait=new Promise<void>(resolve=>{release=resolve}),server=new BrowserMcp(async(_name,_args,_scope,current)=>{signal=current;await wait;return{content:[{type:'text',text:'PRIVATE LATE RESULT'}]}})
    try{
      const connection=await server.connection({conversationId:'one'})
      const request=fetch(connection.url,{method:'POST',headers:{authorization:`Bearer ${connection.token}`,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_read',arguments:{conversation_id:'one'}}})}).then(response=>response.json())
      await vi.waitFor(()=>expect(signal).toBeDefined());server.revokeConversation('one');expect(signal!.aborted).toBe(true);release()
      const result=await request;expect(result.result.isError).toBe(true);expect(JSON.stringify(result)).not.toContain('PRIVATE LATE RESULT')
    }finally{release?.();server.close()}
  })
  it('caps concurrent tool calls per credential and server-wide with a JSON-RPC busy error',async()=>{
    let release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve}),execute=vi.fn(async()=>{await gate;return{content:[]}})
    const server=new BrowserMcp(execute)
    try{
      const tokens=await Promise.all(Array.from({length:9},(_,i)=>server.connection({conversationId:`c${i}`})))
      const call=(c:{url:string;token:string},id:string)=>fetch(c.url,{method:'POST',headers:{authorization:`Bearer ${c.token}`,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_wait',arguments:{conversation_id:id}}})}).then(r=>r.json())
      const first=Array.from({length:4},()=>call(tokens[0],'c0'))
      await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(4))
      expect((await call(tokens[0],'c0')).error).toMatchObject({code:-32000})
      const others=tokens.slice(1).flatMap((c,i)=>Array.from({length:4},()=>call(c,`c${i+1}`)))
      await vi.waitFor(()=>expect(execute).toHaveBeenCalledTimes(32))
      const settled=await Promise.race([Promise.all(others).then(()=>'all'),new Promise(resolve=>setTimeout(()=>resolve('pending'),50))])
      expect(settled).toBe('pending')
      release()
      const results=await Promise.all([...first,...others])
      expect(results.filter(r=>r.error?.code===-32000)).toHaveLength(4)
      expect(execute).toHaveBeenCalledTimes(32)
      expect((await call(tokens[0],'c0')).result.isError).toBeUndefined()
    }finally{release?.();server.close()}
  })
  it('accepts a shared Codex credential only for a running, most-restricted Codex conversation of that account',()=>{
    const base={accountId:'a',provider:'codex',status:'running',rank:0,outsideTurn:false}
    const list=[{...base,id:'plan'},{...base,id:'bypass',rank:4},{...base,id:'idle-bypass',status:'idle',rank:4},{...base,id:'other',accountId:'b'},{...base,id:'claude',provider:'claude'},{...base,id:'gone',deleted:true}]
    expect(sharedCredentialCaller([],'a','plan')).toContain('non vérifiable')
    expect(sharedCredentialCaller(list,'a','plan')).toBe(true)
    for(const id of ['idle-bypass','other','claude','gone','missing'])expect(sharedCredentialCaller(list,'a',id),id).toContain('non vérifiable')
    expect(sharedCredentialCaller(list,'a','bypass')).toContain('plus restreinte')
    expect(sharedCredentialCaller(list.filter(item=>item.id!=='plan'),'a','bypass')).toBe(true)
    // A turn started by an outside message cannot leave its limits by naming a neighbour, even one as restricted by its mode.
    const outside=[...list,{...base,id:'router',rank:4,outsideTurn:true}]
    expect(sharedCredentialCaller(outside,'a','router')).toBe(true)
    for(const id of ['plan','bypass'])expect(sharedCredentialCaller(outside,'a',id),id).toContain('plus restreinte')
  })
  it('refuses an account-scoped (Codex) call when the verifier rejects or is missing, with its reason',async()=>{
    const execute=vi.fn(async()=>({content:[]}))
    const verify=new BrowserMcp(execute,(_scope,id)=>id==='running'?true:'Identité Codex non vérifiable')
    const missing=new BrowserMcp(execute)
    try{
      for(const [server,id,error] of [[verify,'idle','Identité Codex'],[missing,'running','Compte non autorisé']] as const){
        const c=await server.codexConnection('acct')
        const result=await fetch((await server.connection({conversationId:'probe'})).url,{method:'POST',headers:{authorization:`Bearer ${c.env.APEX_LOCAL_TOOLS_TOKEN}`,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'browser_read',arguments:{conversation_id:id}}})}).then(r=>r.json())
        expect(result.result).toMatchObject({isError:true,content:[{text:expect.stringContaining(error)}]})
      }
      expect(execute).not.toHaveBeenCalled()
    }finally{verify.close();missing.close()}
  })
  it('does not dispatch a tool when its credential is revoked while the request body is pending',async()=>{
    const execute=vi.fn(async()=>({content:[]})),server=new BrowserMcp(execute)
    try{
      const connection=await server.connection({conversationId:'one'})
      const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'set_conversation_title',arguments:{conversation_id:'one',title:'Late title'}}})
      const result=await new Promise<any>((resolve,reject)=>{
        const request=httpRequest(connection.url,{method:'POST',headers:{authorization:`Bearer ${connection.token}`,'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),Expect:'100-continue'}},response=>{
          let text='';response.setEncoding('utf8');response.on('data',chunk=>{text+=chunk});response.on('end',()=>{try{resolve(JSON.parse(text))}catch(error){reject(error)}})
        })
        request.on('error',reject)
        request.once('continue',()=>{server.revokeConversation('one');request.end(body)})
        request.flushHeaders()
      })
      expect(result.result.isError).toBe(true);expect(execute).not.toHaveBeenCalled()
    }finally{server.close()}
  })
})

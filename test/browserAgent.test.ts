import {expect,it} from 'vitest'
import {cleanUserAgent,clientHints,googleSignIn,mainWorldElement,modifierMask,PAGE_AGENT,pageCommand,parseKeyStroke,presentedHeaders,uploadAllowed} from '../src/main/browserAgent'
import {BROWSER_TOOLS} from '../src/main/browserMcp'
import {linkSync,mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRequire} from 'node:module'
const {JSDOM}=createRequire(import.meta.url)('jsdom')

it('parses any key and shortcut into trusted CDP keystrokes, including macOS editing commands',()=>{
  expect(parseKeyStroke('Enter','darwin')).toMatchObject({key:'Enter',code:'Enter',keyCode:13,text:'\r',modifiers:0})
  expect(parseKeyStroke('Shift+Tab','darwin')).toMatchObject({key:'Tab',modifiers:8})
  expect(parseKeyStroke('Meta+a','darwin')).toMatchObject({key:'a',code:'KeyA',modifiers:4,commands:['selectAll']})
  expect(parseKeyStroke('Meta+a','darwin').text).toBeUndefined()
  expect(parseKeyStroke('Meta+Shift+z','darwin').commands).toEqual(['redo'])
  expect(parseKeyStroke('Control+a','linux').commands).toBeUndefined()
  expect(parseKeyStroke('Control+Shift+K','darwin')).toMatchObject({key:'K',code:'KeyK',modifiers:10})
  for(const [value,key,keyCode] of [['PageDown','PageDown',34],['F5','F5',116],['Delete','Delete',46],['Home','Home',36],['ArrowLeft','ArrowLeft',37],['7','7',55],['/','/',191],['Space',' ',32]] as const)expect(parseKeyStroke(value)).toMatchObject({key,keyCode})
  for(const invalid of ['', 'Hyper+a', 'NotAKey', 'x'.repeat(50)])expect(()=>parseKeyStroke(invalid)).toThrow()
})
it('accepts only known modifier names',()=>{
  expect(modifierMask(['Shift','Meta'])).toBe(12);expect(modifierMask(undefined)).toBe(0)
  expect(()=>modifierMask(['Super'])).toThrow();expect(()=>modifierMask('Shift')).toThrow()
})
it('refuses credentials, keys and environment files for uploads',()=>{
  expect(uploadAllowed('/Users/me/Documents/receipt.pdf',[])).toBeUndefined()
  for(const path of ['/Users/me/app/.env.local','/Users/me/.env','/Users/me/.ssh/id_ed25519','/Users/me/key.pem','/Users/me/Library/Keychains/login.keychain-db','/Users/me/.claude/.credentials.json','/Users/me/.codex/auth.json','/Users/me/Library/Application Support/Apex/google-accounts/antigravity-1/home/.gemini/antigravity-cli/antigravity-oauth-token','relative.pdf'])expect(uploadAllowed(path,[])).toBeDefined()
  expect(uploadAllowed('/data/provider-keys/abliteration.bin',['/data/provider-keys/abliteration.bin'])).toBeDefined()
  // The unified denylist: cloud, GitHub, npm and database credentials, browser profiles, shell histories.
  for(const path of ['/Users/me/.aws/credentials','/Users/me/.config/gh/hosts.yml','/Users/me/.npmrc','/Users/me/.netrc','/Users/me/.git-credentials','/Users/me/.kube/config','/Users/me/.docker/config.json','/Users/me/.gnupg/private-keys-v1.d/a.key','/Users/me/.claude.json','/Users/me/.claude/settings.json','/Users/me/AuthKey_ABC.p8','/Users/me/vault.kdbx','/Users/me/app/prod.env','/Users/me/app/.envrc','/Users/me/.zsh_history','/Users/me/Library/Application Support/Google/Chrome/Default/Cookies','/Users/me/Library/Application Support/BraveSoftware/Brave-Browser/Default/Login Data'])expect(uploadAllowed(path,[]),path).toContain('sensible')
  for(const path of ['/Users/me/Documents/notes.md','/Users/me/code/app/src/config.ts','/Users/me/code/app/environment.md'])expect(uploadAllowed(path,[]),path).toBeUndefined()
})
it('builds syntactically valid page scripts and refuses malformed refs',()=>{
  expect(()=>new Function(`return ${PAGE_AGENT}`)).not.toThrow()
  expect(pageCommand('read',{firstRef:1})).toContain('"read",{"firstRef":1}')
  expect(()=>new Function(`return ${mainWorldElement('e12')}`)).not.toThrow()
  expect(()=>mainWorldElement('e1"]); alert(1); ("')).toThrow()
  expect(PAGE_AGENT).not.toContain('\u2014')
})
it('exposes the desktop-browser action set to agents',()=>{
  const names=BROWSER_TOOLS.map(tool=>tool.name)
  for(const name of ['browser_read','browser_screenshot','browser_click','browser_hover','browser_drag','browser_type','browser_fill','browser_key','browser_scroll','browser_upload','browser_evaluate','browser_wait','browser_viewport','browser_network','browser_dialog','browser_console','browser_navigate','browser_tabs','browser_vault_list','browser_vault_fill'])expect(names).toContain(name)
  const click=BROWSER_TOOLS.find(tool=>tool.name==='browser_click')!
  expect(Object.keys(click.inputSchema.properties)).toEqual(expect.arrayContaining(['ref','x','y','button','click_count','modifiers','force']))
  expect(click.inputSchema.required).toEqual(['conversation_id'])
})

it('refuses clipboard shortcuts, which would read or overwrite the user clipboard from a hidden tab',()=>{
  for(const key of ['Meta+v','Meta+c','Meta+x','Meta+Shift+v'])expect(()=>parseKeyStroke(key,'darwin')).toThrow('presse-papiers')
  for(const key of ['Control+v','Control+c','Shift+Insert'])expect(()=>parseKeyStroke(key,'linux')).toThrow('presse-papiers')
  expect(parseKeyStroke('Control+c','darwin').commands).toBeUndefined() // Interrupt in web terminals, not copy.
  expect(parseKeyStroke('Meta+a','darwin').commands).toEqual(['selectAll'])
})

it('judges the file an upload really opens: letter case, "..", symlinks and hard links',()=>{
  const root=mkdtempSync(join(realpathSync(process.env.TMPDIR ?? tmpdir()),'apex-upload-'))
  try{
    const secret=join(root,'auth-store.bin');writeFileSync(secret,'secret')
    const link=join(root,'invoice.pdf');symlinkSync(secret,link)
    const hard=join(root,'photo.png');linkSync(secret,hard)
    const ssh=join(root,'.ssh');mkdirSync(ssh);writeFileSync(join(ssh,'id_ed25519'),'key')
    const sshLink=join(root,'notes.txt');symlinkSync(join(ssh,'id_ed25519'),sshLink)
    expect(uploadAllowed(link,[secret])).toContain('protégé')
    expect(uploadAllowed(hard,[secret])).toContain('protégé')
    expect(uploadAllowed(join(root,'docs','..','auth-store.bin'),[secret])).toContain('protégé')
    expect(uploadAllowed(join(root,'AUTH-STORE.BIN'),[secret])).toContain('protégé')
    expect(uploadAllowed(sshLink,[])).toContain('sensible')
    expect(uploadAllowed('/Users/me/.SSH/id_ed25519',[])).toContain('sensible')
    expect(uploadAllowed('/Users/me/library/keychains/login.keychain-db',[])).toContain('sensible')
    const fine=join(root,'receipt.pdf');writeFileSync(fine,'ok')
    expect(uploadAllowed(fine,[secret])).toBeUndefined()
  }finally{rmSync(root,{recursive:true,force:true})}
})

function agentDom(html:string){
  const dom=new JSDOM(html,{runScripts:'outside-only',url:'https://example.com'}),w=dom.window
  Object.defineProperty(w.HTMLElement.prototype,'innerText',{get(this:HTMLElement){return this.textContent}})
  w.HTMLElement.prototype.scrollIntoView=()=>undefined
  w.HTMLElement.prototype.getBoundingClientRect=function(this:HTMLElement){
    const hidden=this.hasAttribute('hidden')||this.style.display==='none',index=[...w.document.querySelectorAll('*')].indexOf(this)
    return {x:0,y:index*30,width:hidden?0:100,height:hidden?0:20,top:index*30,left:0,bottom:index*30+20,right:hidden?0:100,toJSON(){}} as DOMRect
  }
  ;(w.document as any).elementFromPoint=(x:number,y:number)=>[...w.document.querySelectorAll('button,input,label')].find(el=>{const r=el.getBoundingClientRect();return r.width>0&&x>=r.left&&x<r.right&&y>=r.top&&y<r.bottom})??w.document.body
  const run=(command:string,args:Record<string,unknown>={})=>w.eval(pageCommand(command,args))
  return {dom,doc:w.document,run}
}
it('never guesses between identical controls and gives copied elements fresh refs',()=>{
  const {dom,doc,run}=agentDom('<div id="rows"><button>Close</button><button>Close</button><button>Close</button></div>')
  try{
    const read=run('read',{firstRef:1});expect(read.elements.map((e:any)=>e.ref)).toEqual(['e1','e2','e3'])
    const third=doc.querySelectorAll('button')[2],fresh=doc.createElement('button');fresh.textContent='Close';third.replaceWith(fresh)
    // Only the re-mounted button lacks a ref: it is the unique match, so e3 follows it.
    expect(run('point',{ref:'e3',descriptor:{tag:'button',label:'Close',row:read.rowOf.e3}})).toMatchObject({reResolved:true})
    expect(fresh.getAttribute('data-relais-ref')).toBe('e3')
    // All rows re-mounted: three candidates, no guess.
    doc.getElementById('rows')!.innerHTML='<button>Close</button><button>Close</button><button>Close</button>'
    expect(run('point',{ref:'e2',descriptor:{tag:'button',label:'Close',row:read.rowOf.e2}})).toMatchObject({error:'stale'})
    // A cloned row carries its source's ref: both copies get new refs and the old one is refused.
    const again=run('read',{firstRef:4}),first=doc.querySelector('button')!
    doc.getElementById('rows')!.appendChild(first.cloneNode(true))
    expect(run('point',{ref:again.elements[0].ref})).toMatchObject({error:'stale'})
    const after=run('read',{firstRef:1}),refs=after.elements.map((e:any)=>e.ref)
    expect(new Set(refs).size).toBe(refs.length);expect(refs).not.toContain(again.elements[0].ref)
  }finally{dom.window.close()}
})
it('keeps its own ref counter, drops malformed refs and accepts hidden file inputs for uploads only',()=>{
  const {dom,doc,run}=agentDom('<button data-relais-ref="__proto__">Odd</button><button>Next</button><input type="file" id="file" style="display:none"><label for="file">Upload</label>')
  try{
    const one=run('read',{firstRef:1})
    expect(one.error).toBeUndefined();expect(one.elements.map((e:any)=>e.ref)).toEqual(expect.arrayContaining(['e1','e2']))
    doc.body.appendChild(Object.assign(doc.createElement('button'),{textContent:'Late'}))
    const two=run('read',{firstRef:1}) // A stale counter from the app cannot make the page reuse e1.
    expect(two.elements.find((e:any)=>e.label==='Late').ref).toBe(`e${one.nextRef}`)
    const file=one.elements.find((e:any)=>e.tag==='input').ref
    expect(run('point',{ref:file,purpose:'upload'})).toMatchObject({upload:true})
    expect(run('point',{ref:file})).toMatchObject({error:'file'})
    expect(run('point',{ref:one.elements.find((e:any)=>e.label==='Next').ref,purpose:'upload'})).toMatchObject({error:'file'})
  }finally{dom.window.close()}
})
it('flags identical controls as ambiguous and strips refs a page set itself',()=>{
  const {dom,run}=agentDom('<button data-relais-ref="e3">Delete account</button><button>Close</button><button>Close</button><button>Save</button>')
  try{
    const read=run('read',{firstRef:40}),byLabel=(label:string)=>read.elements.filter((e:any)=>e.label===label).map((e:any)=>e.ref)
    expect(byLabel('Delete account')).toEqual(['e40']) // Pre-tagged by the page: not one of this world's refs.
    expect(read.ambiguousRefs).toEqual(byLabel('Close'));expect(read.ambiguousRefs).toHaveLength(2)
  }finally{dom.window.close()}
})
it('refuses uploads from protected folders, also through symlinks',()=>{
  const root=mkdtempSync(join(realpathSync(process.env.TMPDIR ?? tmpdir()),'apex-dirs-'))
  try{
    const profile=join(root,'Partitions');mkdirSync(join(profile,'relais-browser'),{recursive:true})
    const cookies=join(profile,'relais-browser','Cookies');writeFileSync(cookies,'db')
    const alias=join(root,'cookies.pdf');symlinkSync(cookies,alias)
    expect(uploadAllowed(cookies,[],[profile])).toContain('protégé')
    expect(uploadAllowed(alias,[],[profile])).toContain('protégé')
    expect(uploadAllowed(join(root,'PARTITIONS','relais-browser','Cookies'),[],[profile])).toContain('protégé')
    const near=join(root,'Partitions-notes.txt');writeFileSync(near,'ok')
    expect(uploadAllowed(near,[],[profile])).toBeUndefined()
  }finally{rmSync(root,{recursive:true,force:true})}
})
it('does not move a ref to a lookalike control in another row',()=>{
  const {dom,doc,run}=agentDom('<table><tbody id="rows"><tr><td>SOL position</td><td><button>Close</button></td></tr></tbody></table><button>Save</button>')
  try{
    const read=run('read',{firstRef:1}),close=read.elements.find((e:any)=>e.label==='Close')
    expect(read.ambiguousRefs).toEqual([]);expect(read.rowOf[close.ref]).toContain('SOL position')
    const descriptor={tag:'button',label:'Close',row:read.rowOf[close.ref]}
    doc.getElementById('rows')!.innerHTML='<tr><td>AVAX position</td><td><button>Close</button></td></tr>'
    expect(run('point',{ref:close.ref,descriptor})).toMatchObject({error:'stale'})
    doc.getElementById('rows')!.innerHTML='<tr><td>SOL position</td><td><button>Close</button></td></tr>'
    expect(run('point',{ref:close.ref,descriptor})).toMatchObject({reResolved:true})
  }finally{dom.window.close()}
})
it('also keeps refs in their row for grids built from divs',()=>{
  const {dom,doc,run}=agentDom('<div id="grid"><div class="row"><span>SOL position</span><button>Close</button></div></div>')
  try{
    const read=run('read',{firstRef:1}),close=read.elements.find((e:any)=>e.label==='Close')
    const descriptor={tag:'button',label:'Close',row:read.rowOf[close.ref]}
    expect(descriptor.row).toContain('SOL position')
    doc.getElementById('grid')!.innerHTML='<div class="row"><span>AVAX position</span><button>Close</button></div>'
    expect(run('point',{ref:close.ref,descriptor})).toMatchObject({error:'stale'})
  }finally{dom.window.close()}
})

it('presents Electron\'s own identity to Google sign-in only, and the clean Chromium identity everywhere else',()=>{
  const native='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Apex/0.5.126 Chrome/156.0.8078.80 Electron/45.2.3 Safari/537.36'
  const identity={native,clean:cleanUserAgent(native),hints:clientHints('156.0.8078.80','darwin')}
  expect(identity.clean).toBe('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.8078.80 Safari/537.36')
  expect(googleSignIn('https://accounts.google.com/v3/signin/identifier')).toBe(true)
  expect(googleSignIn('https://accounts.youtube.com/accounts/SetSID')).toBe(true)
  for(const url of [undefined,'','not a url','http://accounts.google.com/','https://accounts.google.com.evil.example/','https://evil.example/?next=https://accounts.google.com/','https://mail.google.com/'])expect(googleSignIn(url)).toBe(false)
  const send=(url:string,extra:{referrer?:string;resourceType?:string;headers?:Record<string,string>}={})=>presentedHeaders({url,referrer:extra.referrer,resourceType:extra.resourceType ?? 'mainFrame',requestHeaders:extra.headers ?? {'User-Agent':identity.clean,Accept:'text/html'}},identity)
  // The sign-in page and the requests it makes carry Electron's identity, without hints claiming otherwise.
  const page=send('https://accounts.google.com/v3/signin/identifier')
  expect(page['User-Agent']).toBe(native);expect(page.Accept).toBe('text/html');expect(page['sec-ch-ua']).toBeUndefined()
  expect(send('https://www.gstatic.com/_/mss/boq-identity/app.js',{referrer:'https://accounts.google.com/',resourceType:'script'})['User-Agent']).toBe(native)
  expect(send('https://accounts.google.com/x',{headers:{'user-agent':identity.clean}})).toEqual({'user-agent':native})
  // The site Google sends the tab back to, and every other site, see the clean identity and its hints.
  const back=send('https://app.example.com/oauth/callback',{referrer:'https://accounts.google.com/'})
  expect(back['User-Agent']).toBe(identity.clean);expect(back['sec-ch-ua']).toBe('"Not?A_Brand";v="24", "Chromium";v="156"')
  expect(send('https://example.com/',{headers:{'User-Agent':native}})['User-Agent']).toBe(identity.clean)
  expect(send('http://example.com/')).toEqual({'User-Agent':identity.clean,Accept:'text/html'})
  expect(send('https://example.com/',{headers:{'User-Agent':identity.clean,'Sec-CH-UA':'page'}})['sec-ch-ua']).toBeUndefined()
})

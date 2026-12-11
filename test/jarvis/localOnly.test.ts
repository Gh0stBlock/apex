// Speech recognition and synthesis remain local; the Claude CLI receives recognized text separately.
// FluidAudio downloads are confined to the explicit install paths and the package is pinned.
import {readdirSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe,expect,it,vi} from 'vitest'
import {voiceClaudeArgs} from '../../src/main/jarvis/cloudBrain'

const handlers=vi.hoisted(()=>new Map<string,(event:unknown,...args:unknown[])=>unknown>())
vi.mock('electron',()=>({app:{isPackaged:false,getAppPath:()=>'/nonexistent',getPath:()=>'/nonexistent',focus:()=>undefined},BrowserWindow:{getFocusedWindow:()=>null},ipcMain:{handle:(channel:string,fn:(event:unknown,...args:unknown[])=>unknown)=>handlers.set(channel,fn)}}))

const root=join(__dirname,'../..')
const swiftDir=join(root,'native/voice/Sources/ApexVoice')
const swift=readdirSync(swiftDir).filter(name=>name.endsWith('.swift')).map(name=>({name,text:readFileSync(join(swiftDir,name),'utf8')}))
const tsFiles=(dir:string)=>readdirSync(join(root,dir)).filter(name=>/\.tsx?$/.test(name)).map(name=>({name:`${dir}/${name}`,text:readFileSync(join(root,dir,name),'utf8')}))

describe('Jarvis local-only rules',()=>{
  it('the helper sources exist',()=>expect(swift.map(file=>file.name).sort()).toEqual(['Brain.swift','Calls.swift','Ears.swift','EarsApple.swift','EarsParakeet.swift','Models.swift','Mouth.swift','NaturalVoice.swift','Protocol.swift','main.swift']))
  it('no cloud model, server recognition or network API in Apex’s Swift sources',()=>{
    for(const file of swift)for(const banned of ['PrivateCloudCompute','SFSpeechRecognitionRequest','SFSpeechAudioBufferRecognitionRequest','SFSpeechURLRecognitionRequest','recognitionTask(','URLSession','import Network','NWConnection','socket(','--record-set','AsrModels.load(','downloadAndLoad','VocabularyBoostingSession'])
      expect(file.text.includes(banned),`${banned} in ${file.name}`).toBe(false)
  })
  it('FluidAudio downloads are confined to the two explicit install paths',()=>{
    for(const file of swift.filter(file=>file.name!=='Models.swift' && file.name!=='NaturalVoice.swift'))for(const api of ['ModelHub.download','ModelRegistry','AsrModels.download','ModelHub.loadModels','Supertonic3ResourceDownloader'])
      expect(file.text.includes(api),`${api} in ${file.name}`).toBe(false)
    const main=swift.find(file=>file.name==='main.swift')!.text
    const first=main.split('\n').filter(line=>line.trim() && !line.trim().startsWith('//') && !line.startsWith('import') && !line.startsWith('@preconcurrency'))
    expect(first.slice(0,3)).toEqual(['ModelHub.offlineMode = true','AppLogger.minimumLevel = .error','AppLogger.mirrorsToConsole = false'])
    expect(main).toMatch(/--install-models/)
    expect(main).toMatch(/--install-voice/)
  })
  it('Package.resolved pins exactly FluidAudio 0.17.7',()=>{
    const resolved=JSON.parse(readFileSync(join(root,'native/voice/Package.resolved'),'utf8'))
    expect(resolved.pins).toHaveLength(1)
    expect(resolved.pins[0]).toMatchObject({identity:'fluidaudio',state:{version:'0.17.7',revision:'503b4bd1bbf7220882de39fe8ae6716aae4132da'}})
    expect(readFileSync(join(root,'native/voice/Package.swift'),'utf8')).toMatch(/exact: "0\.17\.7", traits: \[\]/)
  })
  it('Jarvis TypeScript imports no network module (the PR watcher uses pullRequests.ts)',()=>{
    for(const file of [...tsFiles('src/main/jarvis'),...tsFiles('src/renderer/src/jarvis'),...tsFiles('src/shared/jarvis')]) {
      expect(file.text,file.name).not.toMatch(/from ['"](?:node:)?(?:net|http|https|dgram|tls)['"]/)
      expect(file.text,file.name).not.toMatch(/\bfetch\(|XMLHttpRequest|WebSocket|\bnet\.(?:request|fetch)/)
    }
  })
  it('the helper environment never carries registry, proxy or token variables',()=>{
    const helper=readFileSync(join(root,'src/main/jarvis/helper.ts'),'utf8')
    expect(helper).toMatch(/return \{PATH:'\/usr\/bin:\/bin:\/usr\/sbin:\/sbin',HOME:homedir\(\),TMPDIR:tmpdir\(\),LANG:'fr_FR\.UTF-8'\}/)
  })
  it('packaging ships the helper and the usage strings',()=>{
    const builder=readFileSync(join(root,'electron-builder.yml'),'utf8')
    expect(builder).toMatch(/from: build\/voice\/apex-voice\n\s+to: MacOS\/apex-voice/)
    expect(builder).toMatch(/NSMicrophoneUsageDescription: Jarvis listens for your voice commands\. Audio is processed on this Mac and never recorded\./)
    expect(builder).toMatch(/NSSpeechRecognitionUsageDescription: Jarvis transcribes your voice commands on this Mac\./)
    expect(JSON.parse(readFileSync(join(root,'package.json'),'utf8')).scripts.build).toMatch(/^node scripts\/build-voice-helper\.cjs && electron-vite build$/)
    expect(readFileSync(join(root,'scripts/verify-release.cjs'),'utf8')).toMatch(/Contents\/MacOS\/apex-voice/)
  })
})

describe('Jarvis cloud request and module gate',()=>{
  it('the one-shot Claude request runs without hooks, tools, MCP, persistence or paid fast mode',()=>{
    const args=voiceClaudeArgs()
    const settings=JSON.parse(args[args.indexOf('--settings')+1])
    expect(settings).toEqual({disableAllHooks:true})
    expect(args).toEqual(expect.arrayContaining(['--tools','','--strict-mcp-config','--safe-mode','--no-session-persistence']))
    expect(JSON.stringify(args)).not.toMatch(/fastMode/)
  })
  it('refuses every mutating jarvis:* IPC while the module is OFF (view stays readable)',async()=>{
    const {createJarvis}=await import('../../src/main/jarvis/main')
    // Cold state: Jarvis never enabled, module OFF.
    const prefs={modules:{jarvis:false}} as never
    const main={webContents:{},isDestroyed:()=>false}
    createJarvis({store:{state:{prefs},patchPrefs:()=>prefs},main:()=>main as never,windows:()=>[],activeSession:()=>null,createMainWindow:()=>undefined,summary:()=>undefined,summaries:()=>[],
      snapshot:async()=>{throw Error('x')},pullRequests:async()=>{throw Error('x')},visibleFocused:()=>false,assertUiSender:()=>undefined,askClaude:async()=>{throw Error('must not be asked')}})
    const event={sender:main.webContents}
    const call=(channel:string,...args:unknown[])=>Promise.resolve().then(()=>handlers.get(channel)!(event,...args))
    for(const [channel,args] of [['jarvis:setEnabled',[true]],['jarvis:prefs',[{}]],['jarvis:installModels',[]],['jarvis:installVoice',[]],['jarvis:deleteModels',[]],['jarvis:testVoice',[]],
      ['jarvis:summary',['id']],['jarvis:interpret',['ouvre']],['jarvis:understand',[{text:'ouvre',shownId:null,announcedId:null,lastId:null}]],['jarvis:focusWindow',[]],['jarvis:speak',['x']],['jarvis:outcome',[{}]]] as [string,unknown[]][])
      await expect(call(channel,...args),channel).rejects.toThrow(/module Jarvis/)
    await expect(call('jarvis:view')).resolves.toMatchObject({status:'off'})
    await expect(call('jarvis:setEnabled',false)).resolves.toBeDefined()
  })
})


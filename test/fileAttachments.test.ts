import {execFileSync} from 'node:child_process'
import {linkSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,unlinkSync,symlinkSync,truncateSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe,expect,it} from 'vitest'
import {FileAttachments} from '../src/main/fileAttachments'
import {decodeFilePrompt,messageFile,promptWithFiles,validateMessageFiles,MAX_DOCUMENT_BYTES,type LocalMessageFile} from '../src/shared/fileAttachments'
import {visibleProjectPrompt,promptWithProjectContext} from '../src/shared/projects'
import {normalizeEntry} from '../src/shared/transcript'
import {codexItem} from '../src/shared/codex'
import {confirmedMessageIds} from '../src/shared/pendingMessages'
import {transcriptReferenceTexts} from '../src/shared/pullRequests'

const id='11111111-1111-4111-8111-111111111111'
const attachment:LocalMessageFile={id,name:'Report.pdf',size:42,mediaType:'application/pdf',path:'/private-cache/report.pdf'}
describe('Private file attachments',()=>{
  it('copies a selected file into private storage without moving or modifying its original and resolves opaque IDs',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-files-')),source=join(dir,"notes and 'quotes'.txt"),store=new FileAttachments(dir)
    writeFileSync(source,'Original text\n')
    const [ref]=await store.import([source]),resolved=await store.resolve(ref.id)
    expect(ref).toMatchObject({name:"notes and 'quotes'.txt",size:14,mediaType:'text/plain'})
    expect(JSON.stringify(ref)).not.toContain(source)
    expect(resolved.path).not.toBe(source)
    expect(readFileSync(source,'utf8')).toBe('Original text\n')
    expect(readFileSync(resolved.path,'utf8')).toBe('Original text\n')
    expect((await store.context([{...ref,name:'forged.txt'}]))[0].name).toBe(ref.name)
  })
  it('rejects directories, missing files, excessive sizes and traversal without exposing arbitrary cached paths',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-file-limits-')),store=new FileAttachments(dir),large=join(dir,'large.bin')
    writeFileSync(large,'');truncateSync(large,MAX_DOCUMENT_BYTES+1)
    await expect(store.import([large])).rejects.toThrow('50 Mo')
    await expect(store.import([dir])).rejects.toThrow('dossier')
    await expect(store.import(['relative.txt'])).rejects.toThrow('locaux')
    await expect(store.resolve('../../test-wallet.vault.json')).rejects.toThrow('inconnue')
    expect(messageFile({...attachment,name:'../escape'})).toBeUndefined()
    expect(()=>validateMessageFiles(Array(20).fill(attachment),1)).toThrow('Vingt')
  })
  it('refuses a cached file replaced by a symlink or altered in size',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-file-cache-')),source=join(dir,'source.txt'),store=new FileAttachments(dir)
    writeFileSync(source,'fixture')
    const [ref]=await store.import([source]),resolved=await store.resolve(ref.id)
    writeFileSync(resolved.path,'longer changed fixture')
    await expect(store.resolve(ref.id)).rejects.toThrow('disponible')
    unlinkSync(resolved.path);symlinkSync(source,resolved.path)
    await expect(store.resolve(ref.id)).rejects.toThrow('disponible')
    expect(readFileSync(source,'utf8')).toBe('fixture')
  })
  it('detects a same-size replacement of an already verified private copy',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-file-integrity-')),source=join(dir,'source.txt'),store=new FileAttachments(dir)
    writeFileSync(source,'original');const [ref]=await store.import([source]),cached=await store.resolve(ref.id)
    writeFileSync(cached.path,'modified')
    await expect(store.resolve(ref.id)).rejects.toThrow('modifiée');expect(readFileSync(source,'utf8')).toBe('original')
  })
  it('refuses the local wallet vault and declared native credential files before copying their contents',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-file-protection-')),vault=join(dir,'test-wallet.vault.json'),auth=join(dir,'native-auth.json')
    writeFileSync(vault,'fixture only');writeFileSync(auth,'fixture only')
    const store=new FileAttachments(dir,()=>[auth])
    await expect(store.import([vault])).rejects.toThrow('ne peuvent pas')
    await expect(store.import([auth])).rejects.toThrow('ne peuvent pas')
  })
  it('refuses env files, SSH/AWS folders, hard links to secrets, app data dirs and FIFOs (P1-1, P2-12)',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'apex-file-protection-')),secret=join(dir,'native-auth.json'),link=join(dir,'harmless.txt'),appData=join(dir,'app-data')
    writeFileSync(secret,'fixture only');linkSync(secret,link);mkdirSync(join(dir,'.ssh'));mkdirSync(appData)
    for(const [name,body] of [['.env.local','A=1'],['deploy.env','A=1'],['.ssh/config','Host x'],['app-data/state.txt','x']] as const)writeFileSync(join(dir,name),body)
    const store=new FileAttachments(join(dir,'store'),()=>[secret],()=>[appData])
    for(const name of ['.env.local','deploy.env','.ssh/config','app-data/state.txt','harmless.txt'])await expect(store.import([join(dir,name)])).rejects.toThrow('ne peuvent pas')
    const fifo=join(dir,'pipe.txt');execFileSync('/usr/bin/mkfifo',[fifo])
    await expect(store.import([fifo])).rejects.toThrow('fichier')
  })
  it('keeps local-file context off the visible prompt while restoring file cards for both engines and reference scans',()=>{
    const wire=promptWithFiles(promptWithProjectContext('Review this','Project notes'),[attachment])
    expect(wire).toContain('/private-cache/report.pdf')
    expect(visibleProjectPrompt(wire)).toBe('Review this')
    const claude=normalizeEntry({type:'user',uuid:'message',timestamp:'2026-10-17T10:00:00Z',message:{content:wire}})
    const codex=codexItem({id:'message',type:'userMessage',content:[{type:'text',text:wire}]})
    expect(claude[0]).toMatchObject({kind:'user',text:'Review this',files:[{id,name:'Report.pdf'}]})
    expect(codex[0]).toMatchObject({kind:'user',text:'Review this',files:[{id}]})
    expect(JSON.stringify(claude)).not.toContain('/private-cache')
    expect(transcriptReferenceTexts({type:'user',message:{content:wire}})).toEqual(['Review this'])
  })
  it('supports file-only messages and native coalescing of multiple attachment envelopes',()=>{
    const second={...attachment,id:'22222222-2222-4222-8222-222222222222',name:'Data.csv'}
    const merged=promptWithFiles('',[attachment])+'\n'+promptWithFiles('Compare',[second])
    expect(decodeFilePrompt(merged).files.map(file=>file.name)).toEqual(['Report.pdf','Data.csv'])
    expect(normalizeEntry({type:'user',uuid:'files-only',message:{content:promptWithFiles('',[attachment])}})[0]).toMatchObject({kind:'user',text:'',files:[{id}]})
    expect(confirmedMessageIds([{id:'merged',kind:'user',text:'',timestamp:200,files:[attachment]}],[],[{id:'sdk',kind:'user',text:'',timestamp:100,files:[attachment],delivery:'queued'}])).toEqual(['sdk'])
    expect(confirmedMessageIds([{id:'merged',kind:'user',text:'',timestamp:200,files:[second]}],[],[{id:'sdk',kind:'user',text:'',timestamp:100,files:[attachment],delivery:'queued'}])).toEqual([])
  })
})

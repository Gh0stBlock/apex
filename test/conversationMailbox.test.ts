import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it,vi} from 'vitest'
import {ConversationMailbox} from '../src/main/conversationMailbox'
import {ConversationJournal} from '../src/main/journal'
import {orchestrationHistory} from '../src/shared/orchestration'
import type {ConversationSnapshot} from '../src/shared/types'

it('retains held correspondence through restart, reports a live public reply and preserves a pending decision',()=>{
  const cwd=mkdtempSync(join(tmpdir(),'apex-mail-test-'))
  try{
    const mailbox=new ConversationMailbox(new ConversationJournal(cwd))
    const first=mailbox.deliver('thread','inbox:one','sender','Review the second spec.')!
    expect(mailbox.deliver('thread','inbox:one','sender','Review the second spec.')).toBeUndefined()
    const reopened=new ConversationMailbox(new ConversationJournal(cwd))
    expect(reopened.hint('thread',true)).toContain('read_conversation_inbox')
    expect(reopened.hint('thread',true)).toBeUndefined()
    const view:ConversationSnapshot={id:'thread',items:[{id:'later',kind:'user',text:'Next',timestamp:first.receivedAt!+1}],hiddenBefore:0,status:'waiting',draft:'I have checked the first spec.',pending:[],limit:null}
    const snapshot=reopened.snapshot(view,600),report=orchestrationHistory(snapshot)
    expect(snapshot.status).toBe('waiting')
    expect(snapshot.items.map(item=>item.id)).toEqual(['inbox:one','later'])
    expect(report.messages[0]).toMatchObject({role:'notice',sourceConversation:'sender',text:first.text})
    expect(report.liveReply).toBe(view.draft)
    expect(orchestrationHistory({...snapshot,thinking:true}).liveReply).toBeUndefined()
    reopened.relay('thread',[first.id],'dispatching')
    expect(new ConversationMailbox(new ConversationJournal(cwd)).records('thread')[0].relayState).toBe('dispatching')
    reopened.relay('thread',[first.id],'unconfirmed')
    expect(reopened.records('thread')[0].includedInPrompt).toBeUndefined()
    reopened.read('thread',[first])
    expect(reopened.hint('thread')).toBeUndefined()
    expect(reopened.snapshot(snapshot,600).items).toHaveLength(2)
    reopened.included('thread',['inbox:one'])
    expect(new ConversationMailbox(new ConversationJournal(cwd)).records('thread')[0]).toMatchObject({includedInPrompt:true,inboxRead:true})
  }finally{rmSync(cwd,{recursive:true,force:true})}
})

it('pages the inbox of any engine, and still reads and settles messages an older Apex kept in the Google timeline',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'apex-mail-test-'))
  try{
    const timeline=new ConversationJournal(join(cwd,'conversations')),open=()=>new ConversationMailbox(new ConversationJournal(join(cwd,'correspondence')),new ConversationJournal(join(cwd,'conversations')))
    // Nothing was ever received.
    expect(open().inbox('thread').result).toEqual({total:0,messages:[],next_offset:null})
    await open().warm('thread');expect(open().given('thread','inbox:one')).toBe(false)
    const old=(id:string,text:string,patch={})=>({id,kind:'notice' as const,tone:'info' as const,fromConversation:'sender',receivedAt:1,text,...patch})
    timeline.append('thread',[{id:'user',kind:'user',text:'Hello'},old('old-read','Already read',{includedInPrompt:true}),old('old-new','Never read')])
    const mailbox=open()
    for(let n=0;n<4;n++)mailbox.deliver('thread','new-'+n,'sender','Note '+n)
    const first=mailbox.inbox('thread',0)
    expect(first.result).toMatchObject({total:6,next_offset:4,messages:[{id:'old-read'},{id:'old-new',text:'Never read'},{id:'new-0'},{id:'new-1'}]})
    expect(mailbox.given('thread','old-new')).toBe(false);first.received()
    expect(()=>mailbox.inbox('thread',-1)).toThrow('Offset');expect(()=>mailbox.inbox('thread','x')).toThrow('Offset')
    const reopened=open()
    expect(['old-read','old-new','new-1','new-2'].map(id=>reopened.given('thread',id))).toEqual([true,true,true,false])
    reopened.included('thread',['new-2','old-new'])
    expect(open().messages('thread').filter(item=>item.includedInPrompt).map(item=>item.id)).toEqual(['old-read','old-new','new-2'])
    // The timeline of the older version is left as it was.
    expect(new ConversationJournal(join(cwd,'conversations')).read('thread')).toHaveLength(3)
  }finally{rmSync(cwd,{recursive:true,force:true})}
})

it('loads both files off the main thread before the inbox is read',async()=>{
  const cwd=mkdtempSync(join(tmpdir(),'apex-mail-test-'))
  try{
    const files=()=>['correspondence','conversations'].map(name=>new ConversationJournal(join(cwd,name)))
    for(const file of files())file.append('thread',[{id:'m',kind:'notice',tone:'info',fromConversation:'sender',receivedAt:1,text:'Note'}])
    const [own,timeline]=files(),order:string[]=[]
    for(const [name,file] of [['own',own],['timeline',timeline]] as const) {
      const load=file.readAsync.bind(file),read=file.read.bind(file)
      vi.spyOn(file,'readAsync').mockImplementation(async id=>{const items=await load(id);order.push('loaded '+name);return items})
      vi.spyOn(file,'read').mockImplementation(id=>{order.push('read '+name);return read(id)})
    }
    const mailbox=new ConversationMailbox(own,timeline)
    await mailbox.warm('thread');order.sort()
    expect(order).toEqual(['loaded own','loaded timeline'])
    expect(mailbox.inbox('thread').result.total).toBe(1)
  }finally{rmSync(cwd,{recursive:true,force:true})}
})

import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {expect,it} from 'vitest'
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

import {describe,expect,it} from 'vitest'
import {TextDrafts} from '../src/renderer/src/textDrafts'

describe('Composer submission ownership',()=>{
  it('clears immediately and rejects Enter twice even if the composer remounts while native send waits',()=>{
    const drafts=new TextDrafts();drafts.edit('thread','Send once')
    const submission=drafts.begin('thread')!
    expect(drafts.get('thread')).toEqual({text:'',pending:true})
    expect(drafts.begin('thread')).toBeUndefined()
    drafts.finish(submission,true)
    expect(drafts.get('thread')).toEqual({text:'',pending:false})
  })
  it('keeps text written during a send, including exactly the same words as the previous message',()=>{
    const drafts=new TextDrafts();drafts.edit('thread','Same words')
    const submission=drafts.begin('thread')!
    drafts.edit('thread','Same words');drafts.finish(submission,true)
    expect(drafts.get('thread')).toEqual({text:'Same words',pending:false})
  })
  it('restores a failed send without clobbering newer work or another conversation',()=>{
    const drafts=new TextDrafts();drafts.edit('first','Old message')
    const submission=drafts.begin('first')!
    drafts.edit('first','New draft');drafts.edit('second','Other conversation')
    drafts.finish(submission,false)
    expect(drafts.get('first')).toEqual({text:'New draft',pending:false,recovered:'Old message'})
    expect(drafts.get('second').text).toBe('Other conversation')
    drafts.recover('first');expect(drafts.get('first').text).toBe('Old message\n\nNew draft')
  })
  it('does not resurrect a new-conversation draft after the native thread was created',()=>{
    const drafts=new TextDrafts();drafts.edit('new','Initial request')
    const submission=drafts.begin('new')!
    expect(drafts.get('new').text).toBe('')
    drafts.edit('native-thread','Follow up');drafts.finish(submission,true)
    expect(drafts.get('new').text).toBe('');expect(drafts.get('native-thread').text).toBe('Follow up')
  })
  it('restores an empty failed draft once, with no automatic resend or late completion overwrite',()=>{
    const drafts=new TextDrafts();drafts.edit('thread','Retry manually')
    const first=drafts.begin('thread')!
    drafts.finish(first,false);expect(drafts.get('thread')).toEqual({text:'Retry manually',pending:false})
    const next=drafts.begin('thread')!
    drafts.finish(first,true);expect(drafts.get('thread').pending).toBe(true)
    drafts.finish(next,true);expect(drafts.get('thread')).toEqual({text:'',pending:false})
  })
  it('restores unsent text across an app restart without locking the composer or sending it',()=>{
    let saved:unknown
    const persistence={read:()=>saved,write:(value:unknown)=>{saved=value}},drafts=new TextDrafts(persistence)
    drafts.edit('new','Long initial request\n'.repeat(150));drafts.edit('thread','Another draft')
    const reopened=new TextDrafts(persistence)
    expect(reopened.get('new')).toEqual({text:'Long initial request\n'.repeat(150),pending:false})
    expect(reopened.get('thread')).toEqual({text:'Another draft',pending:false})
  })
  it('restores in-flight text as uncertain recovery alongside newer writing, never as an automatic resend',()=>{
    let saved:unknown
    const persistence={read:()=>saved,write:(value:unknown)=>{saved=value}},drafts=new TextDrafts(persistence)
    drafts.edit('thread','Possibly received');drafts.begin('thread');drafts.edit('thread','Newer text')
    const reopened=new TextDrafts(persistence)
    expect(reopened.get('thread')).toEqual({text:'Newer text',pending:false,recovered:'Possibly received'})
  })
  it('does not resurrect an accepted prompt from persistent draft storage',()=>{
    let saved:unknown
    const persistence={read:()=>saved,write:(value:unknown)=>{saved=value}},drafts=new TextDrafts(persistence)
    drafts.edit('new','Already sent');const submission=drafts.begin('new')!;drafts.finish(submission,true)
    expect(new TextDrafts(persistence).get('new')).toEqual({text:'',pending:false})
  })
})

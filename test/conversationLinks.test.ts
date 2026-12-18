import {expect,it} from 'vitest'
import {conversationLink,conversationLinkId,conversationReferences} from '../src/shared/conversationLinks'
import {orchestrationSummary} from '../src/shared/orchestration'
import type {SessionSummary} from '../src/shared/types'

it('round trips local and native-prefixed identities without exposing filesystem paths',()=>{
  for(const id of ['2c5df900-f434-421e-ae1f-d5594027853f','cx:codex-a:019f-thread','thread.with.dots','conversation-é']){
    const url=conversationLink(id)!
    expect(url.startsWith('apex://conversation/')).toBe(true);expect(conversationLinkId(url)).toBe(id)
  }
  for(const id of ['',null,'..','/Users/example','a/b','a\\b','a\ncommand','a?send=true','x'.repeat(181)])expect(conversationLink(id)).toBeUndefined()
})
it('does not accept unrelated endpoints, authorities, executable links or extra actions',()=>{
  for(const url of ['javascript:alert(1)','https://example.com/apex://conversation/id','apex://app/conversation/id','apex://user@conversation/id','apex://conversation:443/id','apex://conversation/id/send','apex://conversation/id?send=yes','apex://conversation/id#tool','apex://conversation/%2Ftmp','apex://conversation/%00','apex://conversation/%E0%A4','apex://conversation/..'])expect(conversationLinkId(url)).toBeUndefined()
})
it('finds bare links in prose without swallowing punctuation or linking through another URL',()=>{
  const url=conversationLink('cx:account:thread')!,text=`See (${url}), then https://example.com/${url}. Next: ${url}.`
  const refs=conversationReferences(text)
  expect(refs.map(ref=>ref.id)).toEqual(['cx:account:thread','cx:account:thread'])
  for(const ref of refs)expect(text.slice(ref.start,ref.end)).toBe(url)
  expect(conversationReferences('apex://conversation/id?send=true apex://conversation/id/method apex://conversation/id#send')).toEqual([])
})
it('includes the usable local link in agent search and catalog metadata',()=>{
  expect(orchestrationSummary({id:'thread',title:'Feature review',status:'idle',heldElsewhere:false} as SessionSummary)).toMatchObject({id:'thread',url:'apex://conversation/thread',title:'Feature review'})
})
it('declares the apex scheme to macOS and opens only conversation links from outside',async()=>{
  const {readFileSync}=await import('node:fs')
  const builder=readFileSync(new URL('../electron-builder.yml',import.meta.url),'utf8')
  expect(builder).toMatch(/protocols:\s*\n\s*-\s*name:[^\n]*\n\s*schemes:\s*\n\s*-\s*apex\b/)
  const main=readFileSync(new URL('../src/main/index.ts',import.meta.url),'utf8')
  expect(main).toMatch(/app\.on\('open-url'/)
  expect(main).toMatch(/function openConversationLink\(url: unknown\): boolean \{\n\s*const id = conversationLinkId\(url\)\n\s*if \(!id\) return false/)
  // The UI document scheme and actions never reach a conversation.
  for(const url of ['apex://app/index.html','apex://conversation/id?send=yes','apex://conversation/id/send'])expect(conversationLinkId(url)).toBeUndefined()
})

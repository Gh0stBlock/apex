import {expect,it} from 'vitest'
import {knownFileIndex,knownMediaPaths,knownMediaTarget} from '../src/shared/knownFiles'
import type {Item} from '../src/shared/types'

const tool=(id:string,input:unknown,result?:string):Item=>({id,kind:'tool',name:'Bash',input,result,done:true})

it('collects absolute media paths from tool inputs, results and messages, most recent mention last',()=>{
  const items:Item[]=[
    tool('a',{command:'npx playwright screenshot http://127.0.0.1:4893 /Users/me/docs/shots/terminal.png'}),
    tool('b',{file_path:'/Users/me/docs/site/img/referrals.png'},'Wrote /Users/me/docs/site/img/referrals.png.'),
    tool('c',{command:'cp shots/terminal.png site/img/ && ls /Users/me/docs/site/img/terminal.png'}),
    {id:'d',kind:'text',text:'Video: ~/Claude/out/demo.mp4, notes in /Users/me/docs/NOTES.md'}
  ]
  const paths=knownMediaPaths(items)
  expect(paths).toEqual(['/Users/me/docs/shots/terminal.png','/Users/me/docs/site/img/referrals.png','/Users/me/docs/site/img/terminal.png','~/Claude/out/demo.mp4'])
  const index=knownFileIndex(paths)
  expect(knownMediaTarget('terminal.png',index)).toBe('/Users/me/docs/site/img/terminal.png')
  expect(knownMediaTarget('shots/terminal.png',index)).toBe('/Users/me/docs/shots/terminal.png')
  expect(knownMediaTarget('./img/referrals.png',index)).toBe('/Users/me/docs/site/img/referrals.png')
  expect(knownMediaTarget('demo.mp4',index)).toBe('~/Claude/out/demo.mp4')
})
it('never rewrites absolute, home, URL, parent-relative, unknown or non-media references',()=>{
  const index=knownFileIndex(['/Users/me/docs/site/img/terminal.png','/Users/me/docs/README.png'])
  for(const value of ['/tmp/terminal.png','~/terminal.png','https://example.com/terminal.png','../terminal.png','other.png','README.md','terminal.png extra',''])expect(knownMediaTarget(value,index)).toBeUndefined()
  expect(knownMediaTarget('terminal.png',undefined)).toBeUndefined()
  expect(knownMediaPaths([tool('x',{command:'rm /Users/me/a/../b.png'}),{id:'y',kind:'text',text:'Folder /Users/me/shots/'}])).toEqual([])
})

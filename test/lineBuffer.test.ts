import {describe,expect,it} from 'vitest'
import {LineBuffer} from '../src/main/lineBuffer'
import {ClaudeProcess} from '../src/main/claudeProcess'
import {CodexServer} from '../src/main/codexRpc'

describe('engine stream framing',()=>{
  it('preserves long lines, empty lines, split chunks and the final unterminated line',()=>{
    const buffer=new LineBuffer(),lines:string[]=[]
    const value='🧪'.repeat(500000)
    const input=`first\n\n${value}\nlast`
    for(let i=0;i<input.length;i+=997)buffer.push(input.slice(i,i+997),line=>lines.push(line))
    expect(lines).toEqual(['first','',value])
    expect(buffer.finish()).toBe('last')
    expect(buffer.finish()).toBe('')
  })

  it('delivers Claude messages in order, including an unterminated final message',()=>{
    const proc=new ClaudeProcess({bin:'fixture',cwd:'/fixture',env:{},sessionId:'s',resume:false,mode:'default'})
    const received:unknown[]=[]
    proc.on('message',message=>received.push(message))
    const input='\n'+JSON.stringify({type:'first',value:'é'.repeat(10000)})+'\n'+JSON.stringify({type:'second'})
    for(let i=0;i<input.length;i+=101)(proc as any).onStdout(input.slice(i,i+101))
    expect(received).toEqual([{type:'first',value:'é'.repeat(10000)}])
    ;(proc as any).finish(0,null,null)
    expect(received).toEqual([{type:'first',value:'é'.repeat(10000)},{type:'second'}])
  })

  it('delivers Codex notifications and requests once, across arbitrary chunk boundaries',()=>{
    const server=new CodexServer('fixture',{}),notifications:unknown[]=[],requests:unknown[]=[]
    server.on('notification',message=>notifications.push(message))
    server.on('request',message=>requests.push(message))
    const first={method:'item/updated',params:{text:'x'.repeat(10000)}}
    const second={id:42,method:'item/approval',params:{}}
    const input=JSON.stringify(first)+'\nnot-json\n'+JSON.stringify(second)+'\n'
    for(let i=0;i<input.length;i+=67)(server as any).consume(input.slice(i,i+67))
    expect(notifications).toEqual([first]);expect(requests).toEqual([second])
  })
})

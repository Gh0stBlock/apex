import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {afterEach,expect,it,vi} from 'vitest'
import {BrowserLogin,subscriptionLoginUrl} from '../src/main/browserLogin'

const url='https://claude.com/cai/oauth/authorize?state=fixture-state&code_challenge=fixture-challenge&client_id=fixture'
const services:BrowserLogin[]=[]
afterEach(()=>{for(const service of services.splice(0))service.dispose();vi.useRealTimers()})
function fixture(){const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:vi.fn(()=>true)}),spawn=vi.fn(()=>child),open=vi.fn(async()=>{}),finished=vi.fn(),service=new BrowserLogin({spawn:spawn as any,open,finished});services.push(service);return{child,spawn,open,finished,service}}
it('opens the native subscription authorization URL once without launching Terminal or exposing stdout',async()=>{
  const t=fixture(),starting=t.service.start('a','/native/claude','/fixture',{PATH:'/usr/bin'},'friend@example.com')
  t.child.stdout.write('Opening browser\nIf the browser did not open, visit: '+url.slice(0,60));t.child.stdout.write(url.slice(60)+'\n')
  await starting;expect(t.open).toHaveBeenCalledExactlyOnceWith(url)
  expect(t.spawn.mock.calls[0]).toMatchObject(['/native/claude',expect.arrayContaining(['auth','login','--claudeai','--email','friend@example.com']),{env:{BROWSER:'/usr/bin/true'}}])
  t.child.stdout.write(url+'\n');expect(t.open).toHaveBeenCalledTimes(1)
  t.child.emit('close',0);expect(t.finished).toHaveBeenCalledWith('a',undefined)
})
it('refuses non-provider, console/API-billing and malformed authorization links',()=>{
  for(const value of ['https://attacker.test/oauth/authorize?state=a&code_challenge=b','https://platform.claude.com/oauth/authorize?state=a&code_challenge=b','http://claude.com/cai/oauth/authorize?state=a&code_challenge=b','https://claude.com/cai/oauth/authorize','https://claude.com:444/cai/oauth/authorize?state=a&code_challenge=b','https://claude.com/cai/oauth/authorize?state=&code_challenge=b'])expect(subscriptionLoginUrl(value)).toBeUndefined()
})
it('passes a fallback code only to the matching live native process and never persists it',async()=>{
  const t=fixture(),starting=t.service.start('a','native','/fixture',{})
  t.child.stdout.write(url+'\n');await starting
  let input='';t.child.stdin.on('data',chunk=>input+=chunk)
  t.service.submitCode('a','fixture-code#fixture-state');expect(input).toBe('fixture-code#fixture-state\n')
  expect(()=>t.service.submitCode('other','code#state')).toThrow('Aucune connexion')
  expect(()=>t.service.submitCode('a','bad\ncode')).toThrow('complet')
  t.service.cancel('a');expect(t.child.kill).toHaveBeenCalledWith('SIGTERM')
  expect(()=>t.service.submitCode('a','code#state')).toThrow('Aucune connexion')
})
it('reports controlled failures without copying native private diagnostics',async()=>{
  const t=fixture(),starting=t.service.start('a','native','/fixture',{})
  t.child.stderr.write('private diagnostic containing a secret');t.child.emit('close',1)
  await expect(starting).rejects.toThrow('n’a pas abouti');expect(JSON.stringify(t.finished.mock.calls)).not.toContain('secret')
})
it('expires only its own unfinished login and ignores late output after cancellation',async()=>{
  vi.useFakeTimers();const t=fixture(),starting=t.service.start('a','native','/fixture',{}),failed=expect(starting).rejects.toThrow('expiré')
  await vi.advanceTimersByTimeAsync(15*60*1000);await failed
  t.child.stdout.write(url+'\n');expect(t.open).not.toHaveBeenCalled()
})
it('keeps two account logins isolated and ignores late completion of a canceled process',async()=>{
  const t=fixture(),one=t.service.start('a','native','/fixture',{}),cancelled=expect(one).rejects.toThrow('annulée')
  t.service.cancel('a');await cancelled
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stderr:new PassThrough(),stdin:new PassThrough(),kill:vi.fn(()=>true)})
  t.spawn.mockReturnValueOnce(child)
  const two=t.service.start('b','native','/fixture',{});child.stdout.write(url+'\n');await two
  t.child.stdout.write(url+'\n');t.child.emit('close',0)
  expect(t.finished).not.toHaveBeenCalled();expect(t.open).toHaveBeenCalledTimes(1)
  child.emit('close',0);expect(t.finished).toHaveBeenCalledExactlyOnceWith('b',undefined)
})
it('reports a browser launch failure without persisting the authorization URL',async()=>{
  const t=fixture();t.open.mockRejectedValueOnce(Error('private operating system diagnostic'))
  const starting=t.service.start('a','native','/fixture',{});t.child.stdout.write(url+'\n')
  await expect(starting).rejects.toThrow('navigateur');expect(JSON.stringify(t.finished.mock.calls)).not.toContain('private');expect(t.child.kill).toHaveBeenCalled()
})

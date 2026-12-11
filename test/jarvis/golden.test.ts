// Golden corpus (spec 13): the user's sentences, every spec example, heard variants and negatives,
// each also without punctuation, lowercase and without hyphens (as transcripts arrive).
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe,expect,it} from 'vitest'
import {fold,stripWake} from '../../src/shared/jarvis/fold'
import {planUtterance} from '../../src/shared/jarvis/plan'
import {ctxFor,describePlan} from './fixtures'

interface Entry {text:string;context:string|null;expect?:string;sameAs?:number}
const corpus:Entry[]=JSON.parse(readFileSync(join(__dirname,'../fixtures/jarvis-utterances.json'),'utf8'))

function outcome(entry:Entry):string {
  const {body,ctx}=ctxFor(entry.context ?? undefined,entry.text)
  // Outside the wake word and the follow-up window, the main process drops the utterance.
  if(!ctx.wake && !ctx.followUp)return 'drop'
  return describePlan(planUtterance(body,ctx))
}
/** Messages and free text keep their words; case and punctuation may differ between variants. */
const loose=(value:string)=>value.replace(/(card[^:]*:|search:|write:|click:|browserFind:)(.*)$/,(_m,head:string,tail:string)=>head+fold(tail))

describe('Jarvis golden corpus',()=>{
  it('has at least 300 utterances',()=>expect(corpus.length).toBeGreaterThanOrEqual(300))
  corpus.forEach((entry,index)=>{
    it(`${index}: ${entry.text} [${entry.context ?? 'shown'}]`,()=>{
      if(entry.expect!==undefined)expect(outcome(entry)).toBe(entry.expect)
      else expect(loose(outcome(entry))).toBe(loose(corpus[entry.sameAs!].expect!))
    })
  })
  it('never forwards speech that does not start with the wake word',()=>{
    for(const text of ['ouvre le navigateur','moyen','envoie','supprime-la','on parle de Jarvis demain','Jarvissien ouvre'])expect(stripWake(text)).toBeNull()
  })
})

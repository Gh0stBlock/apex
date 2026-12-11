export interface VoiceCandidate {id:string;title:string;folder:string}
export interface VoiceQuestion {text:string;shownId:string|null;announcedId:string|null;lastId:string|null;candidates:VoiceCandidate[]}
export type VoiceDecision =
  | {kind:'open';id:string}
  | {kind:'send';id:string;text:string}
  | {kind:'command';command:string}
  | {kind:'ask';question:string}

/** Allow a dictated infinitive to become the corresponding imperative, keeping all other words. */
export function groundedMessage(source:string,message:string):boolean {
  const words=fold(source).split(' ').filter(Boolean),wanted=fold(message).split(' ').filter(Boolean)
  if(!wanted.length)return false
  const stem=(word:string)=>word.replace(/(?:er|ez|ons|e)$/,'')
  for(let i=0;i+wanted.length<=words.length;i++) {
    const same=wanted.every((word,j)=>word===words[i+j] || (j===0 && word.length>=5 && words[i+j].length>=5 && stem(word).length>=4 && stem(word)===stem(words[i+j])))
    if(same)return true
  }
  return false
}
import {fold} from './fold'

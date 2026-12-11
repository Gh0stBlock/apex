// Jarvis UI state in the window: view from main, caption, the single pending card, choices, digest.
import {useSyncExternalStore} from 'react'
import type {Card,Choice} from '../../../shared/jarvis/plan'
import type {JarvisUtteranceContext,JarvisView} from '../../../shared/jarvis/types'

export interface PendingCard {id:string;card:Card;deadline:number|null;dispatched:boolean;askedConfirm:boolean}
export interface PendingChoice {choice:Choice;text:string;context:JarvisUtteranceContext;overrides:Record<string,string>;clickTargets?:Element[]}
export interface DigestRow {sessionId:string;title:string;summary?:string|null}
export interface JarvisUiState {
  view:JarvisView|null
  caption?:{text:string;id:number}
  card?:PendingCard
  choice?:PendingChoice
  digest?:DigestRow[]
}

let state:JarvisUiState={view:null}
const listeners=new Set<()=>void>()
export const jarvisState=():JarvisUiState=>state
export function setJarvis(patch:Partial<JarvisUiState>|((current:JarvisUiState)=>Partial<JarvisUiState>)):void {
  state={...state,...(typeof patch==='function'?patch(state):patch)}
  for(const listener of listeners)listener()
}
export function subscribeJarvis(listener:()=>void):()=>void {listeners.add(listener);return ()=>{listeners.delete(listener)}}
export function useJarvis<T>(select:(value:JarvisUiState)=>T):T {return useSyncExternalStore(subscribeJarvis,()=>select(state))}
/** Test helper: back to the initial state. */
export function resetJarvisState():void {state={view:null};for(const listener of listeners)listener()}

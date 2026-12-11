// Opt-in modules (all off on a fresh installation) load their code only once enabled. Their CSS stays in the
// entry bundle (imported where the components used to be) so the cascade order does not change.
import {lazy,Suspense,useState,type ComponentType} from 'react'
import {isModuleEnabled} from '../../../shared/modules'
import type {Prefs} from '../../../shared/types'

type LazyModule<P extends object>=ComponentType<P>&{preload:()=>Promise<unknown>}

const Unavailable=()=>null

/** A component loaded on first use. After preload() it renders synchronously, so a module enabled at boot never pops in. */
export function lazyModule<P extends object>(load:()=>Promise<ComponentType<P>>):LazyModule<P> {
  let loaded:ComponentType<P>|undefined,pending:Promise<ComponentType<P>>|undefined
  const preload=()=>pending??=load().then(component=>loaded=component,error=>{pending=undefined;throw error})
  // A chunk that cannot load leaves the module's UI out instead of unmounting the whole window.
  const Deferred=lazy(()=>preload().then(component=>({default:component}),error=>{console.error(error);return {default:Unavailable as ComponentType<P>}}))
  function Module(props:P) {
    // The component type is fixed per mounted instance: switching it would remount the module and lose its state.
    const [Component]=useState<ComponentType<P>>(()=>loaded ?? Deferred)
    return <Suspense fallback={null}><Component {...props}/></Suspense>
  }
  return Object.assign(Module,{preload})
}

export const DeliveryBar=lazyModule(()=>import('./DeliveryBar').then(module=>module.DeliveryBar))
export const JarvisBar=lazyModule(()=>import('./Jarvis').then(module=>module.JarvisBar))
export const JarvisButton=lazyModule(()=>import('./Jarvis').then(module=>module.JarvisButton))
export const JarvisSettings=lazyModule<{embedded?:boolean}>(()=>import('./Jarvis').then(module=>module.JarvisSettings))
export const GitHubBridgeButton=lazyModule(()=>import('./GitHubBridgeButton').then(module=>module.GitHubBridgeButton))
export const DesignButton=lazyModule(()=>import('./DesignPalette').then(module=>module.DesignButton))
export const DesignPalette=lazyModule(()=>import('./DesignPalette').then(module=>module.DesignPalette))
export const DesignPage=lazyModule(()=>import('./DesignPage').then(module=>module.DesignPage))
export const ApexChatsButton=lazyModule(()=>import('./ApexChatsButton').then(module=>module.ApexChatsButton))
export const RemotePanel=lazyModule<{embedded?:boolean}>(()=>import('./RemotePanel').then(module=>module.RemotePanel))

/** Loads every module enabled at boot before the first frame. Never rejects: a failed chunk only hides its module. */
export function preloadEnabledModules(prefs:Prefs,designWindow:boolean):Promise<unknown> {
  const modules:{preload:()=>Promise<unknown>}[]=[]
  if(isModuleEnabled(prefs,'delivery'))modules.push(DeliveryBar)
  if(isModuleEnabled(prefs,'jarvis'))modules.push(JarvisButton,JarvisBar,JarvisSettings)
  if(isModuleEnabled(prefs,'githubBridge'))modules.push(GitHubBridgeButton)
  if(isModuleEnabled(prefs,'design'))modules.push(DesignButton,DesignPalette)
  if(designWindow)modules.push(DesignPage)
  if(isModuleEnabled(prefs,'apexChats'))modules.push(ApexChatsButton)
  return Promise.allSettled(modules.map(module=>module.preload()))
}

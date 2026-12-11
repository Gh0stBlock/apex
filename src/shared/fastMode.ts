import {providerOf, type Account} from './types'

type FastModeState = 'off' | 'on' | 'cooldown'
export interface FastModeStatus {state: FastModeState; reason?: string}
export interface FastModeAvailability {available: boolean; checkedAt: number; reason?: string}

export function nativeFastMode(value: Record<string, unknown>): FastModeStatus | undefined {
  const state=value.fast_mode_state
  if(state!=='off' && state!=='on' && state!=='cooldown') return undefined
  const reason=typeof value.fast_mode_disabled_reason==='string' ? value.fast_mode_disabled_reason : undefined
  return {state,...(reason ? {reason} : {})}
}

/** Use the CLI's model capabilities, including aliases for a saved explicit model id. */
export function supportsFastMode(account: Account | undefined, model: string): boolean {
  if(!account || providerOf(account)!=='claude') return false
  const normalize=(value:string)=>value.replace(/\[[^\]]+\]/g,'')
  const value=normalize(model)
  const exact=account.models?.find(option=>normalize(option.value)===value)
  if(exact) return exact.supportsFastMode===true
  return account.models?.some(option=>option.supportsFastMode===true && option.resolvedModel && normalize(option.resolvedModel)===value) ?? false
}

export function fastModeAvailable(account: Account | undefined, model: string): boolean {
  return !!account?.loggedIn && account.fastMode?.available===true && supportsFastMode(account,model)
}

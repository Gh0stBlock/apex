import type {PermissionMode} from './types'
import {isGuardedTool} from './guard'

/** Honor the user's task mode even when a native engine still emits an approval callback. */
export function automaticTaskApproval(mode:PermissionMode|undefined,toolName:string,guardConnectors:boolean):boolean {
  return mode==='bypassPermissions' && !!toolName && toolName!=='AskUserQuestion' && (!guardConnectors || !isGuardedTool(toolName))
}

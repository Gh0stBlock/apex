import {expect,it} from 'vitest'
import {automaticTaskApproval} from '../src/shared/taskApprovals'

it('automatically handles task approvals only for the explicit No approvals mode',()=>{
  for(const tool of ['Bash','Write','Edit','CodexPatch','ExitPlanMode'])expect(automaticTaskApproval('bypassPermissions',tool,true)).toBe(true)
  for(const mode of ['default','acceptEdits','plan','auto',undefined] as const)expect(automaticTaskApproval(mode,'Bash',true)).toBe(false)
})
it('does not invent answers to questions or bypass an enabled connector guard',()=>{
  expect(automaticTaskApproval('bypassPermissions','AskUserQuestion',false)).toBe(false)
  expect(automaticTaskApproval('bypassPermissions','mcp__claude_ai_Gmail__send_message',true)).toBe(false)
  expect(automaticTaskApproval('bypassPermissions','mcp__claude_ai_Gmail__send_message',false)).toBe(true)
})

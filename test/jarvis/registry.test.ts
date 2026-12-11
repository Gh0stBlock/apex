// Registry: every grammar action has an entry and an executor; every marker exists in the components.
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {describe,expect,it} from 'vitest'
import {REGISTRY} from '../../src/renderer/src/jarvis/registry'

const root=join(__dirname,'../..')
const read=(path:string)=>readFileSync(join(root,path),'utf8')

describe('Jarvis registry',()=>{
  const grammar=read('src/shared/jarvis/grammar.ts')
  const runner=read('src/renderer/src/jarvis/runner.ts')
  const actions=[...grammar.matchAll(/action:'(\w+)'/g)].map(match=>match[1])
  it('covers every action the grammar can produce, and the runner executes each',()=>{
    const ids=new Set(REGISTRY.map(entry=>entry.id))
    for(const action of new Set(actions)) {
      expect(ids.has(action as never),`registry: ${action}`).toBe(true)
      expect(runner.includes(`'${action}'`),`runner: ${action}`).toBe(true)
    }
  })
  it('its executors call store functions that still exist',()=>{
    const store=read('src/renderer/src/store.ts')
    for(const name of ['revealConversation','updateSessionStrict','placeInFolderStrict','respondStrict','forkSessionStrict','interruptStrict','setNewDraft','newSession','setCategoryCollapsed','toggleBrowser','openLocalServer','loadEarlier','openProjects','openConversations','openAccounts','openActivity','openDesignPalette','setSearch','toggleArchived'])
      expect(store,name).toMatch(new RegExp(`export (?:async )?function ${name}\\b`))
  })
  it('the DOM markers exist in the rendered components',()=>{
    expect(read('src/renderer/src/components/Sidebar.tsx')).toMatch(/data-jarvis-action="mark-all-seen"/)
    expect(read('src/renderer/src/components/Composer.tsx')).toMatch(/data-jarvis-action="composer-send"/)
    expect(read('src/renderer/src/components/Conversation.tsx')).toMatch(/data-jarvis-scroll="conversation"/)
  })
  it('never controls carry data-jarvis="never"',()=>{
    const marked:[string,number][]=[['PermissionCard.tsx',4],['AccountsPanel.tsx',3],['RemotePanel.tsx',1],['ResetCredits.tsx',1],['UpdateControl.tsx',1],['TestWallet.tsx',2],['ProjectsPage.tsx',1],['AbliterationKeyEditor.tsx',1]]
    for(const [file,count] of marked)expect((read(`src/renderer/src/components/${file}`).match(/data-jarvis="never"/g) ?? []).length,file).toBeGreaterThanOrEqual(count)
    expect(read('src/renderer/src/components/Menu.tsx')).toContain("data-jarvis={a.danger || a.manualOnly ? 'never' : undefined}")
    expect(read('src/renderer/src/components/ModulesPanel.tsx')).toContain("data-jarvis={mod.sensitive ? 'never' : undefined}")
  })
})

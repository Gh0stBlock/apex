import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,describe,expect,it} from 'vitest'
import {Store} from '../src/main/store'

const stores:Store[]=[]
afterEach(()=>{for(const store of stores.splice(0)){store.flush();rmSync(store.dir,{recursive:true,force:true})}})
const create=()=>{const store=new Store(mkdtempSync(join(tmpdir(),'apex-unread-')));stores.push(store);return store}
describe('Durable conversation read state',()=>{
  it('persists manual unread/read without changing activity, native identity or engine settings',()=>{
    const store=create()
    store.patchSession('task',{createdInRelais:true,title:'Follow up',accountId:'a',claudeSessionId:'native-task',lastActivityAt:42,model:'opus'})
    expect(store.setUnread('task',true)).toBe(true)
    expect(store.setUnread('task',true)).toBe(false)
    store.flush()
    const loaded=new Store(store.dir)
    expect(loaded.session('task')).toMatchObject({unread:true,lastActivityAt:42,claudeSessionId:'native-task',model:'opus'})
    loaded.patchSession('task',{provider:'codex',accountId:'chatgpt'})
    expect(loaded.session('task').unread).toBe(true)
    expect(loaded.setUnread('task',false)).toBe(true)
    loaded.flush()
    expect(new Store(store.dir).session('task').unread).toBe(false)
  })
  it('includes the canonical read state in Claude summaries without rewriting native histories',async()=>{
    const store=create(),previous=process.env.RELAIS_DATA_DIR
    process.env.RELAIS_DATA_DIR=store.dir
    try {
      const {Catalog}=await import('../src/main/catalog')
      const catalog=new Catalog({store,accountForUuid:()=>undefined,accountExists:()=>true,defaultAccountId:()=>null,statusOf:()=> 'idle',isHeld:()=>false})
      store.patchSession('task',{createdInRelais:true,title:'Work',cwd:store.dir})
      expect(catalog.summary('task')?.unread).toBe(false)
      store.setUnread('task',true)
      expect(catalog.summary('task')?.unread).toBe(true)
    } finally {if(previous===undefined)delete process.env.RELAIS_DATA_DIR;else process.env.RELAIS_DATA_DIR=previous}
  })
  it('rejects malformed state and deleted conversations before creating metadata',()=>{
    const store=create()
    expect(()=>store.setUnread('bad','yes' as any)).toThrow('invalide')
    expect(store.state.sessions.bad).toBeUndefined()
    store.patchSession('deleted',{deleted:true})
    expect(()=>store.setUnread('deleted',true)).toThrow('invalide')
  })
})

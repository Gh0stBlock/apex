import {linkSync,mkdirSync,mkdtempSync,rmSync,symlinkSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach,expect,it} from 'vitest'
import {isSensitivePath} from '../src/main/sensitivePaths'

const dirs:string[]=[]
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})})
const home='/Users/someone'

it('refuses credential folders, dotfiles, keys, histories and browser profiles, case-insensitively (P1-1)',()=>{
  for(const path of ['.ssh/id_ed25519','.aws/credentials','.gnupg/pubring.kbx','.config/gh/hosts.yml','.config/gcloud/adc.json','.kube/config','.docker/config.json','.npmrc','.netrc','.git-credentials','.pgpass','.my.cnf','.envrc','.env','.env.production','work/prod.env','.claude.json','.claude/settings.json','.codex/auth.json','keys/apple.p8','a.pem','b.KEY','c.p12','d.pfx','e.jks','vault.kdbx','passwords.vault.json','Library/Keychains/login.keychain-db','Library/Application Support/Google/Chrome/Default/Cookies','Library/Application Support/BraveSoftware/Brave-Browser/Default/Login Data','Library/Application Support/Firefox/Profiles/x/key4.db','.zsh_history','.bash_history','.SSH/Config','Project/.AWS/credentials'])
    expect(isSensitivePath(join(home,path),[],{home}),path).toBe(true)
  for(const path of ['Documents/report.pdf','code/app/src/index.ts','Desktop/chart.png','code/app/README.md','code/app/.gitignore'])
    expect(isSensitivePath(join(home,path),[],{home}),path).toBe(false)
})

it('matches protected files through symlinks, hard links and letter case, and protected directories (cold state included)',()=>{
  const dir=mkdtempSync(join(tmpdir(),'apex-sensitive-'));dirs.push(dir)
  const secret=join(dir,'Provider.json'),hard=join(dir,'notes.txt'),soft=join(dir,'alias.txt'),data=join(dir,'data')
  writeFileSync(secret,'x');linkSync(secret,hard);symlinkSync(secret,soft);mkdirSync(data);writeFileSync(join(data,'state.json'),'{}')
  expect(isSensitivePath(hard)).toBe(false)
  expect(isSensitivePath(hard,[secret])).toBe(true)
  expect(isSensitivePath(soft,[secret])).toBe(true)
  expect(isSensitivePath(join(dir,'provider.JSON'),[secret])).toBe(true)
  expect(isSensitivePath(join(data,'state.json'),[],{protectedDirs:[data]})).toBe(true)
  expect(isSensitivePath(join(dir,'database.txt'),[],{protectedDirs:[data]})).toBe(false)
  expect(isSensitivePath('')).toBe(true)
})

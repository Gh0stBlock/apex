// @vitest-environment jsdom
import {readFileSync} from 'node:fs'
import {afterEach,expect,it,vi} from 'vitest'
import type {Account,ModelOption} from '../../src/shared/types'
import {claudeModelName,clockTime,modelLabel,modelOptionLabel,previousModelValues,relative} from '../../src/renderer/src/util'
import {trackWindowActivity,WINDOW_IDLE_PAUSE_MS} from '../../src/renderer/src/windowActivity'

const prefs=vi.hoisted(()=>({language:'fr'}))
vi.mock('../../src/renderer/src/store',()=>({api:{},toast:vi.fn(),getState:()=>({prefs})}))
vi.mock('../../src/renderer/src/i18n',()=>({translate:(text:string)=>text}))

// The list a Claude account returned on 2026-11-09 (engine 2.1.281).
const claudeModels:ModelOption[]=[
  {value:'default',label:'Default (recommended)',resolvedModel:'claude-opus-5-5[1m]',description:'Opus 5.5 with 1M context · Best for everyday, complex tasks'},
  {value:'opus[1m]',label:'Opus (1M context)',resolvedModel:'claude-opus-5-5[1m]'},
  {value:'claude-fable-5-1[1m]',label:'Fable',resolvedModel:'claude-fable-5-1'},
  {value:'sonnet',label:'Sonnet',resolvedModel:'claude-sonnet-5'},
  {value:'haiku',label:'Haiku',resolvedModel:'claude-haiku-4-5-20251001'}
]
const claude={id:'c',models:claudeModels} as unknown as Account

it('names the actual Claude version behind every engine alias',()=>{
  expect(claudeModels.map(option=>modelOptionLabel(option,true))).toEqual(['Par défaut du compte · Opus 5.5 (1M)','Opus 5.5 (1M)','Fable 5.1 (1M)','Sonnet 5','Haiku 4.5'])
  expect(claudeModelName({value:'sonnet',label:'Sonnet'})).toBeUndefined()
  expect(modelOptionLabel({value:'sonnet',label:'Sonnet (recommended)'},true)).toBe('Sonnet')
})

it('shows the version in the composer trigger, including the account default',()=>{
  expect(modelLabel('default',claude)).toBe('Par défaut · Opus 5.5 (1M)')
  expect(modelLabel(undefined,claude)).toBe('Par défaut · Opus 5.5 (1M)')
  expect(modelLabel('claude-fable-5-1[1m]',claude)).toBe('Fable 5.1 (1M)')
  expect(modelLabel('claude-opus-5-5',claude)).toBe('Opus 5.5')
  expect(modelLabel('default',{id:'n'} as Account)).toBe('Par défaut du compte')
})

// The list the same accounts returned with engine 2.1.321 (2026-11-10): aliases first, then pinned versions.
const engine321:ModelOption[]=[
  {value:'default',label:'Default (recommended)',resolvedModel:'claude-opus-5-5'},
  {value:'opus',label:'Opus 5.5',resolvedModel:'claude-opus-5-5'},
  {value:'fable',label:'Fable 5.2',resolvedModel:'claude-fable-5-2'},
  {value:'sonnet',label:'Sonnet 5.5',resolvedModel:'claude-sonnet-5-5'},
  {value:'haiku',label:'Haiku 5.5',resolvedModel:'claude-haiku-5-5'},
  {value:'claude-fable-5-1',label:'Fable 5.1',resolvedModel:'claude-fable-5-1'},
  {value:'claude-haiku-4-5-20251001',label:'Haiku 4.5',resolvedModel:'claude-haiku-4-5-20251001'},
  {value:'claude-sonnet-5',label:'Sonnet 5',resolvedModel:'claude-sonnet-5'},
  {value:'claude-opus-4-8',label:'Opus 4.8',resolvedModel:'claude-opus-4-8'}
]

it('labels the newer engine list and sets superseded pinned versions apart',()=>{
  expect(engine321.slice(0,5).map(option=>modelOptionLabel(option,true))).toEqual(['Par défaut du compte · Opus 5.5','Opus 5.5','Fable 5.2','Sonnet 5.5','Haiku 5.5'])
  expect([...previousModelValues(engine321)]).toEqual(['claude-fable-5-1','claude-haiku-4-5-20251001','claude-sonnet-5','claude-opus-4-8'])
  // Without a newer alias of its family, a pinned id is the current version, not a previous one.
  expect(previousModelValues(claudeModels).size).toBe(0)

  // Engine 2.1.354 (2026-12-21): Opus 5.6 and Sonnet 5.6 move 5.5 ids into Previous versions.
  const engine354:ModelOption[]=[
    {value:'default',label:'Default (recommended)',resolvedModel:'claude-opus-5-6'},
    {value:'opus',label:'Opus 5.6',resolvedModel:'claude-opus-5-6'},
    {value:'claude-opus-5-5',label:'Opus 5.5',resolvedModel:'claude-opus-5-5',supportsFastMode:true},
    {value:'fable',label:'Fable 5.2',resolvedModel:'claude-fable-5-2',supportsFastMode:true},
    {value:'sonnet',label:'Sonnet 5.6',resolvedModel:'claude-sonnet-5-6'},
    {value:'claude-sonnet-5-5',label:'Sonnet 5.5',resolvedModel:'claude-sonnet-5-5'},
    {value:'haiku',label:'Haiku 5.5',resolvedModel:'claude-haiku-5-5'}
  ]
  expect(engine354.map(option=>modelOptionLabel(option,true))).toEqual([
    'Par défaut du compte · Opus 5.6','Opus 5.6','Opus 5.5','Fable 5.2','Sonnet 5.6','Sonnet 5.5','Haiku 5.5'
  ])
  expect([...previousModelValues(engine354)]).toEqual(['claude-opus-5-5','claude-sonnet-5-5'])
  expect(modelLabel('opus',{id:'c354',models:engine354} as unknown as Account)).toBe('Opus 5.6')
})

it('keeps the provider’s own labels outside native Claude accounts',()=>{
  const codex={id:'x',provider:'codex',models:[{value:'gpt-6.1-sol',label:'GPT-6.1 Sol'}]} as unknown as Account
  expect(modelLabel('gpt-6.1-sol',codex)).toBe('GPT-6.1 Sol')
  const routed={value:'claude-opus-5.5',label:'Claude Opus 5.5 (Experiential)'}
  expect(modelOptionLabel(routed,false)).toBe('Claude Opus 5.5 (Experiential)')
})

afterEach(()=>{vi.restoreAllMocks()})

it('says how long ago in the language of the app, then the date once a month has passed',()=>{
  const now=new Date(2026,11,28,15,5).getTime(),minute=60_000,day=1440*minute
  vi.useFakeTimers({now})
  try {
    const said=()=>[-minute,0,5*minute,3*60*minute,29*day,30*day,400*day].map(ago=>relative(now-ago))
    expect(said()).toEqual(['à l’instant','à l’instant','il y a 5 min','il y a 3 h','il y a 29 j','28 nov. 2026','23 nov. 2025'])
    expect([clockTime(now/1000),clockTime((now+day)/1000)]).toEqual(['15:05','mar. 29 15:05'])
    prefs.language='en'
    expect(said()).toEqual(['just now','just now','5 min ago','3 h ago','29 d ago','28 Nov 2026','23 Nov 2025'])
    expect([clockTime(now/1000),clockTime((now+day)/1000)]).toEqual(['15:05','Tue 29 15:05'])
  } finally {prefs.language='fr';vi.useRealTimers()}
})

it('marks the window inactive while another app has focus, after idle timeout, and wakes on input with aligned indicator clocks',()=>{
  vi.useFakeTimers()
  try {
    const root=document.createElement('div'),focus=vi.spyOn(document,'hasFocus').mockReturnValue(false)
    const synced=[{animationName:'agent-orbit',startTime:321},{animationName:'unrelated',startTime:99}]
    ;(root as unknown as {getAnimations:()=>typeof synced}).getAnimations=()=>synced
    const stop=trackWindowActivity(root)
    expect(root.classList.contains('window-inactive')).toBe(true)
    focus.mockReturnValue(true);window.dispatchEvent(new Event('focus'))
    expect(root.classList.contains('window-inactive')).toBe(false)
    expect(synced[0].startTime).toBe(0);expect(synced[1].startTime).toBe(99)
    // Idle for a full minute pauses endless indicators.
    vi.advanceTimersByTime(WINDOW_IDLE_PAUSE_MS-1)
    expect(root.classList.contains('window-inactive')).toBe(false)
    vi.advanceTimersByTime(1)
    expect(root.classList.contains('window-inactive')).toBe(true)
    // Any user input wakes immediately and re-aligns indicator clocks.
    synced[0].startTime=555
    window.dispatchEvent(new Event('keydown'))
    expect(root.classList.contains('window-inactive')).toBe(false)
    expect(synced[0].startTime).toBe(0)
    focus.mockReturnValue(false);window.dispatchEvent(new Event('blur'))
    expect(root.classList.contains('window-inactive')).toBe(true)
    stop()
    expect(root.classList.contains('window-inactive')).toBe(false)
  } finally {
    vi.useRealTimers()
  }
})

it('never animates an endless indicator once per display frame, and pauses them all in the background',()=>{
  const css=[
    'src/renderer/src/styles.css',
    'src/renderer/src/components/agent-activity.css',
    'src/renderer/src/components/recovery.css',
    'src/renderer/src/components/apex-chats.css'
  ].map(file=>readFileSync(file,'utf8')).join('\n')
  for(const rule of css.match(/animation:[^;]*\binfinite\b[^;]*;/g) ?? []) expect(rule,rule).not.toMatch(/\blinear\b/)
  for(const selector of [
    '.window-inactive .agent-activity-orbit',
    '.window-inactive .spinner',
    '.window-inactive .recovery-pill-icon.spinning',
    '.window-inactive .apex-chat-spinner',
    '.window-inactive .msg.streaming'
  ]) expect(css).toContain(selector)
})

// Load Manager: one queue for the heavy commands of every conversation, a margin always kept free on this Mac,
// and a plain account of what runs where, what waits and why. Contract shared by the dispatcher, the app and the view.

export type LoadCommandKind='typecheck'|'lint'|'tests'|'solidity'|'web-build'|'browser-tests'|'other-build'|'remote'
/** `mac`, or the id of a machine given by a connector. */
export type LoadPlace='mac'|`machine:${string}`
export type LoadPressure='normal'|'warning'|'critical'|'unknown'
export type LoadHeat='nominal'|'fair'|'serious'|'critical'|'unknown'

/** Why a command waits, or why it stays where it is. The view turns each one into a sentence: never show the code. */
export type LoadReason=
  |'mac-busy'          // our own jobs and the rest leave no room under the margin
  |'mac-taken'         // macOS or the user's own apps hold the cores: `cause` names them
  |'memory'|'heat'|'disk'
  |'behind-others'     // room exists, older commands go first
  |'machines-full'     // every machine is full and the Mac has no room either
  |'project-not-allowed'|'kind-stays-here'|'has-secret'
  |'started-in-margin' // waited over the limit, started alone with its smallest size

export interface LoadMac {
  cores:number
  /** Cores never given to our jobs. */
  margin:number
  /** Null until the first reading, and again when a reading fails: never shown as zero. */
  busy:number|null
  /** Busy cores among the fast ones, when the Mac has two kinds. */
  fast?:{busy:number;cores:number}
  measuredAt:number|null
  freeDiskBytes:number|null
  memory:LoadPressure
  heat:LoadHeat
}
export interface LoadJob {
  id:string
  kind:LoadCommandKind
  /** Folder name only, never a path or arguments. */
  project:string
  conversationId?:string
  /** `idle`: running but computing nothing for 5 minutes. `unknown-end`: its machine was lost after the start. */
  state:'waiting'|'running'|'idle'|'unknown-end'
  place?:LoadPlace
  places:number
  /** When it entered this state. */
  since:number
  ahead?:number
  reason?:LoadReason
  /** What holds the cores, for `mac-taken`. */
  cause?:string
  /** The first machine was lost and this is the second run. */
  again?:boolean
}
export interface LoadFinished {
  id:string;kind:LoadCommandKind;project:string;conversationId?:string;place:LoadPlace
  startedAt:number;finishedAt:number
  /** `unseen`: on this Mac the program takes the place of our wrapper, so only its conversation sees the result.
   *  `unknown`: its machine was lost, nobody knows. Never show one as the other. */
  end:'seen'|'unseen'|'unknown'
  /** Only with `seen`. */
  exit:number|null
  waitedMs:number
}
export interface LoadMachine {
  id:string;name:string;state:'ready'|'starting'|'silent'|'gone'
  places:number;free:number
  perHour?:number
}
/** Heavy work the queue does not own. `slowed`: moved to the efficiency cores for now. */
export interface LoadOutside {name:string;cores:number;conversationId?:string;system:boolean;slowed?:boolean}
export interface LoadConversations {
  active:number;waiting:number
  /** Delegated conversations allowed to answer together right now, never above `max`. */
  limit:number;max:number
  /** `mac-busy`: held under `max` to keep the margin. */
  reason:'max'|'mac-busy'|'unknown'
}
export interface LoadCleaned {at:number;what:'server'|'browser'|'simulator'|'process'|'build-files';name:string;detail?:string}
/** Only what the connector reports: Apex uses machines that already run and never turns one on. */
export interface LoadSpending {unit:string;left:number|null;perHour:number|null}

export interface LoadView {
  /** `stopped`: the dispatcher does not answer, commands run on this Mac one at a time. */
  status:'off'|'starting'|'on'|'stopped'
  mac:LoadMac
  jobs:LoadJob[]
  finished:LoadFinished[]
  machines:LoadMachine[]
  /** `none`: nothing configured. `failed`: configured but its last answer was an error. */
  connector:{state:'none'|'ok'|'failed';name?:string;error?:string}
  outside:LoadOutside[]
  conversations:LoadConversations
  /** Absent: this version does not clean. `never`: not run yet. */
  cleaner?:{state:'never'|'ok'|'failed';at:number|null}
  cleaned:LoadCleaned[]
  spending?:LoadSpending
}

export interface LoadSettings {
  /** Cores always left free. Undefined: a fifth of the cores, at least one. */
  margin?:number
  /** Delegated conversations answering together, at most. */
  maxConversations?:number
  /** Program that reaches the user's own machines, chosen in a file dialog. */
  connector?:string
  /** Main git folder and `origin` of the projects allowed to leave this Mac. */
  allowedProjects?:{folder:string;origin:string|null}[]
}

export const LOAD_MAX_CONVERSATIONS=24
export const LOAD_FINISHED_KEPT=30
export const loadMargin=(cores:number,settings?:Pick<LoadSettings,'margin'>):number=>{
  const asked=settings?.margin
  const wanted=typeof asked==='number' && Number.isFinite(asked)?asked:Math.max(1,Math.round(cores/5))
  // One core at least stays usable for our jobs: a margin of the whole Mac would block the queue for ever.
  return Math.min(Math.max(0,wanted),Math.max(0,cores-1))
}
export function emptyLoadView(cores:number,settings?:LoadSettings,status:LoadView['status']='off'):LoadView {
  const max=settings?.maxConversations ?? LOAD_MAX_CONVERSATIONS
  return {
    status,
    mac:{cores,margin:loadMargin(cores,settings),busy:null,measuredAt:null,freeDiskBytes:null,memory:'unknown',heat:'unknown'},
    jobs:[],finished:[],machines:[],connector:{state:'none'},outside:[],
    conversations:{active:0,waiting:0,limit:max,max,reason:'unknown'},cleaned:[]
  }
}

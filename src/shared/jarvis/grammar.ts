// Deterministic French grammar for Jarvis (spec 5.4, 5.5). Pure: text in, parsed command out.
// Slots stay raw here; plan.ts resolves them against Apex's own lists.
import {fold} from './fold'

export type NavAction =
  | 'openConversation'|'next'|'previous'|'newConversation'|'showFolder'|'foldFolder'|'search'|'clearSearch'
  | 'showArchived'|'hideArchived'|'openProjects'|'openProject'|'backToConversations'
  | 'openSettings'|'openActivity'|'openArtifacts'|'openDesign'|'closePanel'
  | 'browserOpen'|'browserClose'|'browserNewTab'|'browserBack'|'browserForward'|'browserReload'|'browserZoomIn'|'browserZoomOut'|'browserFind'|'browserNavigate'|'openLocalServer'
  | 'scrollTop'|'scrollBottom'|'loadEarlier'|'markAllSeen'|'markRead'|'markUnread'|'detach'|'write'|'sendDraft'
  | 'stopResponse'|'stopLocal'|'deny'|'status'|'digest'|'summarize'|'click'
  | 'pin'|'unpin'|'archive'|'unarchive'|'rename'|'placeFolder'|'autoFolder'|'fork'

export type JarvisControl = 'stopSpeaking'|'repeat'|'pause'|'off'|'cancel'|'confirm'|'close'|'wake'

type SettingSlot = 'account'|'model'|'effort'|'mode'|'value'|'cwd'|'project'
export interface SettingSegment {slot:SettingSlot;raw:string;preposition?:'sur'|'en'}

export type Parsed =
  | {kind:'empty'}
  | {kind:'control';control:JarvisControl}
  | {kind:'choice';index:number}
  | {kind:'never'}
  | {kind:'nav';action:NavAction;slot?:string;original?:string}
  | {kind:'compound';target?:string;newConversation?:{where?:string};settings:SettingSegment[];fast?:boolean;message?:string;incomplete?:boolean;explicitSend?:boolean}
  | {kind:'unknown';original:string;targetClause?:string;splits?:{target:string;message:string}[]}

interface Token {f:string;start:number;end:number;sep?:boolean}

const NUMBER_WORDS:Record<string,string>={zero:'0',un:'1',une:'1',deux:'2',trois:'3',quatre:'4',cinq:'5',six:'6',sept:'7',huit:'8',neuf:'9',dix:'10'}
const FAMILIES=new Set(['fable','opus','sonnet','haiku','gpt','codex','o3','o4'])

/** Splits the original text into folded word tokens with their original spans, merging number forms. */
export function tokenize(text:string):Token[] {
  const raw:Token[]=[]
  const re=/(\d+(?:[.,]\d+)?)|([\p{L}\p{N}]+)|([,;:!?]|\.(?!\d))/gu
  for(const match of text.matchAll(re)) {
    const start=match.index ?? 0,end=start+match[0].length
    if(match[3]){raw.push({f:'',start,end,sep:true});continue}
    const f=fold(match[0]).replace(/,/g,'.')
    for(const part of f.split(' ').filter(Boolean))raw.push({f:part,start,end})
  }
  // Merge "<n> virgule|point <m>" and family + spelled version ("fable cinq deux").
  const out:Token[]=[]
  for(let i=0;i<raw.length;i++) {
    const t=raw[i],n=(token?:Token)=>token && !token.sep?NUMBER_WORDS[token.f] ?? (/^\d+$/.test(token.f)?token.f:undefined):undefined
    if(n(t)!==undefined && (raw[i+1]?.f==='virgule' || raw[i+1]?.f==='point') && n(raw[i+2])!==undefined){
      out.push({f:`${n(t)}.${n(raw[i+2])}`,start:t.start,end:raw[i+2].end});i+=2;continue
    }
    if((t.f==='1' || t.f==='un') && (raw[i+1]?.f==='million' || raw[i+1]?.f==='m')){out.push({f:'1m',start:t.start,end:raw[i+1].end});i++;continue}
    const prev=out[out.length-1]
    if(prev && FAMILIES.has(prev.f) && n(t)!==undefined && !t.f.includes('.')) {
      const next=raw[i+1],minor=n(next)
      if(minor!==undefined && minor.length===1 && next && !next.sep){out.push({f:`${n(t)}.${minor}`,start:t.start,end:next.end});i++;continue}
      out.push({...t,f:n(t)!});continue
    }
    out.push(t)
  }
  while(out.length && out[out.length-1].sep)out.pop()
  return out
}

class Cursor {
  constructor(readonly tokens:Token[],readonly text:string) {}
  words(from:number,to=this.tokens.length):string {return this.tokens.slice(from,to).filter(t=>!t.sep).map(t=>t.f).join(' ')}
  /** Matches a folded regex anchored at token `from`; returns the index after the consumed tokens. */
  match(from:number,pattern:RegExp):{next:number;groups:string[]}|null {
    const parts:string[]=[],offsets:number[]=[]
    let length=0
    for(let i=from;i<this.tokens.length;i++) {
      const t=this.tokens[i]
      offsets.push(length)
      const piece=t.sep?'|':t.f
      parts.push(piece);length+=piece.length+1
    }
    const joined=parts.join(' ')
    const m=joined.match(new RegExp(`^(?:${pattern.source})(?= |$)`))
    if(!m)return null
    const consumed=m[0].length
    let count=0
    while(count<offsets.length && offsets[count]<consumed)count++
    return {next:from+count,groups:m.slice(1).map(group=>(group ?? '').replace(/\s*\|\s*/g,' ').trim())}
  }
  original(from:number,to=this.tokens.length):string {
    if(from>=this.tokens.length)return ''
    const start=this.tokens[from].start,end=to>=this.tokens.length?this.text.length:this.tokens[to].start
    return this.text.slice(start,end).trim()
  }
  isSep(i:number):boolean {return !!this.tokens[i]?.sep}
}

const POLITE=/\b(?:s il te plait|s il te plais|s il vous plait|stp|svp)\b/
const CONNECTOR=/^(?:et|puis|ensuite|apres|aussi|alors)$/

// Settings: the verb and preposition consumed before a value.
const SETTING_HEADS:{re:RegExp;slot:SettingSlot;preposition?:'sur'|'en'}[]=[
  {re:/(?:mets|met|mais|passe|bascule|change|utilise|prends|prend)(?: moi)?(?: la conversation| la| le)? (?:sur |vers |au |a )?(?:le |un )?compte/,slot:'account'},
  {re:/(?:le )?compte/,slot:'account'},
  {re:/(?:mets|met|mais|passe|change|utilise|prends|prend)(?: moi)? (?:sur |en |au |vers )?(?:le |un )?modele/,slot:'model'},
  {re:/(?:le )?modele/,slot:'model'},
  {re:/(?:mets|met|mais|passe|change)(?: moi)? (?:l )?effort (?:en |a |au |sur )?/,slot:'effort'},
  {re:/(?:l )?effort(?: en| a| au)?/,slot:'effort'},
  {re:/(?:mets|met|mais|passe|bascule)(?: moi)? (?:en |au )?mode/,slot:'mode'},
  {re:/mode/,slot:'mode'},
  {re:/(?:mets|met|mais|passe|bascule)(?: moi)?(?: la| le)? (?:sur|vers)/,slot:'value',preposition:'sur'},
  {re:/(?:mets|met|mais|passe|bascule)(?: moi)?(?: la| le)? (?:en|au|a)/,slot:'value',preposition:'en'},
  {re:/(?:utilise|prends|prend)/,slot:'value',preposition:'en'}
]
const DRAFT_HEADS:{re:RegExp;slot:SettingSlot}[]=[
  {re:/(?:dans|sur) le (?:dossier|repertoire|repo)/,slot:'cwd'},
  {re:/(?:dans|sur) le projet/,slot:'project'}
]

const EFFORT_VALUES:[RegExp,string][]=[
  [/tres eleve|tres elevee|tres haut|x high|xhigh|extra high|ex high|xl/, 'xhigh'],
  [/faible|low|bas/, 'low'],
  [/moyen|moyenne|medium|normal/, 'medium'],
  [/eleve|elevee|high|aie|aille|hai|ail|haut/, 'high'],
  [/max|maximum|maximal/, 'max'],
  [/ultra/, 'ultra']
]
const MODE_VALUES:[RegExp,string][]=[
  [/sans permission|sans permissions|sans autorisation|bypass/, 'bypassPermissions'],
  [/accepte les modifs|accepter les modifs|accepte les modifications|accepter les modifications|accepte les edits/, 'acceptEdits'],
  [/manuel|manuelle|par defaut/, 'default'],
  [/plan/, 'plan'],
  [/auto|automatique/, 'auto']
]

export function effortValue(raw:string):string|undefined {const v=fold(raw);return EFFORT_VALUES.find(([re])=>new RegExp(`^(?:${re.source})$`).test(v))?.[1]}
export function modeValue(raw:string):string|undefined {const v=fold(raw).replace(/^mode /,'');return MODE_VALUES.find(([re])=>new RegExp(`^(?:${re.source})$`).test(v))?.[1]}

const BARE_EFFORT=new RegExp(`(?:${EFFORT_VALUES.map(([re])=>re.source).join('|')})`)
const BARE_MODE=new RegExp(`(?:mode )?(?:${MODE_VALUES.map(([re])=>re.source).join('|')})`)
const BARE_MODEL=/(?:fable|opus|sonnet|haiku|gpt)(?: \d+(?:\.\d+)?)?(?: 1m)?/
const FAST_ON=/(?:active|allume|mets|met)(?: le)? mode rapide|mode rapide (?:on|active)/
const FAST_OFF=/(?:coupe|desactive|eteins|arrete|enleve)(?: le)? mode rapide|mode rapide (?:off|desactive)/

const SEND_VERB=/(?:dis|demande|ecris|reponds|explique|precise|rappelle|envoie|dites|demandez) (?:lui|leur)(?: (?:de|d|que|qu))?/
const SEND_PLAIN=/(?:demande|dis|dit|ecris|envoie)(?: (?:de|d|que|qu))?/

const NEVER=[
  /(?:supprime|supprimer|efface|effacer|detruis|vire|jette)(?! la recherche)(?: .*)?/,
  /(?:deconnecte|deconnecter|delogue|logout)(?: .*)?/,
  /(?:ajoute|ajouter|cree|creer|retire|retirer|enleve|connecte|connecter)(?: un| le| ce| mon)? compte(?: .*)?/,
  /(?:.* )?(?:cle|cles) (?:api|d api)(?: .*)?/,
  /(?:utilise|utiliser|depense|depenser|consomme|prends)(?: un| le| mon| ton)? (?:reset|credit|credits|crédit)(?: .*)?/,
  /(?:installe|installer|lance|applique)(?: la)? mise a jour(?: .*)?|mets a jour(?: .*)?|update(?: .*)?/,
  /(?:appaire|apparie|appairer|associe|associer|jumelle)(?: .*)?|(?:.* )?appairage(?: .*)?/,
  /(?:revoque|revoquer|reinitialise|reinitialiser|reset)(?: .*)?/,
  /(?:paie|payer|achete|acheter|transfere|transferer|finance|financer|envoie des fonds|fais un virement|signe la transaction)(?: .*)?|(?:ouvre|utilise|vide|recharge) (?:le |mon )?(?:wallet|portefeuille)(?: .*)?/,
  /(?:autorise|autoriser|approuve|approuver|accepte la demande|accepte la permission|toujours autoriser|valide la demande|valide le plan|approuve le plan)(?: .*)?/,
  /(?:supprime|retire|enleve)(?: le)? (?:dossier|projet)(?: .*)?/,
  /(?:(?:ouvre|lance|affiche|relance)(?: moi)? (?:l )?)?(?:assistant de configuration|configuration guidee)(?: .*)?/,
  /quitte(?: apex)?(?: .*)?|ferme apex/
]

const NAV:{re:RegExp;action:NavAction;slot?:number;originalSlot?:boolean}[]=[
  {re:/(?:ouvre|affiche|montre|lance)(?: moi)? (?:le |un )?navigateur(?: integre)?/,action:'browserOpen'},
  {re:/(?:ferme|cache|masque)(?: moi)? (?:le )?navigateur(?: integre)?/,action:'browserClose'},
  {re:/(?:ouvre(?: moi)? )?(?:un )?nouvel onglet/,action:'browserNewTab'},
  {re:/retour|page precedente|reviens en arriere/,action:'browserBack'},
  {re:/page suivante|avance/,action:'browserForward'},
  {re:/recharge(?: la page)?|rafraichis(?: la page)?/,action:'browserReload'},
  {re:/zoome|zoom avant|agrandis(?: la page)?/,action:'browserZoomIn'},
  {re:/dezoome|zoom arriere|reduis(?: la page)?/,action:'browserZoomOut'},
  {re:/(?:cherche|trouve) (.+) dans la page/,action:'browserFind',slot:1,originalSlot:true},
  {re:/ouvre(?: moi)? (?:le )?serveur local/,action:'openLocalServer'},
  {re:/(?:conversation |la conversation )?suivante/,action:'next'},
  {re:/(?:conversation |la conversation )?precedente/,action:'previous'},
  {re:/(?:remonte|montre|affiche|ouvre)(?: moi)? (?:les |toutes les )?conversations (?:dans|de|du|des) (?:le dossier )?(.+)/,action:'showFolder',slot:1},
  {re:/(?:montre|ouvre|affiche|deplie|remonte)(?: moi)? (?:le )?dossier (.+)/,action:'showFolder',slot:1},
  {re:/(?:les )?conversations (?:dans|de|du) (.+)/,action:'showFolder',slot:1},
  {re:/deplie (.+)/,action:'showFolder',slot:1},
  {re:/replie(?: le dossier)? (.+)/,action:'foldFolder',slot:1},
  {re:/(?:remonte|monte)(?: moi)? (?:tout )?en haut|tout en haut|remonte au debut/,action:'scrollTop'},
  {re:/(?:descends|descend|va)(?: moi)? (?:tout )?en bas|tout en bas|descends a la fin/,action:'scrollBottom'},
  {re:/charge (?:la suite|plus|les anciens messages|l historique|les messages precedents)/,action:'loadEarlier'},
  {re:/efface la recherche|vide la recherche|annule la recherche/,action:'clearSearch'},
  {re:/(?:cherche|recherche) (.+)/,action:'search',slot:1,originalSlot:true},
  {re:/(?:montre|affiche|ouvre)(?: moi)? les archivees|(?:montre|affiche) les conversations archivees/,action:'showArchived'},
  {re:/(?:cache|masque) les archivees|(?:cache|masque) les conversations archivees/,action:'hideArchived'},
  {re:/ouvre(?: moi)? les projets|montre(?: moi)? les projets/,action:'openProjects'},
  {re:/(?:ouvre|montre|affiche)(?: moi)? le projet (.+)/,action:'openProject',slot:1},
  {re:/retour aux conversations|reviens aux conversations/,action:'backToConversations'},
  {re:/(?:ouvre|affiche|montre)(?: moi)? (?:les )?(?:reglages|parametres|preferences|options)/,action:'openSettings'},
  {re:/(?:ouvre|affiche|montre)(?: moi)? (?:l |le panneau d )?activite/,action:'openActivity'},
  {re:/(?:ouvre|affiche|montre)(?: moi)? (?:les )?artifacts?/,action:'openArtifacts'},
  {re:/(?:ouvre|affiche|montre)(?: moi)? (?:la )?palette(?: design)?/,action:'openDesign'},
  {re:/ferme (?:ca|ce panneau|le panneau|les reglages|l activite|la palette)/,action:'closePanel'},
  {re:/marque (?:tout|toutes les conversations) comme (?:vu|vues|lu|lues)|tout marquer comme vu/,action:'markAllSeen'},
  {re:/marque(?: la| le)?(?: (.+?))? comme non (?:lue|lu)/,action:'markUnread',slot:1},
  {re:/marque(?: la| le)?(?: (.+?))? comme (?:lue|lu|vue|vu)/,action:'markRead',slot:1},
  {re:/(?:ouvre|mets)(?: moi)? (.+?) dans une (?:nouvelle |autre )?fenetre/,action:'detach',slot:1},
  {re:/detache(?: la| le)?(?: (.+))?/,action:'detach',slot:1},
  {re:/arrete(?: moi)? le travail local(?: de| du| dans)?(?: (.+))?/,action:'stopLocal',slot:1},
  {re:/arrete la reponse|arrete de repondre|interromps(?: la| le)?(?: reponse)?|stoppe la reponse/,action:'stopResponse'},
  {re:/(?:stoppe|interromps|arrete) (.+)/,action:'stopResponse',slot:1},
  {re:/refuse(?: la demande| la permission| ca)?/,action:'deny'},
  {re:/qu est ce qui tourne|qui attend|statut|ou on en est|ou en est on|qu est ce qui se passe/,action:'status'},
  {re:/(?:vas y )?(?:resume|resumes|recapitule)(?: moi)? (?:tout|tous les trucs|toutes les conversations|les conversations|ce qui s est passe)|fais(?: moi)? le point|recap|quoi de neuf/,action:'digest'},
  {re:/qu est ce qu (?:il|elle) a dit|qu est ce qu (?:il|elle) dit|(?:resume|resumes)(?: moi)?(?: la conversation)?(?: (.+))?/,action:'summarize',slot:1},
  {re:/(?:clique|appuie|tape) sur (.+)/,action:'click',slot:1,originalSlot:true},
  {re:/epingle(?: la| le|s la)?/,action:'pin'},
  {re:/desepingle(?: la| le)?/,action:'unpin'},
  {re:/desarchive(?: la| le)?(?: (.+))?/,action:'unarchive',slot:1},
  {re:/archive(?: la| le)?(?: (.+))?/,action:'archive',slot:1},
  {re:/renomme(?: la| le)?(?: conversation)? en (.+)/,action:'rename',slot:1,originalSlot:true},
  {re:/(?:range|deplace|mets)(?: la| le)? dans (?:le dossier )?(.+)/,action:'placeFolder',slot:1},
  {re:/classement automatique|range automatiquement/,action:'autoFolder'},
  {re:/(?:cree|fais)(?: moi)? une copie|duplique(?: la| le)?/,action:'fork'},
  {re:/ecris (?!lui|leur)(.+)/,action:'write',slot:1,originalSlot:true},
  {re:/envoie(?: le message| le brouillon| ca)?/,action:'sendDraft'},
  {re:/va sur (?:le site )?([a-z0-9-]+(?: (?:point|\|) [a-z0-9-]+)*? (?:point|\|) (?:com|fr|io|org|net|dev|app|ai|co|ch|be|eu|me))/,action:'browserNavigate',slot:1},
  {re:/mets (.+?) en vue/,action:'openConversation',slot:1},
  {re:/(?:ouvre|retourne sur|retourne dans|retourne a|reviens sur|reviens dans|reviens a|va sur|va dans|montre|affiche)(?: moi)? (.+)/,action:'openConversation',slot:1}
]

const CONTROLS:[RegExp,JarvisControl][]=[
  [/stop|chut|tais toi|silence|ta gueule|ferme la/,'stopSpeaking'],
  [/repete|tu peux repeter|redis/,'repeat'],
  [/pause|mets toi en pause/,'pause'],
  [/coupe toi|eteins toi|desactive toi|arrete d ecouter|au revoir/,'off'],
  [/annule|non|laisse tomber|oublie|non merci|annule ca/,'cancel'],
  [/vas y|oui|go|confirme|envoie le|envoie la|c est parti/,'confirm'],
  [/merci|c est bon|rien|ca ira|ok merci|c est tout/,'close']
]
const CHOICES:[RegExp,number][]=[
  [/(?:la |le )?(?:premiere|premier|une|un)/,0],[/(?:la |le )?(?:deuxieme|second|seconde|deux)/,1],[/(?:la |le )?(?:troisieme|trois)/,2],[/(?:la |le )?(?:derniere|dernier)/,-1]
]

export interface ParseOptions {wake:boolean}

/** Parses the text after the wake word (or a follow-up utterance). */
export function parse(input:string,options:ParseOptions):Parsed {
  const text=input.replace(/\s+/g,' ').trim()
  const cursor=new Cursor(tokenize(text),text)
  const tokens=cursor.tokens
  let start=0
  // Leading fillers: "vas-y", "allez", politeness anywhere is dropped from matching only.
  const skipFillers=(from:number):number=>{
    let i=from
    for(;;) {
      if(cursor.isSep(i)){i++;continue}
      const m=cursor.match(i,/vas y|allez|bon|alors|euh|ok|dis moi|s il te plait|s il te plais|stp|svp/)
      if(m && m.next<tokens.length){i=m.next;continue}
      return i
    }
  }
  start=skipFillers(0)
  const words=cursor.words(start).replace(POLITE,'').replace(/\s+/g,' ').trim()
  if(!words)return {kind:'empty'}
  const whole=(re:RegExp):boolean=>new RegExp(`^(?:${re.source})$`).test(words)
  for(const [re,control] of CONTROLS)if(whole(re))return {kind:'control',control}
  for(const [re,index] of CHOICES)if(whole(re))return {kind:'choice',index}
  // "vas-y" alone was consumed as a filler: it confirms.
  if(start>=tokens.length || !cursor.words(start))return {kind:'control',control:'confirm'}

  // A topic for a new conversation is draft text, not an instruction to send.
  const createChat=cursor.match(start,/(?:cree|lance|fais|ouvre)(?: moi)? (?:un |une )?(?:nouveau |nouvelle )?(?:chat|conversation)/)
  const about=createChat && cursor.match(createChat.next,/(?:sur|concernant|a propos de)/)
  if(about) {
    let end=about.next
    while(end<tokens.length && !cursor.isSep(end) && !CONNECTOR.test(tokens[end].f))end++
    const topic=cleanMessage(cursor.original(about.next,end),false)
    if(topic) {
      let folder:string|undefined
      let after=end
      while(cursor.isSep(after) || CONNECTOR.test(tokens[after]?.f ?? ''))after++
      const place=cursor.match(after,/(?:range|ranger|classe|mets|met)(?: la| le)? (?:dans|sous)(?: le| la)?(?: dossier| repertoire| sous repertoire)?/)
      if(place)folder=cursor.words(place.next).trim()
      return {kind:'nav',action:'newConversation',original:topic,...(folder?{slot:folder}:{})}
    }
  }

  // "Dans cette conversation, dis ça" refers to the view, not a title to search.
  const here=cursor.match(start,/(?:dans|sur) (?:cette|la) conversation/)
  if(here) {
    let next=here.next
    while(cursor.isSep(next))next++
    const send=cursor.match(next,/(?:dis|dit|ecris|envoie|demande)(?: (?:lui|leur))?(?: (?:de|d|que|qu))?/)
    if(send) {
      const message=cleanMessage(cursor.original(send.next),true)
      return {kind:'compound',target:'cette conversation',settings:[],explicitSend:true,...(message?{message}:{incomplete:true})}
    }
  }

  // Leading target clause "dans|sur|pour <C>," (not a slot keyword).
  let targetClause:string|undefined
  let body=start
  const lead=cursor.match(start,/(?:dans|sur|pour)(?: la conversation)?/)
  if(lead) {
    const keyword=cursor.match(lead.next,/(?:le |un |la )?(?:compte|modele|effort|mode|dossier|projet|repertoire)/)
    if(!keyword) {
      let end=lead.next
      while(end<tokens.length && !cursor.isSep(end) && !startsCommand(cursor,end))end++
      if(end>lead.next){targetClause=cursor.words(lead.next,end);body=end}
    }
  }

  const neverAt=(i:number):boolean=>NEVER.some(re=>cursor.match(i,new RegExp(`(?:${re.source})$`))!==null)
  const settings:SettingSegment[]=[]
  let fast:boolean|undefined
  let newConversation:{where?:string}|undefined
  let message:string|undefined
  let explicitSend=false
  let incomplete=false
  let i=body
  const skip=(from:number):number=>{
    let j=from
    while(j<tokens.length && (cursor.isSep(j) || CONNECTOR.test(tokens[j].f) || cursor.match(j,/vas y|allez|s il te plait|stp|svp/)!==null)) {
      const polite=cursor.match(j,/vas y|allez|s il te plait|stp|svp/)
      j=polite?polite.next:j+1
    }
    return j
  }
  // A whole-body navigation command (not part of a compound).
  if(!targetClause) {
    if(neverAt(body))return {kind:'never'}
    const nc=cursor.match(body,/(?:(?:ouvre|cree|lance|fais)(?: moi)? (?:un |une )?(?:nouveau |nouvelle )?(?:conversation|chat)|(?:un |une )?(?:nouvelle conversation|nouveau chat))/)
    if(nc) {
      newConversation={}
      i=nc.next
      const where=cursor.match(i,/(?:dans|sur|pour)(?! le compte| le modele)(?: le dossier| le projet| le repo)?/)
      if(where) {
        let end=where.next
        while(end<tokens.length && !cursor.isSep(end) && !startsSetting(cursor,end) && !CONNECTOR.test(tokens[end].f))end++
        if(end>where.next){newConversation.where=cursor.words(where.next,end);i=end}
      }
    } else {
      const isSetting=startsSetting(cursor,body) || bareAt(cursor,body)!==null || cursor.match(body,FAST_ON)!==null || cursor.match(body,FAST_OFF)!==null
      const send=cursor.match(body,SEND_VERB)
      if(!isSetting && !send) {
        for(const nav of NAV) {
          const m=cursor.match(body,new RegExp(`(?:${nav.re.source})$`))
          if(!m)continue
          const group=nav.slot?m.groups[nav.slot-1]:undefined
          let original:string|undefined
          if(nav.originalSlot && group) {
            const range=findSlotRange(cursor,body,group)
            const raw=range?cursor.original(range[0],range[1]):group
            original=nav.action==='write' || nav.action==='rename'?cleanMessage(raw,false):raw.replace(/[\s,;.!?]+$/,'').trim()
          }
          return {kind:'nav',action:nav.action,...(group?{slot:group.replace(POLITE,'').trim()}:{}),...(original?{original}:{})}
        }
      }
    }
  }

  for(let guard=0;guard<40;guard++) {
    i=skip(i)
    if(i>=tokens.length)break
    if(neverAt(i))return {kind:'never'}
    const send=cursor.match(i,SEND_VERB) ?? (settings.length || targetClause || newConversation?cursor.match(i,SEND_PLAIN):null)
    if(send) {
      const rest=cleanMessage(cursor.original(send.next),true)
      if(!rest){incomplete=true;break}
      message=rest;explicitSend=true;break
    }
    if(cursor.match(i,FAST_ON)){fast=true;i=cursor.match(i,FAST_ON)!.next;continue}
    if(cursor.match(i,FAST_OFF)){fast=false;i=cursor.match(i,FAST_OFF)!.next;continue}
    const draftHead=DRAFT_HEADS.map(head=>({head,m:cursor.match(i,head.re)})).find(item=>item.m)
    const head=draftHead ?? SETTING_HEADS.map(h=>({head:h,m:cursor.match(i,h.re)})).find(item=>item.m)
    if(head && head.m) {
      const from=head.m.next
      let end=from
      while(end<tokens.length && !boundary(cursor,end,end>from))end++
      if(end===from){incomplete=true;i=end;break}
      const preposition=(head.head as {preposition?:'sur'|'en'}).preposition
      settings.push({slot:head.head.slot,raw:cursor.words(from,end),...(preposition?{preposition}:{})})
      i=end;continue
    }
    const bare=bareAt(cursor,i)
    if(bare && (settings.length || fast!==undefined || newConversation || (i===body && !targetClause && consumesAll(cursor,bare.next)))) {
      if(!options.wake && !settings.length)return {kind:'unknown',original:text}
      settings.push({slot:'value',raw:cursor.words(i,bare.next)})
      i=bare.next;continue
    }
    // Unparsed: starts the message after settings, a target clause or a new conversation.
    if(settings.length || fast!==undefined || targetClause || newConversation) {
      message=cleanMessage(cursor.original(i),false)
      break
    }
    return {kind:'unknown',original:text,...(targetClause?{targetClause}:{})}
  }
  if(targetClause && !settings.length && fast===undefined && !message && !newConversation && !incomplete) {
    // "dans l'onboarding relance les tests" without a comma: every target/message split, longest target first.
    const splits:{target:string;message:string}[]=[]
    const clauseTokens:number[]=[]
    for(let k=lead!.next;k<body;k++)if(!cursor.isSep(k))clauseTokens.push(k)
    for(let n=clauseTokens.length-1;n>=1;n--) {
      const cut=clauseTokens[n]
      const rest=cleanMessage(cursor.original(cut),false)
      if(rest && !neverAt(cut))splits.push({target:cursor.words(lead!.next,cut),message:rest})
    }
    return {kind:'unknown',original:text,targetClause,splits}
  }
  if(!settings.length && fast===undefined && !message && !newConversation && !incomplete)return {kind:'unknown',original:text,...(targetClause?{targetClause}:{})}
  return {kind:'compound',...(targetClause?{target:targetClause}:{}),...(newConversation?{newConversation}:{}),settings,...(fast!==undefined?{fast}:{}),...(message?{message}:{}),...(incomplete?{incomplete:true}:{}),...(explicitSend?{explicitSend:true}:{})}
}

function consumesAll(cursor:Cursor,from:number):boolean {
  for(let i=from;i<cursor.tokens.length;i++)if(!cursor.isSep(i) && !CONNECTOR.test(cursor.tokens[i].f))return false
  return true
}

function startsSetting(cursor:Cursor,i:number):boolean {
  return SETTING_HEADS.slice(0,8).some(head=>cursor.match(i,head.re)!==null)
    || cursor.match(i,/(?:mets|met|mais|passe|bascule|utilise|change)(?: moi)?(?: la| le)? (?:en|sur|au|vers|a)/)!==null
    || DRAFT_HEADS.some(head=>cursor.match(i,head.re)!==null)
}
function bareAt(cursor:Cursor,i:number):{next:number}|null {
  return cursor.match(i,BARE_EFFORT) ?? cursor.match(i,BARE_MODE) ?? cursor.match(i,BARE_MODEL)
}
function startsCommand(cursor:Cursor,i:number):boolean {
  return startsSetting(cursor,i) || cursor.match(i,SEND_VERB)!==null || cursor.match(i,SEND_PLAIN)!==null || cursor.match(i,FAST_ON)!==null || cursor.match(i,FAST_OFF)!==null
    || NAV.some(nav=>nav.action!=='openConversation' && nav.action!=='browserBack' && cursor.match(i,nav.re)!==null && !/^(?:archive|epingle|detache)/.test(cursor.tokens[i].f))
    || cursor.match(i,/(?:ouvre|retourne|reviens|va)\b/)!==null
}
/** Stops a slot value: separator, connector, another setting head or (after one word) a bare value. */
function boundary(cursor:Cursor,i:number,hasWord:boolean):boolean {
  if(cursor.isSep(i) || CONNECTOR.test(cursor.tokens[i].f))return true
  if(startsSetting(cursor,i) || cursor.match(i,SEND_VERB)!==null || cursor.match(i,FAST_ON)!==null)return true
  if(hasWord && (cursor.match(i,BARE_EFFORT)!==null || cursor.match(i,BARE_MODEL)!==null || cursor.match(i,/(?:mode )?(?:plan|manuel|auto|sans permission)/)!==null))return true
  return false
}
/** Token range [start, end) whose folded words equal the captured slot (to cut the original text). */
function findSlotRange(cursor:Cursor,from:number,group:string):[number,number]|undefined {
  const target=group.split(' ').filter(Boolean)
  for(let start=from;start<cursor.tokens.length;start++) {
    if(cursor.tokens[start].sep || cursor.tokens[start].f!==target[0])continue
    let i=start,matched=0
    while(i<cursor.tokens.length && matched<target.length) {
      if(cursor.tokens[i].sep){i++;continue}
      if(cursor.tokens[i].f!==target[matched])break
      matched++;i++
    }
    if(matched===target.length)return [start,i]
  }
  return undefined
}

/** The message as said: original accents and case, leading connectors removed, first letter capitalized. */
export function cleanMessage(value:string,afterSendVerb:boolean):string {
  let text=value.trim().replace(/^[\s,;:.!?-]+/,'')
  for(let n=0;n<4;n++) {
    const before=text
    text=text.replace(/^(?:et|puis|ensuite|alors)\b[\s,]*/i,'')
    if(afterSendVerb)text=text.replace(/^(?:de|d’|d'|que|qu’|qu')\s*/i,'')
    if(text===before)break
  }
  text=text.replace(/\s*(?:,?\s*s['’]il te pla[iî]t|,?\s*stp|,?\s*svp)\s*[.!?]?$/i,'').trim()
  text=text.replace(/[\s,;]+$/,'')
  if(!text)return ''
  return text[0].toLocaleUpperCase('fr-FR')+text.slice(1)
}

import {realpathSync,statSync} from 'node:fs'
import {resolve as resolvePath} from 'node:path'
import {isSensitivePath} from './sensitivePaths'

// Agent control of the integrated browser, at parity with a desktop browser extension: trusted
// mouse/keyboard input through the Chrome DevTools protocol and a page model computed in an
// isolated JavaScript world, so page scripts cannot tamper with element discovery.

/** One key or combination, for example `Enter`, `a`, `Meta+a`, `Shift+Tab`, `Control+Shift+K`. */
export interface KeyStroke {key:string;code:string;keyCode:number;text?:string;modifiers:number;commands?:string[]}

const MODIFIERS:Record<string,number>={alt:1,option:1,control:2,ctrl:2,meta:4,cmd:4,command:4,shift:8}
const NAMED:Record<string,[string,string,number,string?]>={
  enter:['Enter','Enter',13,'\r'],return:['Enter','Enter',13,'\r'],tab:['Tab','Tab',9],escape:['Escape','Escape',27],esc:['Escape','Escape',27],
  backspace:['Backspace','Backspace',8],delete:['Delete','Delete',46],space:[' ','Space',32,' '],' ':[' ','Space',32,' '],
  arrowup:['ArrowUp','ArrowUp',38],arrowdown:['ArrowDown','ArrowDown',40],arrowleft:['ArrowLeft','ArrowLeft',37],arrowright:['ArrowRight','ArrowRight',39],
  up:['ArrowUp','ArrowUp',38],down:['ArrowDown','ArrowDown',40],left:['ArrowLeft','ArrowLeft',37],right:['ArrowRight','ArrowRight',39],
  home:['Home','Home',36],end:['End','End',35],pageup:['PageUp','PageUp',33],pagedown:['PageDown','PageDown',34],insert:['Insert','Insert',45]
}
const PUNCTUATION:Record<string,[string,number]>={'-':['Minus',189],'=':['Equal',187],'[':['BracketLeft',219],']':['BracketRight',221],'\\':['Backslash',220],';':['Semicolon',186],"'":['Quote',222],',':['Comma',188],'.':['Period',190],'/':['Slash',191],'`':['Backquote',192]}
// Chromium on macOS needs explicit editing commands for these shortcuts when input comes from CDP.
const MAC_COMMANDS:Record<string,string>={a:'selectAll',z:'undo'}

export function parseKeyStroke(value:unknown,platform=process.platform):KeyStroke {
  if(typeof value!=='string' || !value || value.length>40)throw Error('Touche invalide : utilise par exemple Enter, a, Meta+a ou Shift+Tab.')
  const parts=value==='+'?['+']:value.split('+').map(part=>part.trim()).filter(Boolean)
  if(value.endsWith('++'))parts.push('+')
  const main=parts.pop()
  if(!main)throw Error('Touche invalide.')
  let modifiers=0
  for(const part of parts){const bit=MODIFIERS[part.toLowerCase()];if(!bit)throw Error(`Modificateur inconnu : ${part}. Utilise Shift, Control, Alt ou Meta.`);modifiers|=bit}
  const lower=main.toLowerCase()
  let stroke:KeyStroke
  if(NAMED[lower]){const [key,code,keyCode,text]=NAMED[lower];stroke={key,code,keyCode,text,modifiers}}
  else if(/^f([1-9]|1[0-2])$/.test(lower)){const n=Number(lower.slice(1));stroke={key:'F'+n,code:'F'+n,keyCode:111+n,modifiers}}
  else if(/^[a-z]$/i.test(main)){const shifted=(modifiers&8)!==0;const key=shifted?main.toUpperCase():main.toLowerCase();stroke={key,code:'Key'+main.toUpperCase(),keyCode:main.toUpperCase().charCodeAt(0),text:key,modifiers}}
  else if(/^[0-9]$/.test(main))stroke={key:main,code:'Digit'+main,keyCode:48+Number(main),text:main,modifiers}
  else if(PUNCTUATION[main]){const [code,keyCode]=PUNCTUATION[main];stroke={key:main,code,keyCode,text:main,modifiers}}
  else if([...main].length===1)stroke={key:main,code:'',keyCode:0,text:main,modifiers}
  else throw Error(`Touche non prise en charge : ${main}.`)
  // Copy, cut and paste would read or overwrite the user's clipboard from a tab they may not see.
  const editModifier=platform==='darwin'?4:2
  if(((modifiers&editModifier) && !(modifiers&1) && ['c','x','v'].includes(lower)) || (platform!=='darwin' && lower==='insert' && (modifiers&(2|8))))throw Error('Le presse-papiers n’est pas accessible à l’agent : utilise browser_type pour saisir du texte et browser_read pour lire la page.')
  // Control/Meta/Alt shortcuts do not type their character.
  if(modifiers&(1|2|4))delete stroke.text
  if(platform==='darwin' && (modifiers&4) && !(modifiers&(1|2))) {
    const command=lower==='z' && (modifiers&8)?'redo':MAC_COMMANDS[lower]
    if(command)stroke.commands=[command]
  }
  return stroke
}

/** The CDP modifier bitmask for named modifiers: Alt=1, Control=2, Meta=4, Shift=8. */
export function modifierMask(value:unknown):number {
  if(value===undefined || value===null)return 0
  if(!Array.isArray(value) || value.length>4)throw Error('Modificateurs invalides.')
  let mask=0
  for(const entry of value){const bit=typeof entry==='string'?MODIFIERS[entry.toLowerCase()]:undefined;if(!bit)throw Error(`Modificateur inconnu : ${String(entry)}.`);mask|=bit}
  return mask
}

/**
 * Page agent script, run in an isolated world. Plain ES5-compatible JavaScript in a string so no
 * bundler transform can rewrite it. Never throws: every outcome is a JSON-safe object.
 */
export const PAGE_AGENT=String.raw`(function(cmd,a){
try{
var ATTR='data-relais-ref';
var OWN=window.__apexOwnRefs||(window.__apexOwnRefs=Object.create(null));
var VAULT_TRACKED=window.__apexVaultTracked||(window.__apexVaultTracked=[]);
var ROLES=' button link checkbox radio switch tab menuitem menuitemcheckbox menuitemradio option combobox textbox searchbox slider spinbutton treeitem listbox ';
function clean(s,n){return String(s==null?'':s).replace(/\s+/g,' ').trim().slice(0,n||160)}
function txt(el){return clean(el.innerText!=null?el.innerText:el.textContent,400)}
function each(cb){
  var queue=[{root:document.documentElement,ox:0,oy:0,depth:0}],n=0;
  while(queue.length){
    var item=queue.shift();if(!item.root)continue;
    var doc=item.root.ownerDocument||document;
    var walker=doc.createTreeWalker(item.root,1);
    var el=item.root.nodeType===1?item.root:walker.nextNode();
    while(el){
      if(++n>25000)return;
      if(cb(el,item.ox,item.oy,item.depth)===false)return;
      if(el.shadowRoot&&item.depth<8)queue.push({root:el.shadowRoot,ox:item.ox,oy:item.oy,depth:item.depth+1});
      if((el.tagName==='IFRAME'||el.tagName==='FRAME')&&item.depth<5){
        var inner=null;try{inner=el.contentDocument}catch(e){inner=null}
        if(inner&&inner.documentElement){var fr=el.getBoundingClientRect();queue.push({root:inner.documentElement,ox:item.ox+fr.left+el.clientLeft,oy:item.oy+fr.top+el.clientTop,depth:item.depth+1})}
      }
      el=walker.nextNode();
    }
  }
}
function win(el){return (el.ownerDocument&&el.ownerDocument.defaultView)||window}
function role(el){return clean(el.getAttribute('role'),30).toLowerCase()}
function crossFrame(el){if(el.tagName!=='IFRAME'&&el.tagName!=='FRAME')return false;try{return !(el.contentDocument&&el.contentDocument.documentElement)}catch(e){return true}}
function interactive(el){
  var t=el.tagName,r=role(el);
  if(t==='A')return el.hasAttribute('href')||el.hasAttribute('onclick')||!!r;
  if(t==='INPUT')return String(el.type).toLowerCase()!=='hidden';
  if(t==='BUTTON'||t==='TEXTAREA'||t==='SELECT'||t==='SUMMARY')return true;
  if(t==='LABEL')return !!el.control;
  if((t==='VIDEO'||t==='AUDIO')&&el.controls)return true;
  if(crossFrame(el))return true;
  if(r&&ROLES.indexOf(' '+r+' ')>=0)return true;
  if(el.isContentEditable&&!(el.parentElement&&el.parentElement.isContentEditable))return true;
  var ti=el.getAttribute('tabindex');if(ti!==null&&ti!=='-1'&&el!==el.ownerDocument.body)return true;
  if(el.hasAttribute('onclick'))return true;
  var w=win(el),cs=w.getComputedStyle(el);
  if(cs.cursor==='pointer'){var p=el.parentElement;if(!p||w.getComputedStyle(p).cursor!=='pointer')return true}
  return false;
}
function label(el){
  var v=el.getAttribute('aria-label');if(v)return clean(v);
  var by=el.getAttribute('aria-labelledby');
  if(by){var doc=el.ownerDocument,s=by.split(/\s+/).map(function(id){var n=doc.getElementById(id);return n?txt(n):''}).join(' ');if(clean(s))return clean(s)}
  var t=el.tagName;
  if(el.labels&&el.labels.length){var l=txt(el.labels[0]);if(l)return clean(l)}
  if(t==='INPUT'||t==='TEXTAREA'||t==='SELECT')return clean(el.getAttribute('placeholder')||el.getAttribute('name')||el.getAttribute('title')||el.id||'');
  if(t==='IFRAME'||t==='FRAME')return clean(el.getAttribute('title')||el.getAttribute('name')||el.src||'frame');
  var s2=txt(el);if(s2)return clean(s2);
  var img=el.querySelector&&el.querySelector('img[alt],svg[aria-label],[title]');
  return clean(el.getAttribute('title')||el.getAttribute('alt')||el.getAttribute('data-testid')||(img&&(img.getAttribute('alt')||img.getAttribute('aria-label')||img.getAttribute('title')))||'');
}
function context(el){
  var p=el.parentElement;
  for(var i=0;p&&i<3;i++,p=p.parentElement){var s=clean(p.innerText,120);if(s)return s}
  return '';
}
function state(el){
  var s={},t=el.tagName,type=String(el.type||'').toLowerCase();
  if(t==='INPUT'&&(type==='checkbox'||type==='radio'))s.checked=el.checked;
  if(t==='LABEL'&&el.control&&(el.control.type==='checkbox'||el.control.type==='radio'))s.checked=el.control.checked;
  var v=el.getAttribute('aria-checked');if(v!==null)s.checked=v==='mixed'?'mixed':v==='true';
  v=el.getAttribute('aria-pressed');if(v!==null)s.pressed=v==='true';
  v=el.getAttribute('aria-selected');if(v!==null)s.selected=v==='true';
  v=el.getAttribute('aria-expanded');if(v!==null)s.expanded=v==='true';
  v=el.getAttribute('data-state');if(v)s.dataState=clean(v,30);
  if(el.disabled||el.getAttribute('aria-disabled')==='true')s.disabled=true;
  if(t==='SELECT'){var o=el.options[el.selectedIndex];s.value=o?clean(o.text,120):'';s.options=[].slice.call(el.options,0,40).map(function(x){return clean(x.text,80)})}
  else if(t==='INPUT'||t==='TEXTAREA'){if(type==='password'||VAULT_TRACKED.indexOf(el)>=0)s.value=el.value?'(hidden)':'';else if(type!=='checkbox'&&type!=='radio'&&type!=='file'&&type!=='submit'&&type!=='button')s.value=clean(el.value,200)}
  else if(el.isContentEditable)s.value=clean(el.innerText,200);
  return s;
}
function geometry(el,ox,oy){
  var r=el.getBoundingClientRect(),w=win(el),cs=w.getComputedStyle(el);
  return {x:ox+r.left,y:oy+r.top,w:r.width,h:r.height,hidden:cs.visibility==='hidden'||cs.display==='none'||(cs.opacity!==''&&Number(cs.opacity)===0)};
}
function entry(el,ox,oy){
  var g=geometry(el,ox,oy),t=el.tagName.toLowerCase(),e={ref:el.getAttribute(ATTR),tag:t};
  var r=role(el);if(r)e.role=r;
  if(el.type&&t==='input')e.type=String(el.type).toLowerCase();
  var l=label(el);if(l)e.label=l;else{var c=context(el);if(c)e.context=c}
  if(t==='a'&&el.href)e.href=String(el.href).slice(0,240);
  if(crossFrame(el)){e.frame='cross-origin';e.note='Use browser_screenshot coordinates to act inside this frame.'}
  var s=state(el);for(var k in s)e[k]=s[k];
  e.box=[Math.round(g.x),Math.round(g.y),Math.round(g.w),Math.round(g.h)];
  var vw=window.innerWidth,vh=window.innerHeight;
  e.inViewport=g.w>0&&g.h>0&&g.x<vw&&g.y<vh&&g.x+g.w>0&&g.y+g.h>0;
  if(g.hidden||g.w<2||g.h<2)e.visuallyHidden=true;
  return e;
}
function assign(el,next){if(!el.getAttribute(ATTR)){var ref='e'+next.value;el.setAttribute(ATTR,ref);OWN[ref]=1;next.value++}}
function signature(e){return e.tag+'|'+(e.role||'')+'|'+(e.label?'L'+e.label:'C'+(e.context||''))}
// Text of the row holding a control (table, list, or the nearest text around it for div-built grids):
// a re-mounted "Close" must still belong to the same position.
function rowText(el){var r=el.closest?el.closest('tr,li,[role=row],[role=listitem]'):null;return r?clean(r.innerText!=null?r.innerText:r.textContent,160):context(el)}
function matches(e,q){var hay=(e.label||'')+' '+(e.context||'')+' '+(e.href||'')+' '+(e.value||'')+' '+(e.role||'')+' '+e.tag;return hay.toLowerCase().indexOf(q)>=0}
function read(){
  var start=Math.max(a.firstRef||1,typeof window.__apexNextRef==='number'?window.__apexNextRef:1);
  var next={value:start},found=[],tagged=Object.create(null);
  each(function(el,ox,oy){
    var own=el.getAttribute(ATTR);
    if(own!==null){if(!/^e\d{1,12}$/.test(own)||!OWN[own])el.removeAttribute(ATTR);else(tagged[own]=tagged[own]||[]).push(el)}
    if(!interactive(el))return;
    var g=geometry(el,ox,oy),t=el.tagName,type=String(el.type||'').toLowerCase();
    var keepHidden=t==='INPUT'&&(type==='checkbox'||type==='radio'||type==='file');
    if((g.w<1||g.h<1||g.hidden)&&!keepHidden)return;
    found.push([el,ox,oy]);
  });
  // A copied element (cloneNode, duplicated row) carries its source's ref: every copy gets a fresh one.
  for(var dup in tagged)if(tagged[dup].length>1)for(var j=0;j<tagged[dup].length;j++)tagged[dup][j].removeAttribute(ATTR);
  var q=a.query?String(a.query).toLowerCase():'';
  var list=[],seen=Object.create(null),nodes=Object.create(null);
  for(var i=0;i<found.length;i++){var it=found[i];assign(it[0],next);var e=entry(it[0],it[1],it[2]);nodes[e.ref]=it[0];var sig=signature(e);seen[sig]=(seen[sig]||0)+1;if(q&&!matches(e,q))continue;list.push(e)}
  list.sort(function(x,y){return (y.inViewport?1:0)-(x.inViewport?1:0)});
  var limit=Math.max(1,Math.min(400,a.limit||250)),shown=list.slice(0,limit),body=document.body?document.body.innerText||'':'';
  // Identical controls ("Close" on every row) are never found again by identity, and a re-mounted
  // control must sit in a row with the same text: a vanished row never hands its ref to a lookalike.
  var ambiguous=[],rowOf={};
  for(var k2=0;k2<shown.length;k2++){var ref2=shown[k2].ref;if(seen[signature(shown[k2])]>1)ambiguous.push(ref2);var rt=rowText(nodes[ref2]);if(rt)rowOf[ref2]=rt}
  var off=Math.max(0,a.textOffset||0),size=Math.max(0,Math.min(40000,a.textLength==null?22000:a.textLength));
  var de=document.documentElement;
  return {title:document.title,url:location.href,
    viewport:{width:window.innerWidth,height:window.innerHeight,scrollX:Math.round(window.scrollX),scrollY:Math.round(window.scrollY),pageWidth:de?de.scrollWidth:0,pageHeight:de?de.scrollHeight:0,devicePixelRatio:window.devicePixelRatio},
    text:body.slice(off,off+size),textOffset:off,textLength:body.length,
    elements:shown,moreElements:Math.max(0,list.length-limit),nextRef:(window.__apexNextRef=next.value),ambiguousRefs:ambiguous,rowOf:rowOf};
}
function locate(ref){var hit=null,count=0;each(function(el,ox,oy){if(el.getAttribute(ATTR)===ref){count++;if(count>1)return false;hit={el:el,ox:ox,oy:oy}}});return count>1?{dup:true}:hit}
// The page re-rendered the element: find it again by its identity, only if exactly one element without
// a ref of its own matches. Several identical rows ("Close" on every position) must never be guessed.
function relocate(d){
  if(!d||!d.tag)return null;var best=null,count=0;
  each(function(el,ox,oy){
    if(count>1)return false;
    if(el.getAttribute(ATTR)!==null||!interactive(el))return;
    if(el.tagName.toLowerCase()!==d.tag||(d.role&&role(el)!==d.role))return;
    if(d.label?label(el)!==d.label:(context(el)!==(d.context||'')))return;
    if(rowText(el)!==(d.row||''))return;
    var g=geometry(el,ox,oy);if(g.w<1&&g.h<1)return;
    count++;best={el:el,ox:ox,oy:oy};
  });
  if(count!==1)return null;
  best.el.setAttribute(ATTR,a.ref);OWN[a.ref]=1;
  return best;
}
function findRef(){
  var f=locate(a.ref);
  if(f&&f.dup)return {error:'stale',message:'Référence '+a.ref+' en double sur la page : relis la page avec browser_read.'};
  if(!f){f=relocate(a.descriptor);if(f)f.re=true}
  return f||{error:'stale',message:'Référence '+a.ref+' introuvable : la page a changé. Relis la page avec browser_read.'};
}
function describe(el){if(!el)return 'nothing';var l=label(el);return el.tagName.toLowerCase()+(el.id?'#'+el.id:'')+(l?' "'+l.slice(0,60)+'"':'')}
function owns(el,hit){
  if(!hit)return false;
  if(hit===el||el.contains(hit))return true;
  if(el.labels)for(var i=0;i<el.labels.length;i++)if(el.labels[i]===hit||el.labels[i].contains(hit))return true;
  if(el.tagName==='LABEL'&&el.control&&(el.control===hit))return true;
  return false;
}
function point(){
  var found=findRef();if(found.error)return found;
  var reResolved=!!found.re,el=found.el,type=String(el.type||'').toLowerCase(),file=el.tagName==='INPUT'&&type==='file';
  // Uploads set files on the input itself: a hidden (display:none) file input is a valid target.
  if(a.purpose==='upload')return file?{x:0,y:0,upload:true}:{error:'file',message:'Cet élément n’est pas un champ de fichier (input type=file).'};
  if(file)return {error:'file',message:'Ce champ ouvre une fenêtre de fichiers : utilise browser_upload avec ce ref.'};
  var g=geometry(el,found.ox,found.oy),vw=window.innerWidth,vh=window.innerHeight;
  var hiddenNative=el.tagName==='INPUT'&&(type==='checkbox'||type==='radio')&&el.labels&&el.labels.length;
  if((g.w<1||g.h<1)&&!hiddenNative)return {error:'hidden',message:'Référence '+a.ref+' périmée : l’élément n’est plus visible. Relis la page.'};
  if(!(g.x>=0&&g.y>=0&&g.x+g.w<=vw&&g.y+g.h<=vh)){try{el.scrollIntoView({block:'center',inline:'center',behavior:'instant'})}catch(e){el.scrollIntoView()}var again=locate(a.ref);if(again&&!again.dup)found=again;el=found.el;g=geometry(el,found.ox,found.oy)}
  var target=el;
  if((g.w<2||g.h<2||g.hidden)&&el.labels&&el.labels.length){target=el.labels[0];var lf=found;g=geometry(target,lf.ox,lf.oy)}
  // Hit-test in the element's own tree: a document only sees the host of a shadow root.
  var rootNode=target.getRootNode?target.getRootNode():null,doc=rootNode&&rootNode.elementFromPoint?rootNode:el.ownerDocument,tries=[[.5,.5],[.25,.5],[.75,.5],[.5,.25],[.5,.75],[.15,.15],[.85,.85]];
  for(var i=0;i<tries.length;i++){
    var px=g.x+g.w*tries[i][0],py=g.y+g.h*tries[i][1];
    if(px<0||py<0||px>=vw||py>=vh)continue;
    var hit=doc.elementFromPoint(px-found.ox,py-found.oy);
    if(owns(el,hit)||owns(target,hit))return {x:px,y:py,tag:el.tagName.toLowerCase(),label:label(el),reResolved:reResolved,state:state(el)};
  }
  var cx=g.x+g.w/2,cy=g.y+g.h/2,cover=doc.elementFromPoint(cx-found.ox,cy-found.oy);
  return {x:cx,y:cy,covered:describe(cover),tag:el.tagName.toLowerCase(),label:label(el),reResolved:reResolved,hiddenInput:el.tagName==='INPUT'&&(type==='checkbox'||type==='radio')&&(g.w<2||g.h<2||g.hidden),state:state(el)};
}
function focusRef(){var f=findRef();if(f.error)return f;try{f.el.focus({preventScroll:false})}catch(e){}return {ok:true}}
function fill(){
  var f=findRef();if(f.error)return f;
  var el=f.el,t=el.tagName,type=String(el.type||'').toLowerCase(),v=a.value;
  function fire(){el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))}
  if(t==='SELECT'){
    var opts=[].slice.call(el.options),want=String(v),o=opts.filter(function(x){return x.value===want})[0]||opts.filter(function(x){return clean(x.text)===want})[0]||opts.filter(function(x){return clean(x.text).toLowerCase().indexOf(want.toLowerCase())>=0})[0];
    if(!o)return {error:'option',message:'Option introuvable. Options : '+opts.slice(0,40).map(function(x){return clean(x.text,60)}).join(' | ')};
    el.value=o.value;fire();return {ok:true,value:clean(o.text)};
  }
  var checkable=(t==='INPUT'&&(type==='checkbox'||type==='radio'))||['checkbox','switch','radio','menuitemcheckbox','menuitemradio'].indexOf(role(el))>=0;
  if(checkable){var cur=t==='INPUT'?el.checked:el.getAttribute('aria-checked')==='true';var want2=v===true||v==='true'||v==='on'||v===1;return {toggle:cur!==want2,checked:cur}}
  if(t==='INPUT'||t==='TEXTAREA'){
    var proto=t==='INPUT'?HTMLInputElement.prototype:HTMLTextAreaElement.prototype;
    var setter=Object.getOwnPropertyDescriptor(proto,'value').set;
    try{el.focus()}catch(e){}
    setter.call(el,String(v));fire();return {ok:true,value:type==='password'?'(hidden)':clean(el.value,200)};
  }
  if(el.isContentEditable){el.focus();var d=el.ownerDocument;d.execCommand('selectAll',false);d.execCommand('insertText',false,String(v));return {ok:true,value:clean(el.innerText,200)}}
  return {error:'type',message:'Cet élément n’accepte pas de valeur. Utilise browser_click ou browser_type.'};
}
function wait(){
  if(a.selector){var s=null;try{s=document.querySelector(a.selector)}catch(e){return {error:'selector',message:'Sélecteur CSS invalide.'}}if(s)return {done:true}}
  if(a.text){var b=document.body?document.body.innerText:'';if(b.indexOf(a.text)>=0)return {done:true}}
  if(a.gone){var g2=document.body?document.body.innerText:'';if(g2.indexOf(a.gone)<0)return {done:true}}
  return {done:false,ready:document.readyState};
}
function center(){return {x:window.innerWidth/2,y:window.innerHeight/2,width:window.innerWidth,height:window.innerHeight}}
function scroll(){
  var f=a.ref?findRef():null;
  if(f&&f.error)return f;
  if(f){try{f.el.scrollIntoView({block:'center',inline:'center',behavior:'instant'})}catch(e){f.el.scrollIntoView()}return {ok:true}}
  var x=a.x==null?window.innerWidth/2:a.x,y=a.y==null?window.innerHeight/2:a.y,el=document.elementFromPoint(x,y);
  while(el&&el!==document.documentElement){var cs=getComputedStyle(el);if(/(auto|scroll)/.test(cs.overflowY+cs.overflowX)&&(el.scrollHeight>el.clientHeight||el.scrollWidth>el.clientWidth)){el.scrollBy(a.dx||0,a.dy||0);return {ok:true,scrolled:describe(el)}}el=el.parentElement}
  window.scrollBy(a.dx||0,a.dy||0);return {ok:true,scrolled:'page'};
}
function activate(){var f=findRef();if(f.error)return f;f.el.click();return {ok:true,state:state(f.el)}}
function trackVaultSecret(el){if(VAULT_TRACKED.indexOf(el)<0){if(VAULT_TRACKED.length>32)VAULT_TRACKED=VAULT_TRACKED.filter(function(n){return n&&n.isConnected});VAULT_TRACKED.push(el);window.__apexVaultTracked=VAULT_TRACKED}}
function vaultGuard(){
  var alive=[];
  for(var i=0;i<VAULT_TRACKED.length;i++){var n=VAULT_TRACKED[i];if(n&&n.isConnected){alive.push(n);if(String(n.value||'').length>0)return {present:true}}}
  window.__apexVaultTracked=VAULT_TRACKED=alive;
  return {present:false};
}
function vaultFill(){
  function inType(el){return String(el.type||'text').toLowerCase()}
  function isPass(el){return el.tagName==='INPUT'&&inType(el)==='password'&&!el.disabled&&!el.readOnly}
  function isUser(el){return el.tagName==='INPUT'&&' text email tel url search '.indexOf(' '+inType(el)+' ')>=0&&!el.disabled&&!el.readOnly}
  function isOtp(el){return el.tagName==='INPUT'&&' text tel number password '.indexOf(' '+inType(el)+' ')>=0&&!el.disabled&&!el.readOnly}
  function hint(el){return ((el.getAttribute('autocomplete')||'')+' '+(el.name||'')+' '+(el.id||'')+' '+(el.getAttribute('placeholder')||'')+' '+label(el)).toLowerCase()}
  function setVal(el,val){
    var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
    try{el.focus()}catch(e){}
    setter.call(el,String(val));
    try{el.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText'}))}catch(e){el.dispatchEvent(new Event('input',{bubbles:true}))}
    el.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function pt(item){
    var g=geometry(item.el,item.ox,item.oy),vw=window.innerWidth,vh=window.innerHeight;
    if(!(g.x>=0&&g.y>=0&&g.x+g.w<=vw&&g.y+g.h<=vh)){try{item.el.scrollIntoView({block:'center',inline:'center',behavior:'instant'})}catch(e){}g=geometry(item.el,item.ox,item.oy)}
    return {x:Math.round(g.x+g.w/2),y:Math.round(g.y+g.h/2)};
  }
  function byRef(ref,check,err){
    var f=locate(ref);
    if(f&&f.dup)return {error:'stale',message:'Référence '+ref+' en double sur la page : relis la page avec browser_read.'};
    if(!f)return {error:'stale',message:'Référence '+ref+' introuvable : relis la page avec browser_read.'};
    if(!check(f.el))return {error:'field_type',message:err};
    return {el:f.el,ox:f.ox,oy:f.oy,form:f.el.form||null};
  }
  var userT=null,passT=null,totpT=null;
  if(a.passwordRef){passT=byRef(a.passwordRef,isPass,'Refusé : un mot de passe du coffre ne peut être injecté que dans un champ input type=password.');if(passT.error)return passT}
  if(a.usernameRef){userT=byRef(a.usernameRef,isUser,'Refusé : la référence identifiant doit être un champ input texte/email.');if(userT.error)return userT}
  if(a.totpRef){totpT=byRef(a.totpRef,isOtp,'Refusé : la référence 2FA doit être un champ input.');if(totpT.error)return totpT}
  var vis=[];
  each(function(el,ox,oy){
    if(el.tagName!=='INPUT'||el.disabled||el.readOnly)return;
    var g=geometry(el,ox,oy);if(g.hidden||g.w<2||g.h<2)return;
    vis.push({el:el,ox:ox,oy:oy,form:el.form||null});
  });
  if(a.wantPassword&&!passT){
    var bestP=null,bestPs=-999;
    for(var pi=0;pi<vis.length;pi++){
      var it=vis[pi];if(!isPass(it.el))continue;
      var ac=String(it.el.getAttribute('autocomplete')||'').toLowerCase(),sc=10;
      if(ac.indexOf('current-password')>=0)sc+=10;
      if(ac.indexOf('new-password')>=0)sc-=5;
      if(it.form)sc+=4;
      if(sc>bestPs){bestPs=sc;bestP=it}
    }
    passT=bestP;
  }
  if(a.wantUsername&&!userT){
    var passIdx=passT?vis.findIndex(function(x){return x.el===passT.el}):-1;
    var bestU=null,bestUs=0;
    for(var ui=0;ui<vis.length;ui++){
      var iu=vis[ui];if(!isUser(iu.el)||(passT&&iu.el===passT.el))continue;
      var hu=hint(iu.el),acu=String(iu.el.getAttribute('autocomplete')||'').toLowerCase(),su=0;
      var explicitAc=acu.indexOf('username')>=0||acu.indexOf('email')>=0;
      if(!explicitAc&&/(search|find|filter|query|otp|totp|2fa|mfa|captcha|coupon|promo)/.test(hu))continue;
      if(explicitAc)su+=20;
      if(inType(iu.el)==='email')su+=14;
      if(/(e-?mail|user.?name|login|identifiant|identifier|account|compte|handle|phone|mobile)/.test(hu))su+=10;
      if(passT&&iu.form&&iu.form===passT.form&&ui<passIdx)su+=10;
      else if(passT&&passIdx>0&&ui===passIdx-1)su+=6;
      if(su>bestUs){bestUs=su;bestU=iu}
    }
    userT=bestU;
  }
  if(a.wantTotp&&!totpT){
    var bestT=null,bestTs=0;
    for(var ti=0;ti<vis.length;ti++){
      var it2=vis[ti];if(!isOtp(it2.el)||(userT&&it2.el===userT.el)||(passT&&it2.el===passT.el))continue;
      var ht=hint(it2.el),act=String(it2.el.getAttribute('autocomplete')||'').toLowerCase(),st=0;
      if(act.indexOf('one-time-code')>=0)st+=25;
      if(/(otp|totp|2fa|mfa|authenticator|verification.?code|security.?code|passcode|6-?digit|one.?time)/.test(ht))st+=12;
      if(it2.el.maxLength===1||it2.el.maxLength===6||it2.el.maxLength===8)st+=4;
      if(st>bestTs){bestTs=st;bestT=it2}
    }
    if(bestTs>=10)totpT=bestT;
  }
  var filled=[],last=null,hasPass=false;
  if(a.wantUsername&&userT&&typeof a.username==='string'&&a.username){setVal(userT.el,a.username);filled.push('username');last=userT}
  if(a.wantPassword&&passT&&typeof a.password==='string'&&a.password){setVal(passT.el,a.password);trackVaultSecret(passT.el);filled.push('password');last=passT;hasPass=true}
  if(a.wantTotp&&totpT&&typeof a.totp==='string'&&a.totp){
    var code=String(a.totp);
    if(totpT.el.maxLength===1&&code.length>1){
      var idx=vis.findIndex(function(x){return x.el===totpT.el}),boxes=[];
      for(var bi=idx;bi>=0&&bi<vis.length&&boxes.length<code.length;bi++){
        var b=vis[bi];if(isOtp(b.el)&&b.el.maxLength===1&&b.form===totpT.form)boxes.push(b);else if(boxes.length)break;
      }
      if(boxes.length===code.length){for(var ci=0;ci<boxes.length;ci++)setVal(boxes[ci].el,code.charAt(ci));last=boxes[boxes.length-1]}
      else{setVal(totpT.el,code);last=totpT}
    }else{setVal(totpT.el,code);last=totpT}
    filled.push('totp');
  }
  var submitPoint=null;
  if(a.submit&&last){
    var form=last.form,bestBtn=null,bestBs=0;
    each(function(el,ox,oy){
      if(form&&el.form!==form&&!(form.contains&&form.contains(el)))return;
      var tg=el.tagName,tp=String(el.type||'').toLowerCase(),r2=role(el);
      var isBtn=(tg==='BUTTON')||(tg==='INPUT'&&(tp==='submit'||tp==='button'))||r2==='button';
      if(!isBtn||el.disabled||el.getAttribute('aria-disabled')==='true')return;
      var gb=geometry(el,ox,oy);if(gb.hidden||gb.w<10||gb.h<10)return;
      var lb=(label(el)||txt(el)||'').toLowerCase();
      if(/(google|apple|github|microsoft|sso|passkey|forgot|reset|cancel|back|show|hide|toggle|visibility|voir|masquer|oubli|retour|annul|créer|sign up|register|inscription)/.test(lb))return;
      var sb=0;
      if(tp==='submit')sb+=15;
      if(/^(sign in|log in|login|continue|next|submit|verify|confirm|connexion|se connecter|continuer|suivant|valider|vérifier)/.test(lb))sb+=12;
      else if(/(sign in|log in|continue|next|submit|verify|connexion|se connecter|continuer|valider)/.test(lb))sb+=6;
      if(form)sb+=5;
      if(sb>bestBs){bestBs=sb;bestBtn={el:el,ox:ox,oy:oy}}
    });
    if(bestBtn)submitPoint=pt(bestBtn);
  }
  return {ok:true,filled:filled,hasPasswordFilled:hasPass,lastPoint:last?pt(last):null,submitPoint:submitPoint};
}
function hit(){
  // What the top page shows at a point, through open shadow roots and same-origin frames.
  var x=Number(a.x),y=Number(a.y),el=document.elementFromPoint(x,y),ox=0,oy=0;
  for(var depth=0;el&&depth<16;depth++){
    if(el.shadowRoot&&el.shadowRoot.elementFromPoint){var inner=el.shadowRoot.elementFromPoint(x-ox,y-oy);if(inner&&inner!==el){el=inner;continue}}
    if(el.tagName==='IFRAME'||el.tagName==='FRAME'){
      var r=el.getBoundingClientRect(),cx=ox+r.left+el.clientLeft,cy=oy+r.top+el.clientTop,d=null;
      try{d=el.contentDocument}catch(e){d=null}
      if(d&&d.documentElement){var deeper=d.elementFromPoint(x-cx,y-cy);if(deeper){el=deeper;ox=cx;oy=cy;continue}}
      return {frame:true,rect:[cx,cy,el.clientWidth,el.clientHeight],covered:describe(el)};
    }
    break;
  }
  return el?{frame:false,covered:describe(el)}:{frame:false,covered:'nothing'};
}
var map={read:read,point:point,focus:focusRef,fill:fill,wait:wait,center:center,scroll:scroll,activate:activate,hit:hit,vaultFill:vaultFill,vaultGuard:vaultGuard};
return map[cmd]?map[cmd]():{error:'command',message:'Commande inconnue'};
}catch(err){return {error:'script',message:String(err&&err.message||err).slice(0,300)}}
})`

/** Script for one page-agent command, with JSON arguments. */
export function pageCommand(command:string,args:Record<string,unknown>={}):string {return `${PAGE_AGENT}(${JSON.stringify(command)},${JSON.stringify(args)})`}

/** Main-world lookup used only to obtain a DOM handle (uploads). Same traversal as the page agent. */
export function mainWorldElement(ref:string):string {
  if(!/^e\d{1,12}$/.test(ref))throw Error('Utilise une référence eN issue du dernier browser_read.')
  return `(function(ref){var q=[document.documentElement];while(q.length){var root=q.shift();if(!root)continue;var d=root.ownerDocument||document,w=d.createTreeWalker(root,1),el=root.nodeType===1?root:w.nextNode();while(el){if(el.getAttribute&&el.getAttribute('data-relais-ref')===ref)return el;if(el.shadowRoot)q.push(el.shadowRoot);if(el.tagName==='IFRAME'){try{if(el.contentDocument)q.push(el.contentDocument.documentElement)}catch(e){}}el=w.nextNode()}}return null})(${JSON.stringify(ref)})`
}

/**
 * The integrated browser is Chromium. Electron appends its own and the app's product tokens to the
 * user agent (`Apex/x Electron/x`), which anti-bot checks such as Cloudflare Turnstile and payment
 * risk checks treat as an embedded, automatable browser. Present the plain Chromium identity.
 */
export function cleanUserAgent(value:string):string {
  return value.replace(/ (?!Chrome\/|Safari\/|AppleWebKit\/|Mozilla\/|Version\/|Mobile\/)[A-Za-z][\w.-]*\/[\w.+-]+(?= |$)/g,'').replace(/\s{2,}/g,' ').trim()
}
/** Low-entropy client hints Chromium normally sends to secure origins; Electron omits them. */
export function clientHints(chromeVersion:string,platform=process.platform):Record<string,string> {
  const major=chromeVersion.split('.')[0]
  const name=platform==='darwin'?'macOS':platform==='win32'?'Windows':'Linux'
  return {'sec-ch-ua':`"Not?A_Brand";v="24", "Chromium";v="${major}"`,'sec-ch-ua-mobile':'?0','sec-ch-ua-platform':`"${name}"`}
}
export function sendsClientHints(url:string):boolean {
  try {const target=new URL(url);return target.protocol==='https:' || target.protocol==='wss:' || ((target.protocol==='http:' || target.protocol==='ws:') && ['localhost','127.0.0.1','[::1]'].includes(target.hostname))} catch {return false}
}
/**
 * Google sign-in refuses an Electron browser that claims to be Chrome without Chrome's internals
 * ("This browser or app may not be secure"), yet accepts Electron's own identity. Only these hosts
 * see it: every other site keeps the clean Chromium identity.
 */
const GOOGLE_SIGN_IN_HOSTS=new Set(['accounts.google.com','accounts.youtube.com'])
export function googleSignIn(url:string|undefined):boolean {
  if(!url)return false
  try {const target=new URL(url);return target.protocol==='https:' && GOOGLE_SIGN_IN_HOSTS.has(target.hostname)} catch {return false}
}
export interface BrowserIdentity {native:string;clean:string;hints:Record<string,string>}
interface OutgoingRequest {url:string;referrer?:string;resourceType?:string;requestHeaders:Record<string,string>}
/** A sign-in page, or what it loads and sends; not the site it then sends the tab back to. */
export function signInRequest(request:Omit<OutgoingRequest,'requestHeaders'>):boolean {
  return googleSignIn(request.url) || (request.resourceType!=='mainFrame' && googleSignIn(request.referrer))
}
/** Headers as sent: Electron's identity for Google sign-in, the clean identity and client hints elsewhere. */
export function presentedHeaders(request:OutgoingRequest,identity:BrowserIdentity):Record<string,string> {
  const headers={...request.requestHeaders}
  const agent=Object.keys(headers).find((key)=>key.toLowerCase()==='user-agent') ?? 'User-Agent'
  if(signInRequest(request)){headers[agent]=identity.native;return headers}
  // A tab still switching away from a sign-in page must not carry Electron's identity elsewhere.
  if(headers[agent]===identity.native)headers[agent]=identity.clean
  if(!sendsClientHints(request.url))return headers
  const present=new Set(Object.keys(headers).map((key)=>key.toLowerCase()))
  for(const [name,value] of Object.entries(identity.hints))if(!present.has(name))headers[name]=value
  return headers
}

/** Main-world script in a parent frame: its child iframes, to place cross-origin frames on the page. */
export const IFRAME_RECTS=`(function(){var out=[],q=[document],n=0;while(q.length&&out.length<60&&n<25000){var root=q.shift(),list=root.querySelectorAll('*');for(var i=0;i<list.length&&n<25000;i++,n++){var el=list[i];if(el.shadowRoot)q.push(el.shadowRoot);if(el.tagName!=='IFRAME'&&el.tagName!=='FRAME')continue;var r=el.getBoundingClientRect();out.push({name:el.getAttribute('name')||'',src:el.src||'',x:r.left+el.clientLeft,y:r.top+el.clientTop,w:el.clientWidth,h:el.clientHeight})}}return out})()`

/** The file a path really opens: ".." resolved, then symlinks followed. */
export function realFile(path:string):string {const normal=resolvePath(path);try{return realpathSync.native(normal)}catch{return normal}}
// macOS volumes are case-insensitive by default: compare folded paths.
const fold=(path:string)=>path.normalize('NFC').toLowerCase()
const fileIdentity=(path:string)=>{try{const s=statSync(path);return `${s.dev}:${s.ino}`}catch{return undefined}}
/**
 * Files an agent may upload: never credentials, keys or env files. Judges both the given path and
 * the file it really opens, so symlinks, ".." segments, hard links to protected files and letter
 * case cannot slip one through.
 */
export function uploadAllowed(path:string,protectedPaths:readonly string[],protectedDirs:readonly string[]=[]):string|undefined {return judgeUpload(path,protectedPaths,protectedDirs).refused}
/** The upload decision and the real file it was made for: send exactly that file to the page. */
export function judgeUpload(path:string,protectedPaths:readonly string[],protectedDirs:readonly string[]=[]):{refused?:string;real:string} {
  if(typeof path!=='string' || !path.startsWith('/') || path.includes('\0') || path.length>4096)return {refused:'Chemin absolu requis.',real:''}
  const real=realFile(path)
  const refused=judge(path,real,protectedPaths,protectedDirs)
  return refused?{refused,real}:{real}
}
function judge(path:string,real:string,protectedPaths:readonly string[],protectedDirs:readonly string[]):string|undefined {
  const candidates=[...new Set([resolvePath(path),real].map(fold))]
  const dirs=[...new Set(protectedDirs.flatMap(dir=>[resolvePath(dir),realFile(dir)]).map(fold))]
  if(candidates.some(candidate=>dirs.some(dir=>candidate===dir || candidate.startsWith(dir.endsWith('/')?dir:dir+'/'))))return 'Fichier protégé : profil, sessions ou identifiants de l’application.'
  const guarded=new Set(protectedPaths.flatMap(item=>[resolvePath(item),realFile(item)]).map(fold))
  const identity=fileIdentity(path)
  if(candidates.some(candidate=>guarded.has(candidate)) || (identity && protectedPaths.some(item=>fileIdentity(item)===identity)))return 'Fichier protégé : identifiants ou coffre.'
  // The canonical denylist shared with Agent Chat, output files, previews and attachments.
  if([resolvePath(path),real].some(candidate=>isSensitivePath(candidate)))return 'Fichier sensible refusé : clés, identifiants, variables d’environnement, historiques ou profils de navigateur.'
  return undefined
}

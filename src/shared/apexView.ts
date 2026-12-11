/**
 * Rich views in chat replies: a fenced ```apex-view block holds a self-contained HTML fragment that Apex
 * renders live (charts, dashboards, dropdowns, small interactive tools). It runs in a sandbox with no
 * network, storage, navigation or access to Apex: an opaque-origin iframe on the Mac, a non-persistent
 * WKWebView on the iPhone. The iPhone keeps a Swift copy of the CSS, helper script and CSP below
 * (iphone/ios/Sources/App/Core/ApexViewDocument.swift); test/apexView.test.ts keeps both in sync.
 */
export const APEX_VIEW_LANGUAGE = 'apex-view'
/** Larger blocks stay readable as code: a view that big is a document, not an answer. */
export const APEX_VIEW_MAX_CHARS = 200_000
export const APEX_VIEW_MIN_HEIGHT = 24
export const APEX_VIEW_MAX_HEIGHT = 1200
/** Live views per reply; further ones wait for a click, so a hostile reply cannot spawn hundreds of frames. */
export const APEX_VIEW_LIVE_PER_REPLY = 8

export const APEX_VIEW_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"

export const APEX_VIEW_CSS = `:root{color-scheme:light dark;--text:#1f1e1d;--muted:#73726c;--faint:#a3a29c;--border:#e6e3d9;--surface:#f3f1ea;--accent:#d97757;--series-1:#d97757;--series-2:#4c7fd9;--series-3:#3a9a6e;--series-4:#c39418;--series-5:#8f62cf;--series-6:#cf4f7a}
@media (prefers-color-scheme:dark){:root{--text:#ecebe6;--muted:#a6a39a;--faint:#75736c;--border:#3a3936;--surface:#30302e;--accent:#e08566;--series-1:#e08566;--series-2:#6f9cf0;--series-3:#57b88b;--series-4:#dbb043;--series-5:#a982e0;--series-6:#e0708f}}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:transparent;color:var(--text);font:14px/1.5 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;-webkit-font-smoothing:antialiased;overflow-wrap:break-word}
body{padding:1px 0;overflow-x:auto}
h1,h2,h3,h4{margin:.6em 0 .4em;line-height:1.3;font-weight:600}
p{margin:0 0 .6em}
table{border-collapse:collapse;font-size:13px}
th,td{padding:6px 10px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
th{font-weight:600}
canvas,svg,img,video{max-width:100%}
button,select,input,textarea{font:inherit;color:inherit}
button,select,input,textarea{background:var(--surface);border:1px solid var(--border);border-radius:6px;padding:4px 10px}
button{cursor:pointer}
details{margin:.4em 0}
summary{cursor:pointer;font-weight:600}
a{color:var(--accent)}`

/**
 * Reports its content height (the body's, as the root never reports less than the frame), asks Apex to open
 * http(s) links, surfaces script errors and themes Chart.js.
 */
export const APEX_VIEW_SCRIPT = `(function(){
["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate","RTCSessionDescription"].forEach(function(n){try{Object.defineProperty(window,n,{value:undefined,writable:false,configurable:false})}catch(e){}});
var handler=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.apexView;
function post(m){try{if(handler)handler.postMessage(m);else parent.postMessage({apexView:m},"*")}catch(e){}}
var last=-1;
function size(){var b=document.body,h=Math.ceil(b?b.scrollHeight:document.documentElement.scrollHeight);if(h!==last){last=h;post({type:"size",height:h})}}
addEventListener("load",size);
addEventListener("DOMContentLoaded",function(){size();try{new ResizeObserver(size).observe(document.body)}catch(e){}});
addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var href=a.getAttribute("href")||"";if(href.charAt(0)==="#")return;e.preventDefault();if(/^https?:\\/\\//i.test(a.href))post({type:"open",url:a.href})},true);
addEventListener("error",function(e){post({type:"error",message:String(e.message||"Script error").slice(0,300)})});
if(window.Chart){var s=getComputedStyle(document.documentElement);var v=function(n){return s.getPropertyValue(n).trim()};
Chart.defaults.color=v("--muted");Chart.defaults.borderColor=v("--border");Chart.defaults.font.family='-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif';Chart.defaults.animation=false;
Chart.defaults.plugins.legend.labels.boxWidth=12;
var palette=[1,2,3,4,5,6].map(function(i){return v("--series-"+i)});
Chart.register({id:"apexPalette",beforeUpdate:function(c){c.data.datasets.forEach(function(d,i){var col=palette[i%palette.length];var pie=/^(pie|doughnut|polarArea)$/.test(d.type||c.config.type);if(pie){if(!d.backgroundColor)d.backgroundColor=palette;if(!d.borderColor)d.borderColor="transparent"}else{if(!d.borderColor)d.borderColor=col;if(!d.backgroundColor)d.backgroundColor=col+((d.type||c.config.type)==="line"?"33":"cc")}})}});}
})();`

/** True when the view's code refers to Chart.js, which Apex then loads before it. */
export function apexViewUsesChart(html: string): boolean {
  return /\bChart\b/.test(html)
}

/**
 * The full document for a view: Apex's head (CSP first, theme, helper) always opens the document and the
 * fragment follows it. The HTML parser moves a fragment's own head content (style, title, scripts) after
 * Apex's and merges its html and body tags, so nothing in the fragment can run before the CSP and helper.
 * `chart` is the inline script that defines Chart.js.
 */
export function apexViewDocument(html: string, chart: string): string {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${APEX_VIEW_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${APEX_VIEW_CSS}</style>${apexViewUsesChart(html) ? chart : ''}<script>${APEX_VIEW_SCRIPT}</script>`
  return `<!doctype html><html><head>${head}</head>${html.replace(/^\s*<!doctype[^>]*>/i, '')}`
}

/** A fenced block is complete once its closing fence has arrived: until then a streaming reply shows a placeholder. */
export function fencedBlockClosed(source: string): boolean {
  const open = /^\s*(`{3,}|~{3,})/.exec(source)
  if (!open) return true
  const lines = source.replace(/\s+$/, '').split('\n')
  if (lines.length < 2) return false
  const last = lines[lines.length - 1].replace(/^[\s>]*/, '')
  const fence = open[1]
  return last.length >= fence.length && [...last].every((char) => char === fence[0])
}

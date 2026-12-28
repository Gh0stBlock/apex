// Rich views (```apex-view blocks): the document an agent's HTML fragment runs in. Mirrors
// src/shared/apexView.ts on the Mac; the CSS, helper script and CSP below are verbatim copies of
// APEX_VIEW_CSS, APEX_VIEW_SCRIPT and APEX_VIEW_CSP (test/apexView.test.ts checks they stay identical).
// No UIKit here: Tests/run.sh compiles this file on macOS.

import Foundation

enum ApexViewTemplate {
    static let language = "apex-view"
    /// Larger blocks stay readable as code: a view that big is a document, not an answer.
    static let maxChars = 200_000
    static let minHeight: Double = 24
    static let maxHeight: Double = 1200
    /// Live views per reply; further ones wait for a tap, so a hostile reply cannot spawn many web views.
    static let livePerReply = 8

    static let csp = #"default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"#

    static let css = #"""
:root{color-scheme:light dark;--text:#1f1e1d;--muted:#73726c;--faint:#a3a29c;--border:#e6e3d9;--surface:#f3f1ea;--accent:#d97757;--series-1:#d97757;--series-2:#4c7fd9;--series-3:#3a9a6e;--series-4:#c39418;--series-5:#8f62cf;--series-6:#cf4f7a}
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
a{color:var(--accent)}
"""#

    /// Reports its height, opens http(s) links outside the sandbox, surfaces script errors, themes Chart.js.
    static let script = #"""
(function(){
["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate","RTCSessionDescription"].forEach(function(n){try{Object.defineProperty(window,n,{value:undefined,writable:false,configurable:false})}catch(e){}});
var handler=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.apexView;
function post(m){try{if(handler)handler.postMessage(m);else parent.postMessage({apexView:m},"*")}catch(e){}}
var last=-1;
function size(){var b=document.body,h=Math.ceil(b?b.scrollHeight:document.documentElement.scrollHeight);if(h!==last){last=h;post({type:"size",height:h})}}
addEventListener("load",size);
addEventListener("DOMContentLoaded",function(){size();try{new ResizeObserver(size).observe(document.body)}catch(e){}});
addEventListener("click",function(e){var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a)return;var href=a.getAttribute("href")||"";if(href.charAt(0)==="#")return;e.preventDefault();if(/^https?:\/\//i.test(a.href))post({type:"open",url:a.href})},true);
addEventListener("error",function(e){post({type:"error",message:String(e.message||"Script error").slice(0,300)})});
if(window.Chart){var s=getComputedStyle(document.documentElement);var v=function(n){return s.getPropertyValue(n).trim()};
Chart.defaults.color=v("--muted");Chart.defaults.borderColor=v("--border");Chart.defaults.font.family='-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif';Chart.defaults.animation=false;
Chart.defaults.plugins.legend.labels.boxWidth=12;
var palette=[1,2,3,4,5,6].map(function(i){return v("--series-"+i)});
Chart.register({id:"apexPalette",beforeUpdate:function(c){c.data.datasets.forEach(function(d,i){var col=palette[i%palette.length];var pie=/^(pie|doughnut|polarArea)$/.test(d.type||c.config.type);if(pie){if(!d.backgroundColor)d.backgroundColor=palette;if(!d.borderColor)d.borderColor="transparent"}else{if(!d.borderColor)d.borderColor=col;if(!d.backgroundColor)d.backgroundColor=col+((d.type||c.config.type)==="line"?"33":"cc")}})}});}
})();
"""#

    private static let chartWord = try! NSRegularExpression(pattern: #"\bChart\b"#)
    private static let doctype = try! NSRegularExpression(pattern: #"^\s*<!doctype[^>]*>"#, options: [.caseInsensitive])
    private static let scriptEnd = try! NSRegularExpression(pattern: #"</script"#, options: [.caseInsensitive])

    /// True when the view's code refers to Chart.js, which Apex then loads before it.
    static func usesChart(_ html: String) -> Bool {
        chartWord.firstMatch(in: html, range: NSRange(html.startIndex..., in: html)) != nil
    }

    /// Chart.js inlined as a script tag (the iPhone has no apex-view: scheme to serve it from).
    static func inlineScript(_ source: String) -> String {
        "<script>" + scriptEnd.stringByReplacingMatches(in: source, range: NSRange(source.startIndex..., in: source), withTemplate: "<\\\\/script") + "</script>"
    }

    /// The full document for a view: Apex's head (CSP, theme, helper) always comes first, then the fragment
    /// (a leading doctype removed). The fragment is never searched for <head> or <html>: a comment or a
    /// string could otherwise move the CSP meta, the iPhone's only CSP, after the agent's own script.
    /// Same result as the Mac's apexViewDocument.
    static func document(_ html: String, chart: String) -> String {
        let head = #"<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content=""# + csp + #""><meta name="viewport" content="width=device-width,initial-scale=1"><style>"# + css + "</style>" + (usesChart(html) ? chart : "") + "<script>" + script + "</script>"
        let source = doctype.stringByReplacingMatches(in: html, range: NSRange(html.startIndex..., in: html), withTemplate: "")
        return "<!doctype html><html><head>" + head + "</head>" + source
    }

    /// Injected at document start into every frame (including about:blank/srcdoc iframes) so no child frame
    /// can recover WebRTC or network constructors via a fresh window object.
    static let frameHardeningScript = #"""
(function(){
["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate","RTCSessionDescription","WebSocket","EventSource","XMLHttpRequest","fetch"].forEach(function(n){try{Object.defineProperty(window,n,{value:undefined,writable:false,configurable:false})}catch(e){}});
try{if(window.navigator)Object.defineProperty(window.navigator,"sendBeacon",{value:undefined,writable:false,configurable:false})}catch(e){}
})();
"""#

    /// The URL a view asked to open, if Apex may offer it: https with a host, at most 2048 characters.
    /// The view never opens it itself; the user taps Apex's button under the view.
    static func linkTarget(_ text: String) -> URL? {
        guard text.utf16.count <= 2048, let url = URL(string: text), let scheme = url.scheme?.lowercased(),
              scheme == "https", let host = url.host, !host.isEmpty else { return nil }
        return url
    }

    /// "host/path" for the open button, the path shortened so the button stays on one line, with "?…" when a query exists.
    static func linkLabel(_ url: URL) -> String {
        let host = url.host ?? ""
        let path = url.path == "/" ? "" : url.path
        let shortPath = path.count > 28 ? String(path.prefix(27)) + "…" : path
        let queryMark = url.query != nil ? "?…" : ""
        return host + shortPath + queryMark
    }
}

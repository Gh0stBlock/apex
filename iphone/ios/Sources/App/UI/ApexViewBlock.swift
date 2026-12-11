// Rich views on the iPhone: an agent's ```apex-view HTML rendered live in a sandboxed WKWebView, as on
// the Mac. No network (CSP), no storage (non-persistent data store), no navigation beyond the initial
// load and no access to the app. Links become an explicit open button.

import SwiftUI
import UIKit
import WebKit

@MainActor enum ApexViewResources {
    private static var loadedChart: String?
    private static var chartTask: Task<String, Never>?
    static var cachedChart: String? { loadedChart }
    static let store = WKWebsiteDataStore.nonPersistent()
    static var heights: [Int: CGFloat] = [:]

    static func loadChart() async -> String {
        if let loadedChart { return loadedChart }
        if let existing = chartTask { return await existing.value }
        let url = Bundle.main.url(forResource: "chart.umd.min", withExtension: "js")
        let task = Task.detached(priority: .utility) { () -> String in
            guard let url, let source = try? String(contentsOf: url, encoding: .utf8) else { return "" }
            return ApexViewTemplate.inlineScript(source)
        }
        chartTask = task
        let value = await task.value
        loadedChart = value; chartTask = nil
        return value
    }
}

struct ApexViewBlock: View {
    let html: String
    var pending = false
    var deferred = false
    @State private var height: CGFloat
    @State private var error: String?
    @State private var showCode = false
    @State private var revealed = false
    @State private var visible = false
    @State private var chartScript: String?
    @State private var link: URL?

    private var needsChart: Bool { ApexViewTemplate.usesChart(html) }

    init(html: String, pending: Bool = false, deferred: Bool = false) {
        self.html = html; self.pending = pending; self.deferred = deferred
        _height = State(initialValue: ApexViewResources.heights[html.hashValue] ?? 160)
        _chartScript = State(initialValue: ApexViewResources.cachedChart)
    }

    var body: some View {
        let dashedBorder = RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.borderStrong, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
        if pending {
            Text(L("Vue interactive en préparation…", "Preparing interactive view…"))
                .font(.footnote).foregroundStyle(Theme.muted).frame(maxWidth: .infinity, alignment: .leading)
                .padding(14).overlay(dashedBorder)
        } else if deferred && !revealed {
            Button { revealed = true } label: {
                Label(L("Afficher la vue interactive", "Show interactive view"), systemImage: "play.rectangle")
                    .font(.footnote).foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).padding(.horizontal, 14)
                    .overlay(dashedBorder)
            }
            .buttonStyle(.plain)
        } else if html.utf16.count > ApexViewTemplate.maxChars {
            VStack(alignment: .leading, spacing: 6) {
                CodeBlock(language: ApexViewTemplate.language, text: html)
                Text(L("Vue trop volumineuse pour être affichée.", "View too large to display.")).font(.caption).foregroundStyle(Theme.muted)
            }
        } else {
            VStack(alignment: .leading, spacing: 0) {
                if showCode {
                    CodeBlock(language: ApexViewTemplate.language, text: html)
                } else if visible && (!needsChart || chartScript != nil) {
                    ApexWebView(html: html, chart: needsChart ? (chartScript ?? "") : "", height: $height, error: $error, link: $link)
                        .frame(height: height).accessibilityLabel(L("Vue interactive", "Interactive view"))
                } else {
                    Color.clear.frame(maxWidth: .infinity).frame(height: height)
                        .overlay { if visible { ProgressView().controlSize(.small) } }
                }
                HStack(spacing: 8) {
                    if let error { Text(L("Erreur dans la vue : ", "Error in view: ") + error).font(.caption).foregroundStyle(Theme.warn).lineLimit(1) }
                    if let target = link {
                        Button(L("Ouvrir ", "Open ") + ApexViewTemplate.linkLabel(target) + " ↗") {
                            UIApplication.shared.open(target); link = nil
                        }
                        .font(.caption).foregroundStyle(Theme.accentText).lineLimit(1).frame(minHeight: 44)
                    }
                    Spacer(minLength: 0)
                    Button(showCode ? L("Vue", "View") : L("Code", "Code")) { showCode.toggle() }
                        .font(.caption).foregroundStyle(Theme.muted).frame(minWidth: 44, minHeight: 44)
                }
            }
            .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
            .task(id: visible) {
                guard visible, needsChart, chartScript == nil else { return }
                chartScript = await ApexViewResources.loadChart()
            }
        }
    }
}

private struct ApexWebView: UIViewRepresentable {
    let html: String; let chart: String
    @Binding var height: CGFloat; @Binding var error: String?; @Binding var link: URL?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = ApexViewResources.store
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.dataDetectorTypes = []
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        cfg.userContentController.add(WeakMessageHandler(context.coordinator), name: Coordinator.channel)
        let view = WKWebView(frame: .zero, configuration: cfg)
        view.isOpaque = false; view.backgroundColor = .clear; view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = false; view.scrollView.bounces = false; view.allowsLinkPreview = false
        view.navigationDelegate = context.coordinator; view.uiDelegate = context.coordinator
        context.coordinator.load(html, chart: chart, in: view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self; context.coordinator.load(html, chart: chart, in: view)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeScriptMessageHandler(forName: Coordinator.channel)
        view.navigationDelegate = nil; view.uiDelegate = nil; view.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        static let channel = "apexView"
        var parent: ApexWebView
        private var loaded: String?
        private var loadedHash: Int?
        private var loadedLength: Int?
        private var awaitingInitialLoad = false

        init(_ parent: ApexWebView) { self.parent = parent }

        func load(_ html: String, chart: String, in view: WKWebView) {
            let len = html.utf8.count, h = html.hashValue
            if loadedLength == len, loadedHash == h, html == loaded { return }
            loaded = html; loadedHash = h; loadedLength = len; awaitingInitialLoad = true
            view.loadHTMLString(ApexViewTemplate.document(html, chart: chart), baseURL: nil)
        }

        /// Only the document Apex loads itself. A followed link is refused and offered as an open button.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if action.navigationType == .linkActivated {
                if let text = action.request.url?.absoluteString, let url = ApexViewTemplate.linkTarget(text) { parent.link = url }
                return .cancel
            }
            let scheme = action.request.url?.scheme?.lowercased()
            if awaitingInitialLoad, action.targetFrame?.isMainFrame == true, scheme == nil || scheme == "about" {
                awaitingInitialLoad = false; return .allow
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? { nil }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == Self.channel, message.frameInfo.isMainFrame,
                  let body = message.body as? [String: Any], let type = body["type"] as? String else { return }
            switch type {
            case "size":
                guard let value = (body["height"] as? NSNumber)?.doubleValue, value.isFinite else { return }
                let height = CGFloat(min(max(value, ApexViewTemplate.minHeight), ApexViewTemplate.maxHeight).rounded(.up))
                if let loaded {
                    if ApexViewResources.heights.count >= 200 { ApexViewResources.heights.removeAll() }
                    ApexViewResources.heights[loaded.hashValue] = height
                }
                if parent.height != height { parent.height = height }
            case "open":
                if let text = body["url"] as? String, let url = ApexViewTemplate.linkTarget(text) { parent.link = url }
            case "error":
                if let text = body["message"] as? String { parent.error = String(text.prefix(300)) }
            default: break
            }
        }
    }
}

/// WKUserContentController retains its handlers: a weak hop keeps the coordinator collectable.
@MainActor private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

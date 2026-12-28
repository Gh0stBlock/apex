// Rich views on the iPhone: an agent's ```apex-view HTML rendered live in a sandboxed WKWebView, as on
// the Mac. No network (CSP), no storage (non-persistent data store), no navigation beyond the initial
// load and no access to the app. Links become an explicit open button. Supports Light/Dark appearance
// override, stays mounted once revealed, and opens in a rotatable full-screen sheet for wide grids/charts.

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
    @Environment(\.colorScheme) private var colorScheme
    let html: String
    var pending = false
    var deferred = false
    var mountImmediately = false
    @State private var height: CGFloat
    @State private var error: String?
    @State private var showCode = false
    @State private var revealed = false
    @State private var mounted: Bool
    @State private var expanded = false
    @State private var chartScript: String?
    @State private var link: URL?

    private var needsChart: Bool { ApexViewTemplate.usesChart(html) }

    init(html: String, pending: Bool = false, deferred: Bool = false, mountImmediately: Bool = false) {
        self.html = html; self.pending = pending; self.deferred = deferred; self.mountImmediately = mountImmediately
        _height = State(initialValue: ApexViewResources.heights[html.hashValue] ?? 160)
        _mounted = State(initialValue: mountImmediately)
        _chartScript = State(initialValue: ApexViewResources.cachedChart)
    }

    var body: some View {
        let dashedBorder = RoundedRectangle(cornerRadius: 10).strokeBorder(Theme.borderStrong, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
        if pending {
            Text(L("Vue interactive en préparation…", "Preparing interactive view…"))
                .font(.footnote).foregroundStyle(Theme.muted).frame(maxWidth: .infinity, alignment: .leading)
                .padding(14).overlay(dashedBorder)
        } else if deferred && !revealed {
            Button { revealed = true; mounted = true } label: {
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
            VStack(alignment: .leading, spacing: 4) {
                if showCode {
                    CodeBlock(language: ApexViewTemplate.language, text: html)
                } else if mounted && (!needsChart || chartScript != nil) {
                    ApexWebView(
                        html: html,
                        chart: needsChart ? (chartScript ?? "") : "",
                        colorScheme: colorScheme,
                        scrollable: false,
                        height: $height,
                        error: $error,
                        link: $link
                    )
                    .frame(height: height)
                    .accessibilityLabel(L("Vue interactive", "Interactive view"))
                    .accessibilityIdentifier("apex.view")
                } else {
                    Color.clear.frame(maxWidth: .infinity).frame(height: max(44, height))
                        .overlay { if mounted { ProgressView().controlSize(.small) } }
                }
                HStack(spacing: 10) {
                    if let error {
                        Text(L("Erreur dans la vue : ", "Error in view: ") + error)
                            .font(.caption).foregroundStyle(Theme.warn).lineLimit(1)
                    }
                    if let target = link {
                        Button(L("Ouvrir ", "Open ") + ApexViewTemplate.linkLabel(target) + " ↗") {
                            UIApplication.shared.open(target); link = nil
                        }
                        .font(.caption.weight(.medium)).foregroundStyle(Theme.accentText).lineLimit(1)
                        .padding(.vertical, 6)
                    }
                    Spacer(minLength: 0)
                    if !showCode {
                        Button {
                            Haptics.selection()
                            expanded = true
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.up.left.and.arrow.down.right")
                                Text(L("Agrandir", "Expand"))
                            }
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6).padding(.vertical, 6)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("apex.view.expand")
                        .accessibilityLabel(L("Agrandir la vue interactive", "Expand interactive view"))
                    }
                    Button {
                        Haptics.selection()
                        showCode.toggle()
                    } label: {
                        Text(showCode ? L("Vue", "View") : L("Code", "Code"))
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6).padding(.vertical, 6)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("apex.view.code")
                }
            }
            .onScrollVisibilityChange(threshold: 0.01) { if $0 { mounted = true } }
            .task(id: mounted) {
                guard mounted, needsChart, chartScript == nil else { return }
                chartScript = await ApexViewResources.loadChart()
            }
            .fullScreenCover(isPresented: $expanded) {
                ApexViewFullscreen(html: html, chart: needsChart ? (chartScript ?? "") : "", colorScheme: colorScheme)
            }
            .allowsMediaRotation(while: expanded)
        }
    }
}

/// Full-screen, rotatable viewer for rich interactive views (wide CSS grids, dashboards, tables, charts).
private struct ApexViewFullscreen: View {
    @Environment(\.dismiss) private var dismiss
    let html: String
    let chart: String
    let colorScheme: ColorScheme
    @State private var height: CGFloat = 400
    @State private var error: String?
    @State private var link: URL?
    @State private var showCode = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if showCode {
                    ScrollView {
                        CodeBlock(language: ApexViewTemplate.language, text: html).padding(16)
                    }
                } else {
                    ApexWebView(
                        html: html,
                        chart: chart,
                        colorScheme: colorScheme,
                        scrollable: true,
                        height: $height,
                        error: $error,
                        link: $link
                    )
                    .padding(.horizontal, 14)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                if error != nil || link != nil {
                    Divider()
                    HStack(spacing: 10) {
                        if let error {
                            Text(L("Erreur : ", "Error: ") + error).font(.caption).foregroundStyle(Theme.warn).lineLimit(2)
                        }
                        Spacer(minLength: 0)
                        if let target = link {
                            Button(L("Ouvrir ", "Open ") + ApexViewTemplate.linkLabel(target) + " ↗") {
                                UIApplication.shared.open(target); link = nil
                            }
                            .font(.caption.weight(.semibold)).foregroundStyle(Theme.accentText)
                        }
                    }
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(Theme.sidebar)
                }
            }
            .background(Theme.bg.ignoresSafeArea())
            .navigationTitle(L("Vue interactive", "Interactive view"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(showCode ? L("Vue", "View") : L("Code", "Code")) { showCode.toggle() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L("Fermer", "Close")) { dismiss() }
                        .accessibilityIdentifier("apex.view.close")
                }
            }
        }
    }
}

private struct ApexWebView: UIViewRepresentable {
    let html: String
    let chart: String
    let colorScheme: ColorScheme
    let scrollable: Bool
    @Binding var height: CGFloat
    @Binding var error: String?
    @Binding var link: URL?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = ApexViewResources.store
        cfg.defaultWebpagePreferences.allowsContentJavaScript = true
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = false
        cfg.dataDetectorTypes = []
        cfg.mediaTypesRequiringUserActionForPlayback = .all
        cfg.userContentController.addUserScript(WKUserScript(source: ApexViewTemplate.frameHardeningScript, injectionTime: .atDocumentStart, forMainFrameOnly: false))
        cfg.userContentController.add(WeakMessageHandler(context.coordinator), name: Coordinator.channel)
        let view = WKWebView(frame: .zero, configuration: cfg)
        view.isOpaque = false; view.backgroundColor = .clear; view.scrollView.backgroundColor = .clear
        view.scrollView.isScrollEnabled = scrollable
        view.scrollView.bounces = scrollable
        view.scrollView.alwaysBounceVertical = scrollable
        view.allowsLinkPreview = false
        view.overrideUserInterfaceStyle = colorScheme == .dark ? .dark : .light
        view.navigationDelegate = context.coordinator; view.uiDelegate = context.coordinator
        context.coordinator.load(html, chart: chart, colorScheme: colorScheme, in: view)
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        context.coordinator.parent = self
        let style: UIUserInterfaceStyle = colorScheme == .dark ? .dark : .light
        if view.overrideUserInterfaceStyle != style { view.overrideUserInterfaceStyle = style }
        context.coordinator.load(html, chart: chart, colorScheme: colorScheme, in: view)
    }

    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) {
        view.configuration.userContentController.removeAllUserScripts()
        view.configuration.userContentController.removeScriptMessageHandler(forName: Coordinator.channel)
        view.navigationDelegate = nil; view.uiDelegate = nil; view.stopLoading()
    }

    @MainActor final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        static let channel = "apexView"
        var parent: ApexWebView
        private var loaded: String?
        private var loadedHash: Int?
        private var loadedLength: Int?
        private var loadedScheme: ColorScheme?
        private var awaitingInitialLoad = false

        init(_ parent: ApexWebView) { self.parent = parent }

        func load(_ html: String, chart: String, colorScheme: ColorScheme, in view: WKWebView) {
            let len = html.utf8.count, h = html.hashValue
            if loadedLength == len, loadedHash == h, loadedScheme == colorScheme, html == loaded { return }
            loaded = html; loadedHash = h; loadedLength = len; loadedScheme = colorScheme; awaitingInitialLoad = true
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

// The main screen: the conversation (or a new one) with the conversation list in a side drawer,
// opened by the menu button or an edge swipe. Sidebar controls and vertical scrolling never pan it.

import SwiftUI
import UIKit

/// Holds edge-pan gesture decision outside SwiftUI state so drag updates never double-invalidate MainView.
private final class PanDecisionBox { var value = DrawerPan() }

struct MainView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState(resetTransaction: Transaction(animation: .timingCurve(0.32, 0.72, 0, 1, duration: 0.22))) private var pan = DrawerPan()
    @State private var panDecision = PanDecisionBox()
    @State private var showSettings = false
    @State private var presentation = DrawerPresentation()
    @State private var displayedOpen = false
    @State private var keyboardVisible = false
    @State private var keyboardFallbackTask: Task<Void, Never>?

    private var effectiveReduceMotion: Bool {
        #if APEX_UI_LAYOUT_PROBE
        reduceMotion || ProcessInfo.processInfo.environment["APEX_PROBE_REDUCE_MOTION"] == "1"
        #else
        reduceMotion
        #endif
    }

    var body: some View {
        GeometryReader { geo in
            let width = min(geo.size.width * 0.9, 420)
            let offset = keyboardVisible ? (displayedOpen ? width : 0) : CGFloat(pan.visibleWidth(open: displayedOpen, width: Double(width)))
            let generation = presentation.generation
            ZStack(alignment: .leading) {
                ConversationScreen(showSettings: $showSettings)
                    .accessibilityHidden(presentation.phase != .closed || pan.tracking)
                    // Keep the owning surface alive while an edge pan is tracking so onEnded can fire.
                    .allowsHitTesting(presentation.phase == .closed)
                    .frame(width: geo.size.width, height: geo.size.height)
                    .overlay {
                        if offset > 0 {
                            Button { store.drawerOpen = false } label: {
                                Color.black.opacity(width > 0 ? 0.28 * offset / width : 0).ignoresSafeArea()
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel(L("Fermer la liste des conversations", "Close conversation list"))
                            .accessibilityHidden(true)
                        }
                    }
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 18, coordinateSpace: .named("apex.drawer"))
                            .updating($pan) { v, state, transaction in
                                transaction.animation = nil
                                #if APEX_UI_LAYOUT_PROBE
                                let previousIntent = state.intent
                                #endif
                                state.update(open: displayedOpen, startX: Double(v.startLocation.x),
                                             dx: Double(v.translation.width), dy: Double(v.translation.height), width: Double(width))
                                #if APEX_UI_LAYOUT_PROBE
                                if previousIntent != state.intent { LayoutProbe.recordGesture("update", value: v, intent: state.intent) }
                                #endif
                            }
                            .onChanged { v in
                                panDecision.value.update(open: displayedOpen, startX: Double(v.startLocation.x),
                                                         dx: Double(v.translation.width), dy: Double(v.translation.height), width: Double(width))
                            }
                            .onEnded { v in
                                #if APEX_UI_LAYOUT_PROBE
                                LayoutProbe.recordGesture("ended", value: v, intent: panDecision.value.intent)
                                #endif
                                let wasOpen = displayedOpen
                                store.drawerOpen = panDecision.value.settledOpen(open: wasOpen, width: Double(width), predictedDX: Double(v.predictedEndTranslation.width))
                                panDecision.value = DrawerPan()
                                if !wasOpen, store.drawerOpen { Haptics.selection() }
                            }
                    )
                    .zIndex(0)
                DrawerView(showSettings: $showSettings, isVisible: presentation.phase != .closed || pan.tracking)
                    .frame(width: width, height: geo.size.height)
                    .offset(x: offset - width)
                    .modifier(DrawerAnimationCompletion(value: offset) {
                        guard !pan.tracking, abs(offset - (presentation.targetOpen ? width : 0)) < 0.001 else { return }
                        finishPresentation(generation)
                    })
                    .allowsHitTesting(presentation.acceptsInput && !pan.tracking)
                    .accessibilityHidden(!presentation.acceptsInput || pan.tracking)
                    .accessibilityAction(.escape) { store.drawerOpen = false }
                    .zIndex(1)
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .leading)
            .coordinateSpace(name: "apex.drawer")
            .onChange(of: pan.intent) { _, intent in
                if intent == .pending { DispatchQueue.main.async { if pan.intent == .pending { panDecision.value = DrawerPan() } } }
            }
            .transaction { if effectiveReduceMotion { $0.animation = nil; $0.disablesAnimations = true } }
        }
        .drawerProbeState(presentation, pan: pan)
        .sheet(isPresented: $showSettings) { SettingsView() }
        .onAppear { requestPresentation(store.drawerOpen) }
        .onChange(of: store.drawerOpen) { _, open in requestPresentation(open) }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillChangeFrameNotification)) { note in
            guard let frame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else { return }
            let bottom = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first?.screen.bounds.maxY ?? frame.maxY
            if frame.height > 0 && frame.minY < bottom - 1 { keyboardVisible = true }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
            keyboardFallbackTask?.cancel(); keyboardFallbackTask = nil; keyboardVisible = false
            if let token = presentation.keyboardHidden() { animatePresentation(token) }
        }
        .onDisappear {
            keyboardFallbackTask?.cancel(); keyboardFallbackTask = nil
            presentation.cancel(); displayedOpen = false; keyboardVisible = false; panDecision.value = DrawerPan()
        }
    }

    private func requestPresentation(_ open: Bool) {
        keyboardFallbackTask?.cancel(); keyboardFallbackTask = nil
        let token = presentation.request(open: open, keyboardVisible: keyboardVisible)
        hideKeyboard()
        if let token { animatePresentation(token); return }
        // Safety net if iOS never delivers keyboardDidHide (hardware keyboard / system sheet).
        let gen = presentation.generation
        keyboardFallbackTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled, presentation.generation == gen else { return }
            keyboardVisible = false
            if let fallbackToken = presentation.keyboardHidden() { animatePresentation(fallbackToken) }
        }
    }

    private func animatePresentation(_ token: Int) {
        let target = presentation.targetOpen, unchanged = displayedOpen == target
        withAnimation(effectiveReduceMotion ? nil : .timingCurve(0.32, 0.72, 0, 1, duration: 0.22)) { displayedOpen = target }
        if effectiveReduceMotion || unchanged { DispatchQueue.main.async { finishPresentation(token) } }
    }

    private func finishPresentation(_ token: Int) {
        guard presentation.complete(token) else { return }
        if presentation.acceptsInput, store.canAskFaceID, !store.locked { store.refreshUsageIfStale() }
    }
}

private struct ConversationScreen: View {
    @Environment(AppStore.self) private var store
    @Binding var showSettings: Bool
    @State private var showFind = false

    var body: some View {
        VStack(spacing: 0) {
            header
            OfflineBanner()
            if let id = store.selected {
                ConversationView(model: store.conv(id), showFind: $showFind).id(id)
                ComposerView(conversationId: id, draft: store.composerDraft(id)).id("composer-" + id)
            } else {
                NewConversationView()
                ComposerView(conversationId: nil, draft: store.composerDraft(nil)).id("composer-new")
            }
        }
        .background(Theme.bg.ignoresSafeArea())
        .onChange(of: store.selected) { _, _ in showFind = false }
    }

    private var header: some View {
        let attentionBadge = (store.agentChat?.attentionCount ?? 0) > 0
        return HStack(spacing: 8) {
            Button { store.drawerOpen = true } label: {
                Image(systemName: "line.3.horizontal").font(.title3).frame(width: 44, height: 44)
                    .overlay(alignment: .topTrailing) {
                        if attentionBadge { Circle().fill(Theme.danger).frame(width: 8, height: 8).offset(x: 3, y: -2) }
                        else if store.hasUnread { Circle().fill(Theme.accent).frame(width: 7, height: 7).offset(x: 3, y: -2) }
                    }
            }
            .accessibilityLabel(L("Conversations", "Conversations"))
            .accessibilityIdentifier("drawer.open")
            VStack(spacing: 1) {
                Text(store.summary(store.selected)?.title ?? "Apex")
                    .font(.subheadline.weight(.semibold)).lineLimit(1).foregroundStyle(Theme.text)
                    .accessibilityIdentifier("conversation.title")
                if let s = store.summary(store.selected) {
                    Text(s.folder).font(.caption2).foregroundStyle(Theme.faint).lineLimit(1).truncationMode(.head)
                }
            }
            .frame(maxWidth: .infinity)
            if store.selected != nil {
                Button { Haptics.selection(); withAnimation(.snappy(duration: 0.2)) { showFind.toggle() } } label: {
                    Image(systemName: "magnifyingglass").font(.body.weight(.medium))
                        .foregroundStyle(showFind ? Theme.accent : Theme.text).frame(width: 40, height: 44)
                }
                .accessibilityLabel(L("Rechercher dans la conversation", "Find in conversation"))
                .accessibilityIdentifier("conversation.find")
            }
            Button { store.newConversation(in: nil) } label: { Image(systemName: "square.and.pencil").font(.title3).frame(width: 40, height: 44) }
                .accessibilityLabel(L("Nouvelle conversation", "New conversation"))
                .accessibilityIdentifier("conversation.new")
        }
        .foregroundStyle(Theme.text).padding(.horizontal, 12).padding(.vertical, 10).background(Theme.bg)
    }
}

private struct OfflineBanner: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        if !store.online && !store.quietReconnecting {
            HStack(spacing: 8) {
                if store.connecting { ProgressView().controlSize(.mini) } else { Image(systemName: "wifi.slash") }
                Text(text).lineLimit(2)
                Spacer()
                Button(L("Réessayer", "Retry")) { store.reconnectNow() }.font(.caption.weight(.semibold))
            }
            .font(.caption).foregroundStyle(Theme.muted)
            .padding(.horizontal, 16).padding(.vertical, 8).background(Theme.sidebar)
            .transition(.move(edge: .top).combined(with: .opacity))
        }
    }

    private var text: String {
        let time = store.lastOnline.map { $0.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(Language.locale)) }
        if store.connecting && store.lastOnline == nil { return L("Connexion au Mac…", "Connecting to the Mac…") }
        return L("Mac hors ligne\(time.map { " depuis " + $0 } ?? ""). Vérifie Tailscale sur l’iPhone (un autre VPN le coupe) et qu’Apex est ouvert sur le Mac.",
                 "Mac offline\(time.map { " since " + $0 } ?? ""). Check Tailscale on the iPhone (another VPN turns it off) and that Apex is open on the Mac.")
    }
}

@MainActor func hideKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

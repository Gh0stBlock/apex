// A conversation, as on the Mac: per turn, the user's message, one closed "Processus" row (tool
// calls, commentary, reasoning), then the final answer in serif Markdown; live draft, pending
// approvals, limit banner, messages being sent.

import SwiftUI

private struct ReadingGeometry: Equatable { var y: CGFloat = 0; var height: CGFloat = 0; var viewport: CGFloat = 0; var overshoot: CGFloat = 0 }
private struct ReadingAnchor: Equatable { var geometry: ReadingGeometry; var revision: Int }
/// Holds high-frequency scroll metrics outside SwiftUI state so 120 Hz scrolling never invalidates the view tree.
private final class ScrollTracker {
    var geometry = ReadingGeometry(); var historyRevision: Int?; var phase: ScrollPhase = .idle
    private var lastAutoScroll: TimeInterval = 0, lastNote: TimeInterval = 0
    /// Programmatic scrolls from geometry callbacks are spaced out so a settling layout cannot loop.
    func mayAutoScroll() -> Bool { spaced(&lastAutoScroll, 0.1) }
    func mayNote() -> Bool { spaced(&lastNote, 5) }
    /// The finger or its fling moves the page; the app's own animated scrolls do not count.
    var userScrolling: Bool { phase == .tracking || phase == .interacting || phase == .decelerating }
    /// A correction asked too soon after the last one runs a moment later instead of being dropped.
    private var later: Task<Void, Never>?
    func soon(_ work: @escaping @MainActor () -> Void) {
        later?.cancel()
        later = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(120))
            if !Task.isCancelled { work() }
        }
    }
    private func spaced(_ last: inout TimeInterval, _ gap: TimeInterval) -> Bool {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - last >= gap else { return false }
        last = now; return true
    }
}

/// "Updating…" over the bottom of the conversation while its fresh page is on the way (e.g. just
/// opened from a notification), so a missing latest reply reads as coming. Appears only when the wait
/// is noticeable and lingers briefly so the gap between reconnecting and loading does not blink it.
private struct RefreshingHint: View {
    let active: Bool
    @State private var shown = false

    var body: some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(L("Mise à jour…", "Updating…")).font(.footnote).foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 12).padding(.vertical, 7)
        .background(.regularMaterial, in: Capsule())
        .overlay(Capsule().stroke(Theme.borderStrong, lineWidth: 0.8))
        .opacity(shown ? 1 : 0)
        .allowsHitTesting(false)
        .accessibilityHidden(!shown)
        .task(id: active) {
            try? await Task.sleep(for: .milliseconds(active ? 350 : 400))
            guard !Task.isCancelled, shown != active else { return }
            withAnimation(.easeOut(duration: 0.2)) { shown = active }
        }
    }
}

private struct HoldReadingPosition: EnvironmentKey { static let defaultValue: () -> Void = {} }
private extension EnvironmentValues {
    var holdReadingPosition: () -> Void {
        get { self[HoldReadingPosition.self] }
        set { self[HoldReadingPosition.self] = newValue }
    }
}

struct ConversationView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let model: ConversationModel
    @Binding var showFind: Bool
    /// Follow new content only while the reader is at the bottom.
    @State private var atBottom = true
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var tracker = ScrollTracker()
    @State private var olderAnchor: ReadingAnchor?
    /// First drawn turn (see TurnWindow).
    @State private var windowAnchor: String?
    @State private var funding: [FundingApproval] = []
    @State private var decidingFunding: Set<String> = []
    @State private var fundingMessage: String?
    @State private var findQuery = ""
    @State private var findIndex = 0
    @State private var openedTraffic: Set<String> = []
    @FocusState private var findFocused: Bool

    private var summary: Summary? { store.summary(model.id) }
    private var provider: String { summary?.provider ?? "claude" }
    private var summaryStatus: String { summary?.status ?? model.status }

    private var modelLabelsByEngine: [String: String] {
        var map: [String: String] = [:]
        for account in store.accounts {
            for m in account.models where map[m.value] == nil { map[m.value] = ModelNames.label(m.value, account: account) }
        }
        return map
    }

    private func label(for engineModel: String?, in map: [String: String]) -> String? {
        engineModel.map { map[$0] ?? ModelNames.label($0, account: nil) }
    }

    private var findMatches: [String] {
        let q = ConversationGroups.SearchQuery(findQuery)
        guard !q.isEmpty else { return [] }
        return model.turns.compactMap { turn in
            let hit = (turn.user?.text).map(q.matches) == true
                || turn.messages.contains { q.matches($0.text ?? "") }
                || turn.process.contains { q.matches($0.text ?? "") || q.matches($0.name ?? "") }
            return hit ? turn.id : nil
        }
    }

    var body: some View {
        let labels = modelLabelsByEngine
        let matches = showFind ? findMatches : []
        let turns = model.turns, first = TurnWindow.start(turns.map(\.id), anchor: windowAnchor)
        let visibleTurns = Array(turns[first...])
        let trafficRuns = Traffic.runs(visibleTurns)
        let activeMatchId = (!matches.isEmpty && findIndex < matches.count) ? matches[findIndex] : matches.first
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if showFind { findBar(matches: matches, proxy: proxy) }
                ZStack(alignment: .bottomTrailing) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 10) {
                            if first > 0 || model.cursor != nil {
                                Button {
                                    if revealLoaded() { return }
                                    guard !model.loadingOlder else { return }
                                    let rev = model.historyRevision + 1
                                    olderAnchor = ReadingAnchor(geometry: tracker.geometry, revision: rev)
                                    Task {
                                        await store.loadOlder(model.id)
                                        if model.historyRevision < rev { olderAnchor = nil }
                                        else { _ = revealLoaded(keeping: false) }
                                    }
                                } label: {
                                    Label(model.loadingOlder ? L("Chargement…", "Loading…") : L("Messages précédents", "Earlier messages"), systemImage: "arrow.up")
                                        .font(.footnote).foregroundStyle(Theme.muted)
                                }
                                .frame(maxWidth: .infinity).disabled(first == 0 && model.loadingOlder)
                            } else if model.hiddenBefore > 0 {
                                Text(L("\(model.hiddenBefore) éléments plus anciens sont sur le Mac", "\(model.hiddenBefore) older items are on the Mac"))
                                    .font(.footnote).foregroundStyle(Theme.faint).frame(maxWidth: .infinity)
                            }
                            if model.items.isEmpty && model.outgoing.isEmpty {
                                if model.loadFailed {
                                    VStack(spacing: 10) {
                                        Text(L("Historique indisponible pour le moment.", "History unavailable right now.")).font(.footnote).foregroundStyle(Theme.muted)
                                        Button(L("Réessayer", "Retry")) { Task { await store.loadFirstPage(model.id, force: true) } }.font(.footnote.weight(.semibold))
                                    }
                                    .frame(maxWidth: .infinity).padding(.top, 60)
                                } else if !model.loaded {
                                    ProgressView().frame(maxWidth: .infinity).padding(.top, 60)
                                }
                            }
                            ForEach(visibleTurns) { turn in
                                let tState = trafficState(for: turn, runs: trafficRuns, activeMatchId: activeMatchId)
                                if !tState.isEmpty {
                                    TurnRow(turn: turn, model: model, provider: provider, summaryStatus: summaryStatus,
                                            modelLabel: label(for: turn.engineModel, in: labels), conversationId: model.id,
                                            highlighted: activeMatchId == turn.id, traffic: tState,
                                            onToggleRun: { toggleTrafficRun($0) },
                                            onToggleLine: { id, msg, open in setTrafficLine(id, message: msg, open: open) },
                                            onToggleProcess: { open in setTrafficKey("process:\(turn.id)", open: open) })
                                        .padding(.top, tState.quiet ? 0 : 4)
                                        .id(turn.id)
                                }
                            }
                            ForEach(model.outgoing) { OutgoingBubble(out: $0, conversationId: model.id) }
                            ActiveDraftFooter(model: model)
                            ForEach(model.approvals) { ApprovalCard(conversationId: model.id, approval: $0) }
                            ForEach(funding) { fundingCard($0) }
                            if let fundingMessage { Text(fundingMessage).font(.footnote).foregroundStyle(Theme.muted) }
                            if let limit = model.limit { LimitBanner(conversationId: model.id, limit: limit) }
                            Color.clear.frame(height: 1).id("bottom")
                        }
                        .padding(.horizontal, 18).padding(.top, 12).padding(.bottom, 8)
                    }
                    .scrollDismissesKeyboard(.interactively)
                    .scrollPosition($position)
                    // Opens on the latest messages. Keeps place when reading higher up or prepending older pages.
                    .defaultScrollAnchor(.bottom, for: .initialOffset)
                    .defaultScrollAnchor(atBottom && olderAnchor == nil ? .bottom : .top, for: .sizeChanges)
                    .onScrollGeometryChange(for: ReadingGeometry.self) { geo in
                        ReadingGeometry(y: geo.contentOffset.y + geo.contentInsets.top, height: geo.contentSize.height, viewport: geo.containerSize.height,
                                        overshoot: ReadingScroll.overshoot(offsetY: geo.contentOffset.y, contentHeight: geo.contentSize.height,
                                                                           containerHeight: geo.containerSize.height,
                                                                           insetTop: geo.contentInsets.top, insetBottom: geo.contentInsets.bottom))
                    } action: { _, next in
                        let previous = tracker.geometry
                        tracker.geometry = next
                        let prepended = tracker.historyRevision.map { $0 != model.historyRevision } ?? false
                        tracker.historyRevision = model.historyRevision
                        if let anchor = olderAnchor, model.historyRevision >= anchor.revision, next.height > anchor.geometry.height {
                            olderAnchor = nil
                            position.scrollTo(y: max(0, anchor.geometry.y + next.height - anchor.geometry.height))
                            return
                        }
                        // Older items that arrive on their own (the start of a long turn, fetched after
                        // the newest page is shown) keep the reader's place when they left the bottom.
                        if prepended, !atBottom, previous.height > 0, next.height > previous.height {
                            position.scrollTo(y: max(0, previous.y + next.height - previous.height))
                            return
                        }
                        if ReadingScroll.shouldRecover(overshoot: next.overshoot, idle: tracker.phase == .idle) {
                            showLatest(afterOvershoot: next.overshoot)
                            return
                        }
                        let nextAtBottom = next.y + next.viewport >= next.height - 80
                        if olderAnchor == nil, ReadingScroll.shouldStayPinned(wasAtBottom: atBottom, isAtBottom: nextAtBottom, userScrolling: tracker.userScrolling) {
                            follow()
                            return
                        }
                        if nextAtBottom != atBottom { atBottom = nextAtBottom }
                        model.scrollY = next.y; model.followsLatest = nextAtBottom
                    }
                    .onScrollPhaseChange { _, phase in
                        tracker.phase = phase
                        guard phase == .idle else { return }
                        if ReadingScroll.shouldRecover(overshoot: tracker.geometry.overshoot, idle: true) {
                            showLatest(afterOvershoot: tracker.geometry.overshoot)
                        } else if !atBottom, tracker.geometry.y < tracker.geometry.viewport * 0.8 {
                            _ = revealLoaded()
                        }
                    }
                    // Opening a conversation always shows its latest messages (a new view per conversation
                    // starts pinned), and so does any change under a reader who follows them: repeated while
                    // images, rich views and the keyboard settle.
                    .task(id: "\(model.id)|\(model.revision)|\(model.isWorking)|\(model.outgoing.count)") {
                        let anchor = TurnWindow.settled(model.turns.map(\.id), anchor: windowAnchor, following: atBottom)
                        if anchor != windowAnchor { windowAnchor = anchor }
                        for delay in [0, 120, 350, 800] {
                            try? await Task.sleep(for: .milliseconds(delay))
                            guard !Task.isCancelled else { return }
                            if atBottom, olderAnchor == nil, tracker.phase == .idle { position.scrollTo(edge: .bottom) }
                        }
                    }
                    .environment(\.holdReadingPosition, { atBottom = false; model.followsLatest = false })
                    .onChange(of: model.approvals.count) { old, new in
                        guard new > old, atBottom else { return }
                        withAnimation(.easeOut(duration: 0.2)) { position.scrollTo(edge: .bottom) }
                    }
                    .onChange(of: model.outgoing.count) { old, new in
                        // Sending always goes back to the latest messages and follows the answer.
                        guard new > old else { return }
                        olderAnchor = nil; atBottom = true; model.followsLatest = true
                        withAnimation(.easeOut(duration: 0.2)) { position.scrollTo(edge: .bottom) }
                    }
                    // Diagnostics: where the reader stands once a finished turn has folded its process
                    // into the final answer, the moment the screen used to go blank.
                    .onChange(of: model.isWorking) { was, now in
                        guard was, !now else { return }
                        Task { @MainActor in
                            try? await Task.sleep(for: .milliseconds(700))
                            let g = tracker.geometry
                            store.note("scroll after turn: height \(Int(g.height)), offset \(Int(g.y)), view \(Int(g.viewport)), past end \(Int(g.overshoot)), following \(atBottom)")
                        }
                    }
                    .refreshable { await store.loadFirstPage(model.id, force: true) }

                    RefreshingHint(active: model.loadingPage || (!store.online && store.quietReconnecting))
                        .frame(maxWidth: .infinity).padding(.bottom, 10)

                    if !atBottom && !model.turns.isEmpty {
                        Button {
                            Haptics.selection(); atBottom = true; model.followsLatest = true
                            withAnimation(.snappy(duration: 0.24)) { position.scrollTo(edge: .bottom) }
                        } label: {
                            HStack(spacing: 5) {
                                if model.isWorking { Circle().fill(Theme.accent).frame(width: 7, height: 7) }
                                Image(systemName: "arrow.down").font(.footnote.weight(.semibold))
                            }
                            .foregroundStyle(Theme.text).padding(.horizontal, 12).frame(minWidth: 40, minHeight: 40)
                            .background(.regularMaterial, in: Capsule())
                            .overlay(Capsule().stroke(Theme.borderStrong, lineWidth: 0.8))
                            .shadow(color: .black.opacity(0.1), radius: 6, y: 2)
                        }
                        .buttonStyle(.plain)
                        .padding(.trailing, 16).padding(.bottom, 10)
                        .accessibilityLabel(L("Aller en bas", "Scroll to bottom"))
                        .transition(.scale(scale: 0.85).combined(with: .opacity))
                    }
                }
            }
            .onChange(of: showFind) { _, open in
                findFocused = open
                if !open { findQuery = ""; findIndex = 0 }
            }
            .onChange(of: findQuery) { _, _ in
                let next = findMatches
                findIndex = max(0, next.count - 1)
                if let target = next.last { reveal(match: target, proxy: proxy) }
            }
        }
        // Event-driven funding refresh (v3.13): wakes immediately on `funding` SSE events. Never clears pending cards on transient errors.
        .task(id: "\(model.id)-\(scenePhase)-\(store.online)-\(store.supportsFundingApprovals)-\(store.fundingTick[model.id] ?? 0)") {
            guard scenePhase == .active, store.supportsFundingApprovals, store.online else {
                if !store.supportsFundingApprovals { funding = [] }; return
            }
            if let fresh = try? await store.fundingApprovals(model.id) { funding = fresh }
            while !Task.isCancelled {
                guard let ns = FundingPolling.nextIntervalNanoseconds(supportsEvents: store.supportsFundingEvents, hasPending: !funding.isEmpty, isWorking: model.isWorking) else { return }
                do { try await Task.sleep(nanoseconds: ns) } catch { return }
                guard scenePhase == .active, store.supportsFundingApprovals, store.online else { continue }
                if let fresh = try? await store.fundingApprovals(model.id) { funding = fresh }
            }
        }
    }

    /// Back to the end for a reader who follows the latest messages; never dropped, at most ten times a second.
    private func follow() {
        guard tracker.mayAutoScroll() else {
            tracker.soon { if atBottom, olderAnchor == nil, !tracker.userScrolling { position.scrollTo(edge: .bottom) } }
            return
        }
        position.scrollTo(edge: .bottom)
    }

    /// The screen sat past the conversation's end (blank until scrolled back up): show the latest again.
    private func showLatest(afterOvershoot overshoot: CGFloat) {
        olderAnchor = nil; atBottom = true; model.followsLatest = true
        follow()
        if tracker.mayNote() { store.note("scroll: \(Int(overshoot)) pt past the end, back to latest") }
    }

    private func findBar(matches: [String], proxy: ScrollViewProxy) -> some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").font(.footnote).foregroundStyle(Theme.muted)
                TextField(L("Dans cette conversation", "Find in conversation"), text: $findQuery)
                    .font(.subheadline).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .focused($findFocused).submitLabel(.search)
                    .onSubmit { if !matches.isEmpty { stepFind(-1, matches: matches, proxy: proxy) } }
                if !findQuery.isEmpty {
                    Text(matches.isEmpty ? "0" : "\(min(findIndex + 1, matches.count))/\(matches.count)")
                        .font(.caption.monospacedDigit()).foregroundStyle(Theme.muted)
                }
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .cardSurface(stroke: Theme.borderStrong, radius: 10)
            ForEach([(-1, "chevron.up", L("Occurrence précédente", "Previous match")), (1, "chevron.down", L("Occurrence suivante", "Next match"))], id: \.0) { delta, sym, label in
                Button { stepFind(delta, matches: matches, proxy: proxy) } label: {
                    Image(systemName: sym).font(.footnote.weight(.semibold)).frame(width: 34, height: 34)
                }
                .disabled(matches.isEmpty).accessibilityLabel(label)
            }
            Button { showFind = false } label: { Image(systemName: "xmark").font(.footnote.weight(.semibold)).frame(width: 34, height: 34) }
                .accessibilityLabel(L("Fermer la recherche", "Close find"))
        }
        .foregroundStyle(Theme.text).padding(.horizontal, 14).padding(.vertical, 6)
        .background(Theme.sidebar).overlay(alignment: .bottom) { Divider() }
    }

    private func stepFind(_ delta: Int, matches: [String], proxy: ScrollViewProxy) {
        guard !matches.isEmpty else { return }
        findIndex = (findIndex + delta + matches.count) % matches.count
        Haptics.selection()
        reveal(match: matches[findIndex], proxy: proxy)
    }

    /// Draws the turn first when it is higher than the drawn ones, then scrolls to it.
    private func reveal(match id: String, proxy: ScrollViewProxy) {
        atBottom = false; model.followsLatest = false
        let anchor = TurnWindow.including(id, model.turns.map(\.id), anchor: windowAnchor)
        if let anchor { windowAnchor = anchor }
        Task { @MainActor in
            if anchor != nil { try? await Task.sleep(for: .milliseconds(60)) }
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(id, anchor: .center) }
        }
    }

    /// Draws one more page of turns already on the iPhone, keeping the reader's place. False when all are drawn.
    private func revealLoaded(keeping: Bool = true) -> Bool {
        guard let anchor = TurnWindow.revealing(model.turns.map(\.id), anchor: windowAnchor) else { return false }
        if keeping { olderAnchor = ReadingAnchor(geometry: tracker.geometry, revision: model.historyRevision) }
        windowAnchor = anchor
        return true
    }

    private func isRunOpen(_ run: TrafficRun) -> Bool {
        run.ids.contains { openedTraffic.contains("run:\($0)") }
    }

    private func toggleTrafficRun(_ run: TrafficRun) {
        atBottom = false; model.followsLatest = false
        let open = !isRunOpen(run)
        withAnimation(.snappy(duration: 0.2)) {
            if open { openedTraffic.insert("run:\(run.ids[0])") }
            else { for id in run.ids { openedTraffic.remove("run:\(id)") } }
        }
    }

    private func setTrafficKey(_ key: String, open: Bool) {
        if open { atBottom = false; model.followsLatest = false; openedTraffic.insert(key) }
        else { openedTraffic.remove(key) }
    }

    private func isTrafficLineOpen(_ id: String, message: TrafficMessage) -> Bool {
        if openedTraffic.contains("closed:\(id)") { return false }
        if openedTraffic.contains(id) { return true }
        return message.attention
    }

    private func setTrafficLine(_ id: String, message: TrafficMessage, open: Bool) {
        if open { atBottom = false; model.followsLatest = false }
        withAnimation(.snappy(duration: 0.2)) {
            if open {
                openedTraffic.insert(id)
                openedTraffic.remove("closed:\(id)")
            } else {
                openedTraffic.remove(id)
                if message.attention { openedTraffic.insert("closed:\(id)") }
            }
        }
    }

    private func trafficState(for turn: Turn, runs: [String: TrafficRun], activeMatchId: String?) -> TurnTrafficState {
        let userTraffic = UserMessage.traffic(turn.user)
        let quiet = userTraffic != nil
        let highlight = activeMatchId == turn.id
        let processKey = "process:\(turn.id)"
        let turnLineOpen = userTraffic.map { isTrafficLineOpen(turn.id, message: $0) } ?? false
        let showProcess = !quiet || turn.active || turnLineOpen || openedTraffic.contains(processKey) || highlight
        let turnRun = runs[turn.id]
        let turnInRun = turnRun != nil
        let turnRunOpen = turnRun.map(isRunOpen) ?? false
        let startsTurnRun = turnRun?.ids.first == turn.id
        let turnFolded = quiet && !showProcess && turnInRun && !turnRunOpen && !openedTraffic.contains(turn.id) && !highlight

        var messageRuns: [String: TrafficRun] = [:]
        var messageRunOpen: Set<String> = []
        var messageInRun: Set<String> = []
        var messageFolded: Set<String> = []
        var messageLineOpen: Set<String> = []
        var hasVisibleMessage = false

        for item in turn.messages {
            if let run = runs[item.id] {
                messageInRun.insert(item.id)
                let open = isRunOpen(run)
                if run.ids.first == item.id {
                    messageRuns[item.id] = run
                    if open { messageRunOpen.insert(item.id) }
                    hasVisibleMessage = true
                }
                if !open && !openedTraffic.contains(item.id) && !highlight {
                    messageFolded.insert(item.id)
                } else {
                    hasVisibleMessage = true
                }
            } else {
                hasVisibleMessage = true
            }
            if let noteTraffic = UserMessage.traffic(item), isTrafficLineOpen(item.id, message: noteTraffic) {
                messageLineOpen.insert(item.id)
            }
        }

        let isEmpty = turnFolded && !startsTurnRun && !hasVisibleMessage
        return TurnTrafficState(
            quiet: quiet,
            startsTurnRun: startsTurnRun ? turnRun : nil,
            turnRunOpen: turnRunOpen,
            turnInRun: turnInRun,
            turnFolded: turnFolded,
            turnLineOpen: turnLineOpen,
            showProcess: showProcess,
            messageRuns: messageRuns,
            messageRunOpen: messageRunOpen,
            messageInRun: messageInRun,
            messageFolded: messageFolded,
            messageLineOpen: messageLineOpen,
            isEmpty: isEmpty
        )
    }

    @ViewBuilder private func monoField(_ label: String, _ value: String) -> some View {
        Text(label).font(.caption).foregroundStyle(Theme.muted)
        Text(value).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
    }

    private func fundingCard(_ request: FundingApproval) -> some View {
        let p = request.display.preview, busy = decidingFunding.contains(request.id)
        return VStack(alignment: .leading, spacing: 10) {
            Text(L("Financement de test", "Test funding")).font(.headline)
            Text("\(p.amount) \(p.asset) · \(p.network)").font(.title3.weight(.semibold))
            Text("Chain ID: \(p.chainId)").font(.caption).foregroundStyle(Theme.muted)
            if let contract = p.tokenContract, !contract.isEmpty { monoField(L("Contrat du token", "Token contract"), contract) }
            Text(L("Objectif : \(p.purpose)", "Purpose: \(p.purpose)"))
            monoField(L("Wallet source", "Funding wallet"), p.from)
            monoField(L("Wallet destinataire", "Recipient wallet"), p.to)
            Text(L("Frais maximum : \(p.maxFee)", "Maximum fee: \(p.maxFee)")).font(.footnote).foregroundStyle(Theme.muted)
            HStack {
                Button(L("Refuser", "Deny")) { decideFunding(request, allow: false) }
                Spacer()
                Button(L("Autoriser avec Face ID", "Authorize with Face ID")) { decideFunding(request, allow: true) }.fontWeight(.semibold)
            }.disabled(busy)
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading).cardSurface(fill: Theme.bubble, stroke: nil)
    }

    private func decideFunding(_ request: FundingApproval, allow: Bool) {
        guard decidingFunding.insert(request.id).inserted else { return }
        Task {
            let accepted = await store.respondToFunding(request, allow: allow)
            decidingFunding.remove(request.id)
            if accepted {
                funding.removeAll { $0.id == request.id }
                fundingMessage = allow
                    ? L("Autorisation transmise. Vérifie le résultat du financement dans la conversation.", "Authorization sent. Check the funding result in the conversation.")
                    : L("Financement refusé.", "Funding denied.")
            }
        }
    }
}

private struct TurnTrafficState: Equatable {
    var quiet = false
    var startsTurnRun: TrafficRun? = nil
    var turnRunOpen = false
    var turnInRun = false
    var turnFolded = false
    var turnLineOpen = false
    var showProcess = true
    var messageRuns: [String: TrafficRun] = [:]
    var messageRunOpen: Set<String> = []
    var messageInRun: Set<String> = []
    var messageFolded: Set<String> = []
    var messageLineOpen: Set<String> = []
    var isEmpty = false
}

/// Observes live draft/thinking exclusively for the currently streaming turn so finished turns skip 4 Hz re-renders.
/// One view type for every turn. A finishing turn used to switch from a live view to a cached one under
/// the same id, and the lazy stack kept drawing the old live row: "Working…" with no final answer and a
/// stale height, until it was scrolled out and back. Only the active turn reads live draft/thinking.
private struct TurnRow: View {
    let turn: Turn; let model: ConversationModel; let provider: String; let summaryStatus: String
    let modelLabel: String?; let conversationId: String; let highlighted: Bool; let traffic: TurnTrafficState
    let onToggleRun: (TrafficRun) -> Void
    let onToggleLine: (String, TrafficMessage, Bool) -> Void
    let onToggleProcess: (Bool) -> Void

    var body: some View {
        TurnView(turn: turn, thinking: turn.active && model.thinking, draft: turn.active ? model.draft : nil, provider: provider,
                 summaryStatus: summaryStatus, modelLabel: modelLabel, conversationId: conversationId, highlighted: highlighted,
                 traffic: traffic, onToggleRun: onToggleRun, onToggleLine: onToggleLine, onToggleProcess: onToggleProcess).equatable()
    }
}

/// Observes live draft/thinking at the bottom of the scroll view when no turn is active yet.
private struct ActiveDraftFooter: View {
    let model: ConversationModel
    var body: some View {
        if !model.isWorking, let draft = model.draft, !draft.isEmpty { MarkdownView(text: draft, cached: false).transition(.opacity) }
        if model.isWorking && model.items.isEmpty { WorkingIndicator(thinking: model.thinking) }
    }
}

private struct TurnView: View, Equatable {
    let turn: Turn; var thinking = false; var draft: String? = nil; let provider: String
    let summaryStatus: String; let modelLabel: String?; let conversationId: String; var highlighted = false
    let traffic: TurnTrafficState
    let onToggleRun: (TrafficRun) -> Void
    let onToggleLine: (String, TrafficMessage, Bool) -> Void
    let onToggleProcess: (Bool) -> Void

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.turn == rhs.turn && lhs.thinking == rhs.thinking && lhs.draft == rhs.draft && lhs.provider == rhs.provider &&
            lhs.summaryStatus == rhs.summaryStatus && lhs.modelLabel == rhs.modelLabel && lhs.conversationId == rhs.conversationId &&
            lhs.highlighted == rhs.highlighted && lhs.traffic == rhs.traffic
    }

    var body: some View {
        VStack(alignment: .leading, spacing: traffic.quiet ? 6 : 12) {
            if let run = traffic.startsTurnRun {
                TrafficRunLineView(run: run, isOpen: traffic.turnRunOpen) { onToggleRun(run) }
            }
            if let u = turn.user, !traffic.turnFolded {
                if let msg = UserMessage.traffic(u) {
                    TrafficLineView(
                        id: u.id,
                        message: msg,
                        work: traffic.showProcess ? nil : Traffic.turnActions(turn),
                        highlighted: highlighted,
                        isOpen: traffic.turnLineOpen,
                        onToggle: { onToggleLine(turn.id, msg, $0) }
                    )
                    .padding(.leading, traffic.turnInRun ? 16 : 0)
                    if let notice = u.deliveryNotice {
                        MessageDeliveryRow(notice: notice, conversationId: conversationId, alignedTrailing: false)
                            .padding(.leading, traffic.turnInRun ? 16 : 0)
                    }
                    if traffic.turnLineOpen, u.hasMedia == true || MediaHints.containsReference(u.text ?? "") {
                        ConversationMediaGallery(conversation: conversationId, item: u.id, handle: u.h, text: u.text ?? "", explicitMedia: u.hasMedia == true)
                            .padding(.leading, traffic.turnInRun ? 16 : 0)
                    }
                } else {
                    UserBubble(text: u.text ?? "", images: u.images ?? 0, attachments: (u.attachments ?? []).filter(\.isValid), conversationId: conversationId, highlighted: highlighted)
                    if let notice = u.deliveryNotice {
                        MessageDeliveryRow(notice: notice, conversationId: conversationId, alignedTrailing: true)
                    }
                    if u.hasMedia == true || MediaHints.containsReference(u.text ?? "") {
                        ConversationMediaGallery(conversation: conversationId, item: u.id, handle: u.h, text: u.text ?? "", explicitMedia: u.hasMedia == true)
                    }
                }
            }
            if traffic.showProcess, !turn.process.isEmpty || turn.active || turn.plan != nil || turn.engineModel != nil || (turn.usage?.total ?? 0) > 0 {
                ProcessRow(items: turn.process, active: turn.active, thinking: thinking, draft: draft, usage: turn.usage,
                           progress: turn.progress, plan: turn.plan, provider: provider, summaryStatus: summaryStatus,
                           modelLabel: modelLabel, conversationId: conversationId, quiet: traffic.quiet, onOpenChange: onToggleProcess)
                    .padding(.leading, traffic.turnInRun ? 16 : 0)
            }
            ForEach(turn.messages) { item in
                if let run = traffic.messageRuns[item.id] {
                    TrafficRunLineView(run: run, isOpen: traffic.messageRunOpen.contains(item.id)) { onToggleRun(run) }
                }
                if !traffic.messageFolded.contains(item.id) {
                    if item.kind == "notice" {
                        if let noteTraffic = UserMessage.traffic(item) {
                            TrafficLineView(
                                id: item.id,
                                message: noteTraffic,
                                work: nil,
                                highlighted: highlighted,
                                isOpen: traffic.messageLineOpen.contains(item.id),
                                onToggle: { onToggleLine(item.id, noteTraffic, $0) }
                            )
                            .padding(.leading, traffic.messageInRun.contains(item.id) ? 16 : 0)
                        } else {
                            NoticeRow(text: item.text ?? "", tone: item.tone ?? "info")
                        }
                    } else if let sent = item.text, !sent.isEmpty {
                        let text = UserMessage.withoutRoutineReceipt(sent)
                        VStack(alignment: .leading, spacing: 10) {
                            if text.isEmpty { NoticeRow(text: L("Routine terminée", "Routine done"), tone: "info") } else { AnswerText(text: text) }
                            if MediaHints.containsReference(text) {
                                ConversationMediaGallery(conversation: conversationId, item: item.id, handle: item.h, text: text, explicitMedia: false)
                            }
                        }
                        .padding(.top, traffic.quiet ? 4 : 0)
                    }
                }
            }
        }
        .padding(highlighted ? 8 : 0)
        .cardSurface(fill: highlighted ? Theme.accent.opacity(0.08) : .clear, stroke: highlighted ? Theme.accent.opacity(0.55) : nil, radius: 12, lineWidth: 1.5)
    }
}

private struct MessageDeliveryRow: View {
    @Environment(AppStore.self) private var store
    let notice: ChatItem.DeliveryNotice
    let conversationId: String
    let alignedTrailing: Bool
    @State private var checking = false

    var body: some View {
        HStack {
            if alignedTrailing { Spacer(minLength: 48) }
            VStack(alignment: alignedTrailing ? .trailing : .leading, spacing: 4) {
                Text(notice.text)
                    .font(.caption)
                    .foregroundStyle(notice == .unconfirmed ? Theme.warn : Theme.muted)
                    .multilineTextAlignment(alignedTrailing ? .trailing : .leading)
                if notice.allowsCheck {
                    Button {
                        guard !checking else { return }
                        checking = true
                        Haptics.selection()
                        Task {
                            _ = await store.loadFirstPage(conversationId, force: true)
                            checking = false
                        }
                    } label: {
                        Text(checking ? L("Vérification…", "Checking…") : L("Vérifier la réception", "Check receipt"))
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Theme.accentText)
                    }
                    .buttonStyle(.plain)
                    .disabled(checking || !store.online)
                    .accessibilityIdentifier("message.check-delivery")
                }
            }
            if !alignedTrailing { Spacer(minLength: 0) }
        }
    }
}

struct UserBubble: View {
    @Environment(AppStore.self) private var store
    @Environment(\.holdReadingPosition) private var holdPosition
    let text: String; var images: Int = 0; var faded = false
    var attachments: [ImageRef] = []; var conversationId: String? = nil; var highlighted = false
    @State private var showImages = true
    @State private var expandedLong = false

    var body: some View {
        let parsed = UserMessage.parse(text)
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 6) {
                if images > 0 || !attachments.isEmpty {
                    let n = max(images, attachments.count)
                    if let conversationId, !attachments.isEmpty {
                        Button {
                            holdPosition(); withAnimation(.snappy(duration: 0.22)) { showImages.toggle() }; Haptics.selection()
                        } label: {
                            HStack(spacing: 4) {
                                Label(n > 1 ? "\(n) images" : "1 image", systemImage: "photo")
                                Image(systemName: "chevron.down").font(.caption2.weight(.semibold)).rotationEffect(.degrees(showImages ? 180 : 0))
                            }
                            .font(.caption).foregroundStyle(Theme.accent).frame(minHeight: 44).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(showImages ? L("Masquer les images", "Hide the images") : L("Afficher les images", "Show the images"))
                        if showImages {
                            VStack(alignment: .trailing, spacing: 6) {
                                ForEach(Array(attachments.enumerated()), id: \.offset) { i, ref in
                                    MessageImage(ref: ref, conversationId: conversationId).id("\(i):\(ref.id)")
                                }
                            }
                            .transition(.opacity)
                        }
                    } else {
                        Label(n > 1 ? "\(n) images" : "1 image", systemImage: "photo").font(.caption).foregroundStyle(Theme.muted)
                    }
                }
                if !text.isEmpty {
                    if case .long(let body, _, let lineCount) = parsed {
                        let sizeLabel = lineCount > 1
                            ? "\(lineCount) \(L("lignes", "lines"))"
                            : "\(body.count) \(L("car.", "chars"))"
                        VStack(alignment: .leading, spacing: 6) {
                            Text(ConversationLinks.attributed(body))
                                .font(.body).foregroundStyle(Theme.text)
                                .lineLimit(expandedLong ? nil : 7)
                                .fixedSize(horizontal: false, vertical: true)
                                .textSelection(.enabled)
                                .mask {
                                    if expandedLong {
                                        Rectangle()
                                    } else {
                                        LinearGradient(stops: [
                                            .init(color: .black, location: 0),
                                            .init(color: .black, location: 0.62),
                                            .init(color: .clear, location: 1.0)
                                        ], startPoint: .top, endPoint: .bottom)
                                    }
                                }
                            Button {
                                if !expandedLong { holdPosition() }
                                Haptics.selection()
                                withAnimation(.snappy(duration: 0.2)) { expandedLong.toggle() }
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "chevron.right")
                                        .font(.caption2.weight(.semibold))
                                        .rotationEffect(.degrees(expandedLong ? 90 : 0))
                                    Text(expandedLong ? L("Réduire", "Collapse") : "\(L("Afficher tout", "Show all")) · \(sizeLabel)")
                                        .font(.caption.weight(.medium))
                                }
                                .foregroundStyle(Theme.muted)
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("user.long.toggle")
                        }
                        .onChange(of: highlighted) { _, active in
                            if active { expandedLong = true }
                        }
                    } else {
                        Text(ConversationLinks.attributed(text)).font(.body).foregroundStyle(Theme.text).textSelection(.enabled)
                    }
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
            .background(Theme.bubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .opacity(faded ? 0.6 : 1)
            .contextMenu {
                if !text.isEmpty {
                    Button { UIPasteboard.copyLocal(text); store.show(L("Message copié", "Message copied")) } label: {
                        Label(L("Copier le message", "Copy message"), systemImage: "doc.on.doc")
                    }
                }
            }
        }
    }
}

private struct MessageImage: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let ref: ImageRef; let conversationId: String
    @State private var image: UIImage?; @State private var failed = false; @State private var attempt = 0
    @State private var presentedImage: PresentedImage?; @State private var visible = false

    var body: some View {
        let width: CGFloat = 230, height = min(320, width / max(ref.aspect, 0.2))
        ZStack {
            if let image {
                Image(uiImage: image).resizable().scaledToFill().frame(width: width, height: height).clipped()
                    .onTapGesture { presentedImage = PresentedImage(image: image) }
                    .accessibilityLabel(L("Image jointe, ouvrir en plein écran", "Attached image, open full screen"))
            } else if failed {
                Button { failed = false; attempt += 1 } label: {
                    VStack(spacing: 4) {
                        Image(systemName: "arrow.clockwise")
                        Text(L("Image indisponible, réessayer", "Image unavailable, retry")).font(.caption2)
                    }
                    .foregroundStyle(Theme.muted).frame(width: width, height: min(height, 120))
                }
                .buttonStyle(.plain)
            } else {
                Theme.code.frame(width: width, height: height).overlay(ProgressView())
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .onScrollVisibilityChange(threshold: 0.01) {
            visible = $0
            if !$0 && presentedImage == nil { image = nil }
        }
        .onChange(of: presentedImage?.id) { _, current in
            if current == nil && !visible { image = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            if presentedImage == nil { image = nil }
        }
        .task(id: "\(attempt)-\(visible)-\(scenePhase)") {
            guard image == nil, visible, scenePhase == .active else { return }
            if let img = await store.image(conversationId, ref) { image = img } else if !Task.isCancelled { failed = true }
        }
        .fullScreenCover(item: $presentedImage) { ImageViewer(image: $0.image) }
        .allowsMediaRotation(while: presentedImage != nil)
    }
}

/// Full screen: pinch or double tap to zoom, drag to look around, tap the cross (or swipe down) to close.
struct ImageViewer: View {
    let image: UIImage
    var loadOriginal: (@MainActor () async throws -> URL)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1; @State private var lastScale: CGFloat = 1
    @State private var offset: CGSize = .zero; @State private var lastOffset: CGSize = .zero
    @State private var sharing: ImageShareItem?; @State private var preparingShare: Task<Void, Never>?
    @State private var shareError: String?

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            Image(uiImage: image).resizable().scaledToFit()
                .scaleEffect(scale).offset(offset)
                .gesture(MagnifyGesture()
                    .onChanged { scale = min(6, max(1, lastScale * $0.magnification)) }
                    .onEnded { _ in lastScale = scale; if scale == 1 { withAnimation(.snappy) { offset = .zero; lastOffset = .zero } } })
                .simultaneousGesture(DragGesture()
                    .onChanged { v in
                        offset = scale > 1 ? CGSize(width: lastOffset.width + v.translation.width, height: lastOffset.height + v.translation.height)
                                           : CGSize(width: 0, height: max(0, v.translation.height))
                    }
                    .onEnded { v in
                        if scale > 1 { lastOffset = offset }
                        else if v.translation.height > 120 { dismiss() }
                        else { withAnimation(.snappy) { offset = .zero } }
                    })
                .onTapGesture(count: 2) {
                    withAnimation(.snappy(duration: 0.25)) {
                        if scale > 1 { scale = 1; lastScale = 1; offset = .zero; lastOffset = .zero } else { scale = 2.5; lastScale = 2.5 }
                    }
                }
                .accessibilityLabel(L("Image jointe", "Attached image"))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            HStack(spacing: 12) {
                Button { share() } label: {
                    Group {
                        if preparingShare != nil { ProgressView().tint(.white) }
                        else { Image(systemName: "square.and.arrow.up").font(.body.weight(.semibold)) }
                    }
                    .foregroundStyle(.white).frame(width: 44, height: 44).background(.white.opacity(0.18), in: Circle())
                }
                .disabled(preparingShare != nil)
                .accessibilityLabel(L("Partager l’image", "Share image"))
                .accessibilityIdentifier("image.share")
                Button { dismiss() } label: {
                    Image(systemName: "xmark").font(.body.weight(.semibold)).foregroundStyle(.white)
                        .frame(width: 44, height: 44).background(.white.opacity(0.18), in: Circle())
                }
                .accessibilityLabel(L("Fermer", "Close"))
            }
            .padding(16)
        }
        .statusBarHidden()
        .sheet(item: $sharing) { ImageShareSheet(item: $0.value) }
        .alert(L("Partage impossible", "Unable to share"), isPresented: .isPresent($shareError)) {
            Button("OK", role: .cancel) { shareError = nil }
        } message: { Text(shareError ?? "") }
        .onDisappear { preparingShare?.cancel(); preparingShare = nil }
    }

    private func share() {
        guard preparingShare == nil else { return }
        guard let loadOriginal else { sharing = ImageShareItem(value: image); return }
        preparingShare = Task { @MainActor in
            defer { preparingShare = nil }
            do {
                let url = try await loadOriginal()
                guard !Task.isCancelled else { return }
                sharing = ImageShareItem(value: url)
            } catch {
                if !Task.isCancelled { shareError = L("Impossible de charger le fichier original. Vérifie la connexion au Mac puis réessaie.", "Could not load the original file. Check the Mac connection and try again.") }
            }
        }
    }
}

private struct ImageShareItem: Identifiable { let id = UUID(); let value: Any }
private struct ImageShareSheet: UIViewControllerRepresentable {
    let item: Any
    func makeUIViewController(context: Context) -> UIActivityViewController { UIActivityViewController(activityItems: [item], applicationActivities: nil) }
    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

private struct AnswerText: View {
    @Environment(AppStore.self) private var store
    let text: String
    var body: some View {
        MarkdownView(text: text).equatable().contextMenu {
            Button { UIPasteboard.copyLocal(text); store.show(L("Réponse copiée", "Answer copied")) } label: {
                Label(L("Copier la réponse", "Copy the answer"), systemImage: "doc.on.doc")
            }
        }
    }
}

private struct NoticeRow: View {
    let text: String; let tone: String
    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: tone == "error" ? "exclamationmark.triangle" : tone == "warn" ? "exclamationmark.circle" : "info.circle")
            Text(text).fixedSize(horizontal: false, vertical: true)
        }
        .font(.footnote).foregroundStyle(tone == "error" ? Theme.danger : tone == "warn" ? Theme.warn : Theme.muted).padding(.vertical, 2)
    }
}

/// The Mac's closed "Processus" row: state, action/error count, progress; opened, every step, commentary and reasoning.
private struct ProcessRow: View {
    @Environment(\.holdReadingPosition) private var holdPosition
    let items: [ChatItem]; let active: Bool; let thinking: Bool; let draft: String?
    let usage: TokenUsage?; let progress: Turn.Progress?; let plan: [PlanStep]?
    let provider: String; let summaryStatus: String; let modelLabel: String?; let conversationId: String
    var quiet = false
    var onOpenChange: ((Bool) -> Void)? = nil
    @State private var open = false; @State private var detail: ChatItem?

    private var google: Bool { provider == "antigravity" }
    private var publicUpdate: String? {
        guard active, google, let draft else { return nil }
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let start = trimmed.range(of: "\n\n", options: .backwards)?.upperBound ?? trimmed.startIndex
        return String(trimmed[start...].prefix(500))
    }

    private func status(_ current: ChatItem?) -> String {
        guard active else { return L("Terminé", "Completed") }
        if summaryStatus == "waiting" { return L("En attente de ta réponse", "Waiting for your response") }
        if let current { return Tools.title(current.name ?? "") }
        if google && summaryStatus == "starting" { return L("Connexion à Antigravity…", "Connecting to Antigravity…") }
        if google && publicUpdate != nil { return L("Gemini rédige sa réponse…", "Gemini is writing…") }
        return thinking ? L("Réflexion…", "Thinking…") : L("En cours…", "Working…")
    }

    var body: some View {
        let tools = items.filter { $0.kind == "tool" }, errors = tools.filter { $0.isError == true }.count
        let current = active ? tools.last { $0.done != true } : nil
        // A finished turn says what it did; its state, tokens and model wait for a tap, as on the Mac.
        let showTokensAndModel = open || (active && !quiet)
        VStack(alignment: .leading, spacing: quiet ? 5 : 8) {
            Button {
                holdPosition()
                withAnimation(.snappy(duration: 0.22)) { open.toggle() }
                onOpenChange?(open)
                Haptics.selection()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).rotationEffect(.degrees(open ? 90 : 0))
                    if active { ProgressView().controlSize(.mini) }
                    Text(L("Processus", "Process")).font(.footnote.weight(.medium)).foregroundStyle(quiet || !active ? Theme.muted : Theme.text)
                    if active || open { Text(status(current)).font(.footnote).lineLimit(1) }
                    if showTokensAndModel, let u = usage, u.output > 0 { Text("· \(u.partial == true ? "≥ " : "")\(TokenUsage.compact(u.output)) tokens").font(.footnote.monospacedDigit()).lineLimit(1) }
                    if !tools.isEmpty { Text("· \(tools.count) action\(tools.count > 1 ? "s" : "")").font(.footnote) }
                    if errors > 0 { Text(L("· \(errors) erreur\(errors > 1 ? "s" : "")", "· \(errors) error\(errors > 1 ? "s" : "")")).font(.footnote).foregroundStyle(Theme.danger) }
                }
                .foregroundStyle(Theme.muted).contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityElement(children: .combine)
            .accessibilityLabel(L("Processus, \(active ? "en cours" : "terminé"), \(tools.count) actions", "Process, \(active ? "running" : "completed"), \(tools.count) actions"))
            if showTokensAndModel, let modelLabel { Text(modelLabel).font(.caption.weight(.medium)).foregroundStyle(Theme.muted).padding(.leading, 18) }
            if google, let current, !Tools.detail(current).isEmpty {
                Text(Tools.detail(current)).font(.caption.monospaced()).foregroundStyle(Theme.muted).lineLimit(2).padding(.leading, 18)
            }
            if !open, let publicUpdate { Text(publicUpdate).font(.footnote).foregroundStyle(Theme.muted).lineLimit(3).padding(.leading, 18) }
            if let p = progress, active || open || p.done < p.total {
                HStack(spacing: 8) {
                    Text("\(p.done)/\(p.total)").font(.caption.monospacedDigit().weight(.medium)).foregroundStyle(Theme.muted)
                    ProgressView(value: Double(p.done), total: Double(max(p.total, 1))).tint(Theme.accent).frame(maxWidth: 90)
                    if let c = p.current { Text(c).font(.caption).foregroundStyle(Theme.faint).lineLimit(1) }
                }
                .padding(.leading, 18).accessibilityElement(children: .combine)
                .accessibilityLabel(L("\(p.done) étapes sur \(p.total)", "\(p.done) of \(p.total) steps"))
            }
            if open {
                VStack(alignment: .leading, spacing: 8) {
                    if let plan, !plan.isEmpty { TodoList(todos: plan.map { .init(text: $0.label, status: $0.status) }) }
                    if let u = usage, u.total > 0 { Text(u.detail).font(.caption.monospacedDigit()).foregroundStyle(Theme.faint) }
                    ForEach(items) { item in
                        switch item.kind {
                        case "text": if let t = item.text, !t.isEmpty { MarkdownView(text: t, serif: false).font(.footnote).foregroundStyle(Theme.muted) }
                        case "notice": NoticeRow(text: item.text ?? "", tone: item.tone ?? "info")
                        default:
                            if item.name == "TodoWrite", let todos = TodoList.parse(item.input) { TodoList(todos: todos) }
                            else { Button { detail = item } label: { StepLine(item: item) }.buttonStyle(.plain) }
                        }
                    }
                    if let draft, !draft.isEmpty { MarkdownView(text: draft, serif: false, cached: false).foregroundStyle(Theme.muted) }
                }
                .padding(.leading, 18)
                .overlay(alignment: .leading) {
                    if quiet { Rectangle().fill(Theme.border).frame(width: 1.5).padding(.leading, 5) }
                }
                .transition(.opacity.combined(with: .move(edge: .top)))
            }
        }
        .sheet(item: $detail) { StepDetail(item: $0, conversationId: conversationId).presentationDetents([.medium, .large]) }
    }
}

private struct TodoList: View {
    struct Todo: Hashable { var text: String; var status: String }
    let todos: [Todo]

    static func parse(_ input: JSONValue?) -> [Todo]? {
        guard case .array(let list)? = input?["todos"] else { return nil }
        let todos = list.compactMap { t -> Todo? in
            let status = t["status"]?.string ?? ""
            return ((status == "in_progress" ? t["activeForm"]?.string : nil) ?? t["content"]?.string).map { Todo(text: $0, status: status) }
        }
        return todos.isEmpty ? nil : todos
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(todos.enumerated()), id: \.offset) { _, t in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: t.status == "completed" ? "checkmark.square" : t.status == "in_progress" ? "circle.lefthalf.filled" : "square")
                        .font(.caption).foregroundStyle(t.status == "in_progress" ? Theme.accent : Theme.faint)
                    Text(t.text).font(.footnote).foregroundStyle(t.status == "completed" ? Theme.faint : Theme.text)
                        .strikethrough(t.status == "completed", color: Theme.faint)
                }
            }
        }
    }
}

private struct StepLine: View {
    let item: ChatItem
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: item.kind == "thinking" ? "brain" : Tools.symbol(item.name ?? ""))
                .font(.caption).frame(width: 16).foregroundStyle(item.isError == true ? Theme.danger : Theme.faint)
            if item.kind == "thinking" {
                Text(L("Réflexion", "Reasoning")).font(.footnote).foregroundStyle(Theme.muted)
            } else {
                Text(Tools.title(item.name ?? "")).font(.footnote.weight(.medium)).foregroundStyle(Theme.text)
                Text(Tools.detail(item)).font(.footnote.monospaced()).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
    }
}

private struct StepDetail: View {
    @Environment(AppStore.self) private var store
    let item: ChatItem; let conversationId: String
    @State private var full: ChatItem?; @State private var unavailable = false

    var body: some View {
        let shown = full ?? item
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if shown.kind == "thinking" {
                        if let t = shown.text { MarkdownView(text: t, serif: false) }
                        else if unavailable { Text(L("Détail indisponible pour le moment.", "Details unavailable right now.")).font(.footnote).foregroundStyle(Theme.muted) }
                        else { ProgressView() }
                    } else {
                        if unavailable { Text(L("Détail indisponible pour le moment.", "Details unavailable right now.")).font(.footnote).foregroundStyle(Theme.muted) }
                        if let input = shown.input {
                            Text(L("Entrée", "Input")).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                            CodeBlock(language: "", text: input["command"]?.string ?? input.display)
                        }
                        if let r = shown.result {
                            Text(shown.isError == true ? L("Erreur", "Error") : L("Résultat", "Result")).font(.caption.weight(.semibold)).foregroundStyle(shown.isError == true ? Theme.danger : Theme.muted)
                            CodeBlock(language: "", text: r)
                        }
                    }
                    let mediaText = shown.result ?? shown.text ?? ""
                    if MediaHints.containsReference(mediaText) {
                        ConversationMediaGallery(conversation: conversationId, item: item.id, handle: item.h, text: mediaText, explicitMedia: false)
                    }
                }
                .padding()
            }
            .navigationTitle(shown.kind == "thinking" ? L("Réflexion", "Reasoning") : Tools.title(shown.name ?? ""))
            .navigationBarTitleDisplayMode(.inline)
        }
        .task {
            let h = item.h != nil ? item.h : await store.handle(of: item.id, in: conversationId)
            if let h { full = await store.fullItem(conversationId, handle: h) }
            if full == nil, await store.loadFirstPage(conversationId),
               let refreshed = await store.handle(of: item.id, in: conversationId), refreshed != h {
                full = await store.fullItem(conversationId, handle: refreshed)
            }
            if full == nil { unavailable = true }
        }
    }
}

private struct OutgoingBubble: View {
    @Environment(AppStore.self) private var store
    let out: Outgoing; let conversationId: String
    @State private var canDismissAccepted = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            UserBubble(text: out.text, images: out.images, faded: out.state == .sending || out.state == .accepted)
            if out.state == .accepted {
                HStack(spacing: 10) {
                    Label(L("Transmis au Mac", "Delivered to the Mac"), systemImage: "checkmark")
                        .font(.caption).foregroundStyle(Theme.muted)
                    if canDismissAccepted {
                        Button(L("Masquer", "Hide")) { store.discard(conversationId, out.id) }
                            .font(.caption).foregroundStyle(Theme.faint)
                            .buttonStyle(.plain)
                    }
                }
                .contextMenu { Button(L("Masquer l’état d’envoi", "Hide delivery status")) { store.discard(conversationId, out.id) } }
                .task(id: out.id) {
                    canDismissAccepted = false
                    try? await Task.sleep(for: .seconds(4))
                    if !Task.isCancelled { canDismissAccepted = true }
                }
            }
            if out.state == .failed || out.state == .unknown {
                HStack(spacing: 14) {
                    Text(out.state == .unknown ? L("Envoi incertain", "Send uncertain") : (out.error ?? L("Échec de l’envoi", "Send failed"))).font(.caption).foregroundStyle(Theme.danger)
                    Button(out.state == .unknown ? L("Vérifier", "Check") : L("Renvoyer", "Resend")) { Task { await store.retry(conversationId, out.id) } }.font(.caption.weight(.semibold))
                    Button(L("Retirer", "Remove")) { store.discard(conversationId, out.id) }.font(.caption).foregroundStyle(Theme.muted)
                }
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
    }
}

private struct WorkingIndicator: View {
    let thinking: Bool
    @State private var on = false
    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "sparkle").foregroundStyle(Theme.accent).scaleEffect(on ? 1.15 : 0.85).opacity(on ? 1 : 0.6)
                .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: on)
            Text(thinking ? L("Réflexion…", "Thinking…") : L("En cours…", "Working…")).font(.footnote).foregroundStyle(Theme.muted)
        }
        .onAppear { on = true }.accessibilityElement(children: .combine)
    }
}

private struct LimitBanner: View {
    @Environment(AppStore.self) private var store
    let conversationId: String; let limit: LimitInfo
    @State private var handover: HandoverPrompt?

    var body: some View {
        let limited = store.account(limit.accountId)
        let candidates = store.accounts.filter { $0.loggedIn && $0.id != limit.accountId && $0.provider == (limited?.provider ?? "claude") && !($0.usage?.isLimited ?? false) }
        VStack(alignment: .leading, spacing: 10) {
            Label(limit.message, systemImage: "hourglass").font(.subheadline).foregroundStyle(Theme.text)
            if let r = limit.resetsAt { Text(L("Reprise ", "Resets ") + Date(timeIntervalSince1970: r).clockTime).font(.caption).foregroundStyle(Theme.muted) }
            if !candidates.isEmpty {
                Text(L("Continuer sur", "Continue on")).font(.caption).foregroundStyle(Theme.muted)
                HStack {
                    ForEach(candidates) { a in
                        Button {
                            if store.isHandover(conversationId, to: a.id) { handover = HandoverPrompt(account: a, auto: false) }
                            else { Task { await store.continueOn(conversationId, accountId: a.id, confirmHandover: false) } }
                        } label: { HStack(spacing: 6) { AccountBadge(account: a); Text(a.label) }.font(.subheadline) }
                        .buttonStyle(.bordered)
                    }
                }
            }
        }
        .padding(14).cardSurface()
        .handoverAlert(target: $handover) { prompt in
            Task { await store.continueOn(conversationId, accountId: prompt.account.id, confirmHandover: true) }
        }
    }
}

struct AccountBadge: View {
    let account: Account?; var size: CGFloat = 18

    private var logo: String? {
        switch account?.provider {
        case "codex": "Provider-openai"
        case "antigravity": "Provider-google"
        case "claude": "Provider-claude"
        case "abliteration": "Provider-abliteration"
        case "experiential": "Provider-experiential"
        default: nil
        }
    }

    var body: some View {
        let logoSize = (size * (size <= 18 ? 0.8 : 0.7)).rounded()
        Group {
            if let logo { Image(logo).resizable().scaledToFit().frame(width: logoSize, height: logoSize) }
            else { Text(account?.letter ?? "?").font(.system(size: size * 0.55, weight: .bold)).foregroundStyle(.white) }
        }
        .frame(width: size, height: size)
        .background(Color(hex: account?.color ?? "#8a877f"), in: RoundedRectangle(cornerRadius: account?.isCodex == true ? size / 2 : min(5, size / 2), style: .continuous))
        .accessibilityHidden(true)
    }
}

// One conversation as the app shows it: items (upsert patches), live draft, status, pending
// approvals, limit, and messages being sent.

import Foundation
import Observation

struct Outgoing: Identifiable, Codable, Equatable {
    enum State: String, Codable { case sending, accepted, failed, unknown }
    var id, text: String
    var images: Int
    var imageIds: [String]?
    var state: State
    var error: String?
    var macError = false
    var precedingUserIds: [String]?
    var echoedItemId: String?
    var prepared: PreparedMutation?
    var composerRevision, previousComposerRevision: UInt64?

    enum CodingKeys: String, CodingKey { case id, text, images, imageIds, state, error, macError, prepared, precedingUserIds, echoedItemId, composerRevision, previousComposerRevision }

    init(id: String, text: String, images: Int, imageIds: [String]? = nil, state: State, error: String? = nil, prepared: PreparedMutation?) {
        self.id = id; self.text = text; self.images = images
        self.imageIds = imageIds ?? Self.extractImages(from: prepared, count: images)?.ids
        self.state = state; self.error = error; self.prepared = prepared
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); text = try c.decode(String.self, forKey: .text)
        images = try c.decode(Int.self, forKey: .images); imageIds = try c.decodeIfPresent([String].self, forKey: .imageIds)
        state = try c.decode(State.self, forKey: .state); error = try c.decodeIfPresent(String.self, forKey: .error)
        macError = try c.decodeIfPresent(Bool.self, forKey: .macError) ?? false
        precedingUserIds = try c.decodeIfPresent([String].self, forKey: .precedingUserIds)
        echoedItemId = try c.decodeIfPresent(String.self, forKey: .echoedItemId)
        composerRevision = try c.decodeIfPresent(UInt64.self, forKey: .composerRevision)
        previousComposerRevision = try c.decodeIfPresent(UInt64.self, forKey: .previousComposerRevision)
        if var p = try c.decodeIfPresent(PreparedMutation.self, forKey: .prepared) {
            p.body = Cache.loadBody(p.operationId) ?? Data()
            prepared = p.body.isEmpty ? nil : p
        }
        if imageIds == nil { imageIds = Self.extractImages(from: prepared, count: images)?.ids }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id); try c.encode(text, forKey: .text); try c.encode(images, forKey: .images)
        try c.encodeIfPresent(imageIds, forKey: .imageIds); try c.encode(state, forKey: .state)
        try c.encodeIfPresent(error, forKey: .error)
        if macError { try c.encode(macError, forKey: .macError) }
        try c.encodeIfPresent(precedingUserIds, forKey: .precedingUserIds)
        try c.encodeIfPresent(echoedItemId, forKey: .echoedItemId)
        try c.encodeIfPresent(composerRevision, forKey: .composerRevision)
        try c.encodeIfPresent(previousComposerRevision, forKey: .previousComposerRevision)
        if var p = prepared { p.body = Data(); try c.encode(p, forKey: .prepared) }
    }

    private static func extractImages(from prepared: PreparedMutation?, count: Int) -> (values: [[String: String]], ids: [String])? {
        guard let data = prepared?.body, let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let values = body["images"] as? [[String: String]], values.count == count else { return nil }
        let ids = values.compactMap { $0["base64"].flatMap { Data(base64Encoded: $0)?.sha256.hex } }
        return ids.count == count ? (values, ids) : nil
    }

    /// A missing/corrupt body must never turn an attachment-bearing retry into a text-only send.
    var imagesForRetry: [[String: String]]? {
        guard let prepared else { return images == 0 ? [] : nil }
        guard let extracted = Self.extractImages(from: prepared, count: images),
              imageIds == nil || imageIds == extracted.ids else { return nil }
        return extracted.values
    }
}

@MainActor @Observable
final class ConversationModel: Identifiable {
    let id: String
    var items: [ChatItem] = []
    private var index: [String: Int] = [:]
    var draft: String?
    var thinking = false
    var status = "idle"
    var approvals: [Approval] = []
    var limit: LimitInfo?
    var cursor: String?
    var hiddenBefore = 0
    var loaded = false
    var loadFailed = false
    var loadingOlder = false
    var outgoing: [Outgoing] = []
    var loadingPage = false
    var pageOverflow = false
    var bufferedEvents: [EventLine] = []
    var revision = 0
    var historyRevision = 0
    @ObservationIgnored var scrollY: CGFloat?
    @ObservationIgnored var followsLatest = true
    @ObservationIgnored var syncedSeq: Int?
    @ObservationIgnored var syncedEpoch: String?
    @ObservationIgnored private var renderedRevision = -1
    @ObservationIgnored private var renderedWorking = false
    @ObservationIgnored private var renderedTurns: [Turn] = []

    var turns: [Turn] {
        if renderedRevision != revision || renderedWorking != isWorking {
            renderedTurns = Turn.build(items, working: isWorking)
            renderedRevision = revision; renderedWorking = isWorking
        }
        return renderedTurns
    }

    var isWorking: Bool { status == "running" || status == "starting" || status == "waiting" }

    init(id: String) { self.id = id }

    func restore(_ cached: CachedConversation) {
        (items, index) = Self.indexed(cached.items)
        status = cached.status
        outgoing = cached.outgoing.map { var o = $0; if o.state == .sending { o.state = .unknown }; return o }
        reconcileAccepted()
        loaded = true; revision &+= 1
    }

    func enqueue(_ value: Outgoing) {
        var value = value
        if value.precedingUserIds == nil {
            value.precedingUserIds = items.filter { $0.kind == "user" }.map(\.id)
        }
        outgoing.append(value)
        if value.state == .accepted { reconcileAccepted() }
    }

    func apply(_ patches: [ChatItem]) {
        var changed = false
        for p in patches {
            if let i = index[p.id] {
                let hadText = !(items[i].text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                var merged = items[i]; merged.merge(p)
                if merged != items[i] {
                    items[i] = merged; changed = true
                    if !hadText, merged.kind == "user", !(merged.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        recordEcho(merged)
                    }
                }
            } else if p.kind != nil {
                index[p.id] = items.count; items.append(p); changed = true
                if p.kind == "user" { recordEcho(p) }
            }
        }
        if changed { revision &+= 1 }
    }

    private static let pageCoveredEvents: Set<String> = ["items", "status", "permission", "permission-cleared", "limit", "turn-done"]

    /// True when a sequenced event for page-covered state is already included in `syncedSeq` for the same epoch.
    func isStaleEvent(_ ev: EventLine, epoch: String?) -> Bool {
        guard Self.pageCoveredEvents.contains(ev.t), let seq = ev.seq,
              let syncedSeq, let syncedEpoch, let epoch, !epoch.isEmpty, syncedEpoch == epoch else { return false }
        return seq <= syncedSeq
    }

    /// Applies a live stream event unless it is a stale replay already covered by `syncedSeq` in the same epoch.
    /// When `watching` is true for a loaded conversation in the same epoch, advances `syncedSeq` so subsequent
    /// conditional fetches (`ifSeq`) avoid redundant full reloads.
    @discardableResult
    func applyLiveEvent(_ ev: EventLine, epoch: String?, watching: Bool = false) -> Bool {
        guard !isStaleEvent(ev, epoch: epoch) else { return false }
        applyEvent(ev)
        if watching, loaded, Self.pageCoveredEvents.contains(ev.t),
           let seq = ev.seq, let synced = syncedSeq, let syncedEpoch,
           let epoch, !epoch.isEmpty, syncedEpoch == epoch {
            syncedSeq = max(synced, seq)
        }
        return true
    }

    func applyEvent(_ ev: EventLine) {
        switch ev.t {
        case "items": apply(ev.items ?? [])
        case "status":
            if let s = ev.status { status = s }
            if status == "idle" || status == "error" { draft = nil; thinking = false }
        case "draft": draft = ev.text; thinking = ev.thinking ?? false
        case "draft-delta": if let append = ev.append { draft = (draft ?? "") + append }
        case "permission": if let a = ev.approval, !approvals.contains(where: { $0.approvalId == a.approvalId }) { approvals.append(a) }
        case "permission-cleared": approvals.removeAll { $0.approvalId == ev.approvalId }
        case "limit": limit = ev.limit
        case "turn-done": draft = nil; thinking = false; status = ev.isError == true ? "error" : "idle"
        default: break
        }
    }

    func takeBufferedEvents(after sequence: Int?) -> [EventLine] {
        let events = bufferedEvents
        bufferedEvents = []; loadingPage = false
        return events.filter { ev in ev.seq.map { seq in sequence.map { seq > $0 } ?? true } ?? false }
    }

    private static func indexed(_ items: [ChatItem]) -> (items: [ChatItem], index: [String: Int]) {
        var seen: [String: Int] = [:], out: [ChatItem] = []
        for it in items {
            if let i = seen[it.id] { out[i].merge(it) } else { seen[it.id] = out.count; out.append(it) }
        }
        return (out, seen)
    }

    func replace(with page: Page, epoch: String? = nil) {
        loadFailed = false
        if let s = page.status { status = s }
        limit = page.limit
        if let seq = page.seq { syncedSeq = seq; syncedEpoch = epoch }
        loaded = true
        if page.unchanged == true {
            draft = page.draft?.text; thinking = page.draft?.thinking ?? false
            if let a = page.approvals { approvals = a }
            reconcileAccepted()
            return
        }
        let (fresh, freshIndex) = Self.indexed(page.items ?? [])
        var prefix: [ChatItem] = []
        if let first = fresh.first, let overlap = index[first.id], overlap > 0 {
            prefix = Array(items.prefix(overlap)).filter { freshIndex[$0.id] == nil }
        }
        // A transient empty snapshot after Mac restart must not blank existing history.
        let combined = fresh.isEmpty && !items.isEmpty ? items : prefix + fresh
        if combined != items { (items, index) = Self.indexed(combined); revision &+= 1 }
        draft = page.draft?.text; thinking = page.draft?.thinking ?? false
        approvals = page.approvals ?? []
        if !fresh.isEmpty || items.isEmpty { cursor = page.cursor }
        hiddenBefore = page.hiddenBefore ?? 0
        reconcileAccepted()
    }

    /// Whether the turn holding `itemId` has its opening user message loaded (at or before that item).
    /// After a newest page that stopped inside a long agent turn, the cache may already hold it.
    func hasTurnStart(atOrBefore itemId: String) -> Bool {
        guard let i = index[itemId] else { return true }
        return items[...i].reversed().contains { $0.kind == "user" }
    }

    func prepend(_ page: Page) {
        let fresh = (page.items ?? []).filter { index[$0.id] == nil }
        (items, index) = Self.indexed(fresh + items)
        cursor = page.cursor
        if !fresh.isEmpty { revision &+= 1; historyRevision &+= 1 }
    }

    private static func normalizedText(_ raw: String) -> String {
        raw.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func matches(_ o: Outgoing, _ item: ChatItem) -> Bool {
        guard item.kind == "user", !(o.precedingUserIds ?? []).contains(item.id),
              Self.normalizedText(o.text) == Self.normalizedText(item.text ?? ""),
              o.images == max(item.images ?? 0, item.attachments?.count ?? 0) else { return false }
        if let expected = o.imageIds, let refs = item.attachments, refs.count == o.images { return expected == refs.map(\.id) }
        return true
    }

    private func recordEcho(_ item: ChatItem) {
        guard !outgoing.contains(where: { $0.echoedItemId == item.id }),
              let i = outgoing.firstIndex(where: { ($0.state == .sending || $0.state == .accepted) && $0.echoedItemId == nil && matches($0, item) }) else { return }
        outgoing[i].echoedItemId = item.id
        if outgoing[i].state == .accepted { reconcileAccepted() }
    }

    func acknowledge(_ id: String) {
        setOutgoing(id) { $0.state = .accepted; $0.prepared = nil; $0.error = nil }
        reconcileAccepted()
    }

    private func reconcileAccepted() {
        var consumed = Set(outgoing.compactMap(\.echoedItemId)), completed: Set<String> = [], confirmedEchoes: Set<String> = []
        for o in outgoing where o.state == .accepted {
            if let echo = o.echoedItemId { completed.insert(o.id); confirmedEchoes.insert(echo); continue }
            guard o.precedingUserIds != nil, let echo = items.first(where: { !consumed.contains($0.id) && matches(o, $0) }) else { continue }
            consumed.insert(echo.id); confirmedEchoes.insert(echo.id); completed.insert(o.id)
        }
        guard !completed.isEmpty else { return }
        outgoing = outgoing.filter { !completed.contains($0.id) }.map { o in
            var o = o
            if let base = o.precedingUserIds { o.precedingUserIds = base + confirmedEchoes.subtracting(base).sorted() }
            return o
        }
    }

    /// Clears accepted messages whose own item is no longer in the pages the phone loads. The Mac keeps a message in the
    /// conversation from the moment it takes it, first as waiting, then in the history: when a page asked for after the
    /// acceptance (`accepted`) shows a user message the phone did not know at sending, and not this one, the conversation
    /// went on and the item only slid out of the newest page, for good on a busy thread. A message held for quota is in no
    /// page, and the Mac then reports a limit: its bubble stays. Call after `replace` or `prepend`, which match real items.
    func settleAccepted(_ accepted: Set<String>, shownBy items: [ChatItem]) {
        guard limit == nil, !accepted.isEmpty else { return }
        let users = Set(items.filter { $0.kind == "user" }.map(\.id))
        outgoing.removeAll { $0.state == .accepted && accepted.contains($0.id) && !users.isSubset(of: $0.precedingUserIds ?? []) }
    }

    var acceptedOutgoingIds: Set<String> { Set(outgoing.filter { $0.state == .accepted }.map(\.id)) }

    func setOutgoing(_ id: String, _ change: (inout Outgoing) -> Void) {
        guard let i = outgoing.firstIndex(where: { $0.id == id }) else { return }
        change(&outgoing[i])
    }
}

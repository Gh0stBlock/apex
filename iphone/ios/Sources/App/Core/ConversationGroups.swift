// Read-only navigation tree, matching the Mac's shared/coordination.ts. A bad or missing parent
// leaves a conversation visible at the top level; searching never loses a matching child.

import Foundation

struct NavigationActivity: Codable, Hashable, Sendable {
    var kind: String
    var running: Bool
    var attention: Bool
    var background: Int
    var queued: Int
    var unconfirmed: Int
}

extension Summary {
    var navigationActivity: NavigationActivity {
        // Live status events can arrive before the next catalog update.
        let background = max(0, activity?.background ?? 0)
        let queued = max(0, activity?.queued ?? 0)
        let unconfirmed = max(0, activity?.unconfirmed ?? 0)
        let kind: String
        if status == "waiting" { kind = "waiting" }
        else if activity?.kind == "switching" { kind = "switching" }
        else if status == "starting" || status == "running" { kind = status }
        else if activity?.kind == "limited" { kind = "limited" }
        else if unconfirmed > 0 { kind = "unconfirmed" }
        else if status == "error" { kind = "error" }
        else if background > 0 { kind = "background" }
        else if queued > 0 { kind = "queued" }
        else { kind = heldElsewhere ? "external" : "idle" }
        return NavigationActivity(kind: kind,
            running: status == "starting" || status == "running" || kind == "switching" || background > 0,
            attention: ["waiting", "limited", "unconfirmed", "error"].contains(kind),
            background: background, queued: queued, unconfirmed: unconfirmed)
    }
}

extension Summary {
    /// As on the Mac (shared/activity.ts): Activity keeps a conversation for an hour after its work ends.
    static let recentlyFinishedWindow: Double = 60 * 60 * 1000

    /// Idle, nothing to review, and last active (in Mac milliseconds) less than an hour before `now`.
    func finishedRecently(now: Double) -> Bool {
        let a = navigationActivity
        return a.kind == "idle" && !a.attention && lastActivityAt > 0 && now - lastActivityAt < Summary.recentlyFinishedWindow
    }
}

struct ConversationGroups {
    struct Entry: Identifiable, Equatable {
        var summary: Summary
        var depth: Int
        var members: [Summary]
        var expanded: Bool
        var id: String { summary.id }
    }

    struct SearchQuery: Sendable {
        let raw: String
        let tokens: [String]
        var isEmpty: Bool { tokens.isEmpty }
        init(_ raw: String) {
            self.raw = raw
            let folded = raw.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            self.tokens = folded.split(whereSeparator: \.isWhitespace).map(String.init)
        }
        func matches(_ text: String) -> Bool {
            guard !tokens.isEmpty else { return true }
            let haystack = text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
            return tokens.allSatisfy { haystack.contains($0) }
        }
    }

    private(set) var children: [String: [Summary]] = [:]
    private(set) var parents: [String: String] = [:]
    private(set) var nested: Set<String> = []
    private var descendantsById: [String: [Summary]] = [:]
    private(set) var roots: [Summary] = []

    /// `groupOrders`: the Mac's manual order inside each group of this view, keyed by organizer.
    init(_ sessions: [Summary], groupOrders: [String: [String]] = [:]) {
        let byId = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        func parent(_ s: Summary) -> String? {
            guard !s.pinned, let id = s.coordinatorId, let p = byId[id], p.id != s.id,
                  p.archived == s.archived else { return nil }
            return id
        }
        var parents: [String: String] = [:]
        parents.reserveCapacity(sessions.count / 4)
        for s in sessions {
            guard let p = parent(s) else { continue }
            var current: String? = p
            var seen: Set<String> = [s.id]
            var valid = true
            while let id = current {
                guard seen.insert(id).inserted, seen.count <= 17 else { valid = false; break }
                current = byId[id].flatMap(parent)
            }
            if valid { parents[s.id] = p }
        }
        self.parents = parents
        for (child, p) in parents {
            if let s = byId[child] { children[p, default: []].append(s) }
        }
        for id in Array(children.keys) {
            if let order = groupOrders[id], !order.isEmpty, let list = children[id] {
                // Arranged by hand on the Mac or the phone: the same order (the Mac's orderedConversations).
                children[id] = Ordering.folderPinnedFirst(Ordering.ordered(list, order))
                continue
            }
            children[id]?.sort {
                let a = $0.createdAt ?? $0.lastActivityAt, b = $1.createdAt ?? $1.lastActivityAt
                return a == b ? $0.id < $1.id : a < b
            }
            children[id] = children[id].map(Ordering.folderPinnedFirst)
        }
        nested = Set(parents.keys)
        // Every node has at most sixteen ancestors; build all descendant lists in one bounded pass.
        for s in sessions {
            var current = parents[s.id]
            while let id = current {
                descendantsById[id, default: []].append(s)
                current = parents[id]
            }
        }
        roots = sessions.filter { parents[$0.id] == nil }.map { s in
            var root = s
            root.lastActivityAt = max(s.lastActivityAt, descendantsById[s.id]?.map(\.lastActivityAt).max() ?? 0)
            return root
        }
    }

    func members(of id: String) -> [Summary] { descendantsById[id] ?? [] }

    /// Activity times to keep the current order (see Ordering.ordered): a group counts its latest member.
    static func activityTimes(_ sessions: [Summary]) -> [String: Double] {
        var times = Dictionary(sessions.map { ($0.id, $0.lastActivityAt) }, uniquingKeysWith: { first, _ in first })
        for root in ConversationGroups(sessions).roots { times[root.id] = root.lastActivityAt }
        return times
    }

    /// Ancestor chain of `id` (including `id`), used in O(1) per row to check grouping validity.
    func ancestors(of id: String) -> Set<String> {
        var set: Set<String> = [id]
        var cur = parents[id]
        while let p = cur, set.insert(p).inserted, set.count <= 18 {
            cur = parents[p]
        }
        return set
    }

    func matches(_ s: Summary, query: String) -> Bool {
        query.isEmpty || matches(s, parsed: SearchQuery(query))
    }

    func matches(_ s: Summary, parsed: SearchQuery) -> Bool {
        parsed.isEmpty || Self.matchesSelf(s, parsed: parsed) || members(of: s.id).contains { Self.matchesSelf($0, parsed: parsed) }
    }

    private static func matchesSelf(_ s: Summary, parsed: SearchQuery) -> Bool {
        parsed.matches("\(s.title)\n\(s.folder)")
    }

    /// The Mac's `matchesConversationSearch`: every word of the query, in any order, across the
    /// title and folder, ignoring case and accents.
    static func searchMatches(_ text: String, query: String) -> Bool {
        SearchQuery(query).matches(text)
    }

    /// Flatten visible rows so SwiftUI renders a lazy List, not recursive nested stacks. Selecting a
    /// child opens its ancestors by default; an explicit saved fold wins over that default.
    func entries(_ roots: [Summary], expanded: [String: Bool], defaults: Set<String>, selected: String?, query: String, closed: Set<String> = [], closedInSearch: Set<String> = []) -> [Entry] {
        let parsed = SearchQuery(query)
        var out: [Entry] = []
        out.reserveCapacity(roots.count)
        func visit(_ s: Summary, depth: Int, matchingAncestor: Bool) {
            let members = members(of: s.id)
            let ownMatch = matchingAncestor || (!parsed.isEmpty && Self.matchesSelf(s, parsed: parsed))
            let activeInside = members.contains { $0.id == selected } && !closed.contains(s.id)
            // A search opens every matching group; one folded by hand during that search stays folded.
            let open = !members.isEmpty && (parsed.isEmpty ? (expanded[s.id] ?? (defaults.contains(s.id) || activeInside)) : !closedInSearch.contains(s.id))
            out.append(Entry(summary: s, depth: depth, members: members, expanded: open))
            if open {
                for child in children[s.id] ?? [] where ownMatch || matches(child, parsed: parsed) {
                    visit(child, depth: depth + 1, matchingAncestor: ownMatch)
                }
            }
        }
        for root in roots where parsed.isEmpty || matches(root, parsed: parsed) { visit(root, depth: 0, matchingAncestor: false) }
        return out
    }
}

// Turns of a conversation, folded like Apex's "Processus" on the Mac (src/shared/process.ts).

import Foundation

/// One turn: what the user sent, the process behind the answer, and what stays visible.
struct Turn: Identifiable, Equatable {
    struct Progress: Equatable, Sendable {
        let done: Int
        let total: Int
        let current: String?
    }

    let id: String
    let user: ChatItem?
    let process: [ChatItem]
    let messages: [ChatItem]
    let active: Bool
    /// Tokens of the turn: its whole-turn total, else the total recorded on the user message, else
    /// the sum of its messages (partial while counts are still arriving).
    let usage: TokenUsage?
    /// Reported steps ("3/7"): the last native plan, else the last task list the agent wrote.
    let progress: Progress?
    let plan: [PlanStep]?
    let engineModel: String?

    /// Start of the notice for a request the engine sends again by itself (the Mac's `RETRY_NOTICE`).
    static let retryNotice = "Erreur réseau ou API, nouvel essai"

    /// Retries the engine got past, or that a newer one replaces: nothing for the user to do, so they stay with the work.
    /// A turn that stopped without a reply keeps the last one in view, unless a later error says why it stopped.
    static func settledRetries(_ items: [ChatItem], stopped: Bool) -> Set<String> {
        var settled: Set<String> = [], later = false
        for item in items.reversed() {
            if item.kind == "notice", item.tone == "warn", item.text?.hasPrefix(retryNotice) == true {
                if later { settled.insert(item.id) }
                later = true
            } else if item.kind == "notice" ? item.tone == "error" : !stopped && ["text", "tool", "thinking"].contains(item.kind) { later = true }
        }
        return settled
    }

    /// The Mac's `conversationTurns`: native final phases first; old histories fall back to their
    /// last assistant message. Warnings and errors stay visible; everything else is in the process.
    static func build(_ items: [ChatItem], working: Bool) -> [Turn] {
        var blocks: [(id: String, user: ChatItem?, items: [ChatItem])] = []
        var blockIndex: [String: Int] = [:]
        blocks.reserveCapacity(max(4, items.count / 4))
        for item in items {
            if item.kind == "user" {
                blockIndex[item.id] = blocks.count
                blocks.append((item.id, item, []))
            } else if item.kind == "usage", item.wholeTurn == true, item.id.hasPrefix("usage:turn:") {
                // A turn's total names its user message: it stays on that turn even when it arrives
                // after a later message was sent (as on the Mac).
                let owner = String(item.id.dropFirst("usage:turn:".count))
                if let i = blockIndex[owner] { blocks[i].items.append(item) }
                else if blocks.isEmpty { blocks.append(("before-\(item.id)", nil, [item])) }
                else if blocks[0].user == nil { blocks[0].items.append(item) }
            } else {
                if blocks.isEmpty { blocks.append(("before-\(item.id)", nil, [])) }
                blocks[blocks.count - 1].items.append(item)
            }
        }
        if blocks.isEmpty && working { blocks.append(("current", nil, [])) }
        func message(_ i: ChatItem) -> String {
            if let m = i.messageId { return m }
            // Strip trailing ":<digits>" without compiling a regex per item.
            let id = i.id
            guard let colon = id.lastIndex(of: ":") else { return id }
            let suffix = id[id.index(after: colon)...]
            guard !suffix.isEmpty, suffix.allSatisfy({ $0.isASCII && $0.isNumber }) else { return id }
            return String(id[..<colon])
        }
        return blocks.enumerated().map { index, block in
            let active = working && index == blocks.count - 1
            let texts = block.items.filter { $0.kind == "text" }
            var finals = Set(texts.filter { $0.phase == "final" }.map(\.id))
            if finals.isEmpty && !active, let last = texts.last(where: { $0.phase != "progress" }) {
                let m = message(last)
                for t in texts where t.phase != "progress" && message(t) == m { finals.insert(t.id) }
            }
            let retries = settledRetries(block.items, stopped: !active && finals.isEmpty)
            let messages = block.items.filter { finals.contains($0.id) || ($0.kind == "notice" && (($0.tone ?? "info") != "info" || UserMessage.traffic($0) != nil) && !retries.contains($0.id)) }
            let visible = Set(messages.map(\.id))
            let whole = block.items.last { $0.kind == "usage" && $0.wholeTurn == true }?.usage
            let usage = whole ?? block.user?.tokenUsage ?? TokenUsage.sum(block.items.compactMap { $0.kind == "usage" ? $0.usage : nil })
            let plan = block.items.last { $0.kind == "plan" }?.steps
            let engineModel = texts.compactMap(\.engineModel).last ?? block.user?.engineModel
            return Turn(id: block.id, user: block.user, process: block.items.filter { !visible.contains($0.id) && $0.kind != "usage" && $0.kind != "plan" }, messages: messages, active: active, usage: usage, progress: Self.progress(block.items), plan: plan, engineModel: engineModel)
        }
    }

    /// The Mac's `workProgress` (native structured lists only, never estimated from prose).
    static func progress(_ items: [ChatItem]) -> Progress? {
        func summarize(_ steps: [PlanStep]) -> Progress? {
            steps.isEmpty ? nil : Progress(done: steps.filter { $0.status == "completed" }.count, total: steps.count, current: steps.first { $0.status == "in_progress" }?.label)
        }
        if let plan = items.last(where: { $0.kind == "plan" }), let steps = plan.steps { return summarize(steps) }
        for item in items.reversed() where item.kind == "tool" && item.done == true && item.isError != true {
            let list: JSONValue?
            switch item.name {
            case "TodoWrite": list = item.input?["todos"]
            case "update_plan": list = item.input?["plan"]
            default: continue
            }
            guard case .array(let entries)? = list else { continue }
            let steps = entries.compactMap { e -> PlanStep? in
                let raw = e["status"]?.string ?? ""
                let status = raw == "inProgress" ? "in_progress" : raw
                guard ["pending", "in_progress", "completed"].contains(status),
                      let label = (e["content"] ?? e["step"] ?? e["label"])?.string, !label.isEmpty else { return nil }
                return PlanStep(label: label, status: status)
            }
            return summarize(steps)
        }
        return nil
    }
}

/// Scroll decisions of the conversation reader, kept pure so they are tested without a screen.
enum ReadingScroll {
    /// Blank space below the conversation's end: how far the offset sits past the furthest valid one.
    /// Positive after the content shrank (a finished turn folding, a draft replaced by its message)
    /// while the reader was not pinned to the bottom, which left an empty screen above nothing.
    static func overshoot(offsetY: CGFloat, contentHeight: CGFloat, containerHeight: CGFloat,
                          insetTop: CGFloat, insetBottom: CGFloat) -> CGFloat {
        offsetY - max(-insetTop, contentHeight + insetBottom - containerHeight)
    }

    /// Show the end again, unless the finger or a fling is still moving (rubber-banding is normal).
    static func shouldRecover(overshoot: CGFloat, idle: Bool) -> Bool { idle && overshoot > 24 }

    /// Content grew or the viewport shrank (keyboard) under a reader pinned to the bottom who is not
    /// scrolling: keep following the latest message. An animated scroll of the app's own is not the reader
    /// leaving: letting go there left the screen above or past the end after sending a message.
    static func shouldStayPinned(wasAtBottom: Bool, isAtBottom: Bool, userScrolling: Bool) -> Bool {
        wasAtBottom && !isAtBottom && !userScrolling
    }
}

/// The turns drawn on screen: the newest ones, then a page more at a time. They are laid out for real
/// (no lazy stack): estimated row heights left blank space at the end of a conversation, and could loop
/// forever when the keyboard went away during a running turn.
enum TurnWindow {
    static let page = 12
    /// Following the latest messages, older drawn turns are let go beyond this many.
    static let most = 36

    /// Index of the first drawn turn. `anchor` is the turn the window starts at; when it is gone (a page
    /// completed the turn it named), the newest `page` turns are drawn.
    static func start(_ ids: [String], anchor: String?) -> Int {
        if let anchor, let i = ids.firstIndex(of: anchor) { return i }
        return max(0, ids.count - page)
    }

    /// The anchor that draws one more page of already loaded turns, or nil when all are drawn.
    static func revealing(_ ids: [String], anchor: String?) -> String? {
        let from = start(ids, anchor: anchor)
        return from > 0 ? ids[max(0, from - page)] : nil
    }

    /// The anchor that also draws turn `id` (a search match higher up); nil when it is already drawn.
    static func including(_ id: String, _ ids: [String], anchor: String?) -> String? {
        guard let i = ids.firstIndex(of: id), i < start(ids, anchor: anchor) else { return nil }
        return ids[max(0, i - 2)]
    }

    /// Pins the window once turns exist, and trims it while the reader follows the latest messages.
    static func settled(_ ids: [String], anchor: String?, following: Bool) -> String? {
        guard !ids.isEmpty else { return nil }
        let from = start(ids, anchor: anchor)
        return ids[following && ids.count - from > most ? ids.count - page : from]
    }
}

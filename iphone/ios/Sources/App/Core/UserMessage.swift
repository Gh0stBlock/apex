// Mirrors src/shared/conversationLinks.ts, src/shared/userMessage.ts and src/shared/traffic.ts on the Mac:
// classifies messages nobody typed (other conversations, Agent Chat wakes, routines, missions, resumes), collapses long pasted
// user messages, folds consecutive runs of quiet agent-to-agent traffic into one line, and parses in-app
// apex://conversation/<id> links safely. Pure Foundation (compiled by Tests/run.sh on macOS).

import Foundation

enum ConversationLinks {
    private static let linkRegex = try! NSRegularExpression(pattern: #"^apex://conversation/([^\s/?#]+)$"#, options: [.caseInsensitive])
    private static let bareRegex = try! NSRegularExpression(pattern: #"(?<![\w/:])apex://conversation/[A-Za-z0-9%_~-]+"#, options: [.caseInsensitive])

    struct Reference: Equatable, Hashable, Sendable {
        let range: Range<String.Index>
        let url: String
        let id: String
    }

    static func validId(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= 180, id != ".", id != ".." else { return false }
        for scalar in id.unicodeScalars {
            let v = scalar.value
            if scalar.properties.isWhitespace || v <= 0x1F || v == 0x7F
                || (0x202A...0x202E).contains(v) || (0x2066...0x2069).contains(v)
                || scalar == "/" || scalar == "\\" || scalar == "?" || scalar == "#" {
                return false
            }
        }
        return true
    }

    static func id(from raw: String) -> String? {
        guard raw.count <= 2048 else { return nil }
        let ns = raw as NSString
        guard let m = linkRegex.firstMatch(in: raw, range: NSRange(location: 0, length: ns.length)),
              m.range(at: 1).location != NSNotFound else { return nil }
        let encoded = ns.substring(with: m.range(at: 1))
        guard let decoded = encoded.removingPercentEncoding, validId(decoded) else { return nil }
        return decoded
    }

    static func id(from url: URL) -> String? {
        id(from: url.absoluteString)
    }

    /// Recognize bare `apex://conversation/<id>` links in prose, keeping trailing punctuation outside.
    static func references(in text: String) -> [Reference] {
        guard text.localizedCaseInsensitiveContains("apex://conversation/") else { return [] }
        let ns = text as NSString
        var out: [Reference] = []
        for match in bareRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            guard let range = Range(match.range, in: text) else { continue }
            if range.upperBound < text.endIndex {
                let next = text[range.upperBound]
                if next == "/" || next == "?" || next == "#" || next.isLetter || next.isNumber { continue }
            }
            let url = String(text[range])
            guard let id = id(from: url) else { continue }
            out.append(Reference(range: range, url: url, id: id))
            if out.count >= 100 { break }
        }
        return out
    }

    /// AttributedString for plain prose / user bubbles with clickable `apex://conversation/<id>` links.
    static func attributed(_ text: String) -> AttributedString {
        let refs = references(in: text)
        guard !refs.isEmpty else { return AttributedString(text) }
        var result = AttributedString()
        var cursor = text.startIndex
        for ref in refs {
            if ref.range.lowerBound > cursor {
                result.append(AttributedString(text[cursor..<ref.range.lowerBound]))
            }
            var link = AttributedString(ref.url)
            if let url = URL(string: ref.url) { link.link = url }
            result.append(link)
            cursor = ref.range.upperBound
        }
        if cursor < text.endIndex {
            result.append(AttributedString(text[cursor...]))
        }
        return result
    }
}

/// A message nobody typed in this conversation: another conversation, Agent Chat or a routine sent it, an agent
/// wrote it to start this conversation (`mission`), Apex sent it to continue interrupted work (`resume`), or it
/// only carries `context`.
struct TrafficMessage: Equatable, Hashable, Sendable {
    enum Kind: String, Equatable, Hashable, Sendable {
        case conversation, agentChat, routine, mission, resume, context
    }
    /// Why Apex continued the work.
    enum Reason: String, Equatable, Hashable, Sendable { case interrupted, quota, launch, login }

    let kind: Kind
    /// Who sent it. Empty for the last three: the interface names them.
    let title: String
    var reason: Reason? = nil
    let sourceUrl: String?
    let sourceId: String?
    let body: String
    let preview: String
    let lineCount: Int
    /// One of its lines starts with `[ATTENTION]`.
    let attention: Bool
}

enum ParsedUserMessage: Equatable, Hashable, Sendable {
    case traffic(TrafficMessage)
    case long(body: String, preview: String, lineCount: Int)
    case plain(body: String, lineCount: Int)

    var traffic: TrafficMessage? {
        if case .traffic(let m) = self { return m }
        return nil
    }

    var isTraffic: Bool { traffic != nil }
}

enum UserMessage {
    static let plainCollapseLines = 9
    static let plainCollapseChars = 650
    static let previewMaxChars = 180

    private static let conversationRegex = try! NSRegularExpression(
        pattern: #"^\[Message from Apex conversation:\s*([^\r\n\]]+)\](?:\r?\nSource:\s*(apex://conversation/[^\s\r\n]+))?(?:\r?\n([\s\S]*))?$"#
    )
    private static let agentChatRegex = try! NSRegularExpression(
        pattern: #"^\[Agent Chat\s*·\s*([^\r\n\]]+)\]\r?\n([\s\S]*)$"#
    )
    private static let routineRegex = try! NSRegularExpression(
        pattern: #"^\[(?:Apex routine|Routine Apex)\s*:\s*([^\r\n]+)\]\r?\n([\s\S]*)$"#
    )
    private static let peerRegex = try! NSRegularExpression(
        pattern: #"^<cross-session-message\b([^>]*)>\r?\n?([\s\S]*?)(?:\r?\n?</cross-session-message>\s*)?$"#
    )
    private static let peerNameRegex = try! NSRegularExpression(pattern: #"\sfrom-name="([^"]*)""#)
    private static let nextEnvelopeRegex = try! NSRegularExpression(
        pattern: #"\n\n\[Message from Apex conversation:[^\r\n\]]+\]\r?\nSource: apex://conversation/"#
    )
    private static let quotaRegex = try! NSRegularExpression(
        pattern: #"^\[Scheduled quota resume\](?:\r?\nSource:\s*(apex://conversation/[^\s\r\n]+))?\r?\n([\s\S]*)$"#
    )
    private static let launchHeader = "[Apex relaunch: sent automatically when Apex opened]\n"
    private static let loginRegex = try! NSRegularExpression(
        pattern: #"^(?:The login for \S+ is saved in the vault \("[^\r\n]*"\)\. Sign in and continue\.|L’identifiant pour \S+ est enregistré dans le coffre \(« [^\r\n]* »\)\. Connecte-toi et continue\.)$"#
    )
    private static let receiptRegex = try! NSRegularExpression(
        pattern: #"(?:^|\n)[\s>*_`"'«“-]*ROUTINE\s+OK\s+[a-f0-9]{6}[\s*_`"'»”.]*$"#
    )
    /// The start of the texts Apex always sends as they are. test/userMessage.test.ts checks them against the Mac's.
    private static let resumeStart = "Continue the unfinished task in this conversation from its latest interruption, "
    private static let launchStart = "Apex vient d’être rouvert. Reprends la tâche permanente de cette conversation là"
    private static let missionEndRegex = try! NSRegularExpression(pattern: #"\n\nApex delegated work: focus on this assigned task\. Use an isolated worktree[^\r\n]*$"#)
    private static let contextStarts = [
        "This session is being continued from a previous conversation that ran out of context",
        "This is a handover in the same Relais conversation from ",
        "This conversation was imported from claude.ai, project "
    ]
    private static let attentionRegex = try! NSRegularExpression(
        pattern: #"^\s*\[ATTENTION\]"#, options: [.caseInsensitive, .anchorsMatchLines]
    )
    private static let boilerplateRegex = try! NSRegularExpression(
        pattern: #"^(?:Shared chat room:|New message\(s\) in |Recent messages in this room|No messages in this room yet\.|User instruction for you|Agent Chat router protocol|Your conversation_id )"#,
        options: [.caseInsensitive]
    )
    private static let dividerRegex = try! NSRegularExpression(pattern: #"^[-_=*]{3,}$"#)
    private static let leadingBlankRegex = try! NSRegularExpression(pattern: #"^(?:\r?\n)+"#)
    private static let firstLineRegex = try! NSRegularExpression(pattern: #"^.*(?:\r?\n)+"#)

    static func parse(_ text: String) -> ParsedUserMessage {
        let ns = text as NSString
        let full = NSRange(location: 0, length: ns.length)

        if let m = conversationRegex.firstMatch(in: text, range: full) {
            let title = ns.substring(with: m.range(at: 1))
            let rawSource = m.range(at: 2).location != NSNotFound ? ns.substring(with: m.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines) : nil
            let validSourceId = rawSource.flatMap { ConversationLinks.id(from: $0) }
            let sourceUrl = validSourceId != nil ? rawSource : nil
            let body = m.range(at: 3).location != NSNotFound ? ns.substring(with: m.range(at: 3)) : ""
            let more = nextEnvelopeRegex.numberOfMatches(in: text, range: full)
            return .traffic(makeTraffic(kind: .conversation, title: more > 0 ? "\(title) +\(more)" : title, text: body, sourceUrl: sourceUrl, sourceId: validSourceId))
        }
        if let m = agentChatRegex.firstMatch(in: text, range: full) {
            return .traffic(makeTraffic(kind: .agentChat, title: ns.substring(with: m.range(at: 1)), text: ns.substring(with: m.range(at: 2)), sourceUrl: nil, sourceId: nil))
        }
        if let m = routineRegex.firstMatch(in: text, range: full) {
            return .traffic(makeTraffic(kind: .routine, title: ns.substring(with: m.range(at: 1)), text: ns.substring(with: m.range(at: 2)), sourceUrl: nil, sourceId: nil))
        }

        if let m = peerRegex.firstMatch(in: text, range: full) {
            let attributes = ns.substring(with: m.range(at: 1)) as NSString
            let name = peerNameRegex.firstMatch(in: attributes as String, range: NSRange(location: 0, length: attributes.length))
                .map { decodeEntities(attributes.substring(with: $0.range(at: 1))) } ?? ""
            return .traffic(makeTraffic(kind: .conversation, title: name.isEmpty ? "Claude" : name, text: ns.substring(with: m.range(at: 2)), sourceUrl: nil, sourceId: nil))
        }
        if let m = quotaRegex.firstMatch(in: text, range: full) {
            let raw = m.range(at: 1).location != NSNotFound ? ns.substring(with: m.range(at: 1)) : nil
            let id = raw.flatMap { ConversationLinks.id(from: $0) }
            return .traffic(makeTraffic(kind: .resume, title: "", text: ns.substring(with: m.range(at: 2)), sourceUrl: id != nil ? raw : nil, sourceId: id, reason: .quota))
        }
        if text.hasPrefix(launchHeader) {
            return .traffic(makeTraffic(kind: .resume, title: "", text: String(text.dropFirst(launchHeader.count)), sourceUrl: nil, sourceId: nil, reason: .launch))
        }
        if loginRegex.firstMatch(in: text, range: full) != nil {
            return .traffic(makeTraffic(kind: .resume, title: "", text: text, sourceUrl: nil, sourceId: nil, reason: .login))
        }
        if isApexPrompt(text) {
            return .traffic(makeTraffic(kind: .resume, title: "", text: text, sourceUrl: nil, sourceId: nil, reason: text.hasPrefix(resumeStart) ? .interrupted : .launch))
        }
        if let m = missionEndRegex.firstMatch(in: text, range: full) {
            return .traffic(makeTraffic(kind: .mission, title: "", text: ns.substring(to: m.range.location), sourceUrl: nil, sourceId: nil))
        }
        if contextStarts.contains(where: text.hasPrefix) {
            return .traffic(makeTraffic(kind: .context, title: "", text: text, sourceUrl: nil, sourceId: nil))
        }

        let lines = countLines(text)
        if !text.isEmpty && (lines >= plainCollapseLines || text.count >= plainCollapseChars) {
            return .long(body: text, preview: buildPreview(text, skipBoilerplate: false), lineCount: lines)
        }
        return .plain(body: text, lineCount: lines)
    }

    /// Classifies a conversation item: user prompts and incoming traffic notices.
    static func classify(_ item: ChatItem?) -> ParsedUserMessage? {
        guard let item else { return nil }
        if item.kind == "user" {
            return parse(item.text ?? "")
        }
        if item.kind == "notice", let text = item.text {
            let parsed = parse(text)
            return parsed.isTraffic ? parsed : nil
        }
        return nil
    }

    /// Nil for a message with images: the quiet line does not draw them, the bubble does.
    static func traffic(_ item: ChatItem?) -> TrafficMessage? {
        guard (item?.images ?? 0) == 0, item?.attachments?.isEmpty != false else { return nil }
        return classify(item)?.traffic
    }

    private static func isApexPrompt(_ text: String) -> Bool { text.hasPrefix(resumeStart) || text.hasPrefix(launchStart) }

    private static func decodeEntities(_ text: String) -> String {
        text.replacingOccurrences(of: "&quot;", with: "\"").replacingOccurrences(of: "&lt;", with: "<")
            .replacingOccurrences(of: "&gt;", with: ">").replacingOccurrences(of: "&amp;", with: "&")
    }

    /// A reply without the receipt Apex asked for, once Apex has read it. A failed run, or a line that says more, stays.
    static func withoutRoutineReceipt(_ text: String) -> String {
        guard text.contains("ROUTINE") else { return text }
        return receiptRegex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: "")
    }

    private static func makeTraffic(kind: TrafficMessage.Kind, title: String, text: String, sourceUrl: String?, sourceId: String?, reason: TrafficMessage.Reason? = nil) -> TrafficMessage {
        let strippedLeading = leadingBlankRegex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: "")
        let body = strippedLeading.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        let previewSource: String
        if kind == .routine {
            let ns = body as NSString
            previewSource = firstLineRegex.stringByReplacingMatches(in: body, range: NSRange(location: 0, length: ns.length), withTemplate: "")
        } else {
            previewSource = body
        }
        let bodyNS = body as NSString
        // A mission tells the agent how to ask for the user: that is not a request to the user.
        let attention = [.conversation, .agentChat, .routine].contains(kind)
            && attentionRegex.firstMatch(in: body, range: NSRange(location: 0, length: bodyNS.length)) != nil
        return TrafficMessage(
            kind: kind,
            title: normalizeSpace(title),
            reason: reason,
            sourceUrl: sourceUrl,
            sourceId: sourceId,
            body: body,
            preview: kind == .context || reason == .login || isApexPrompt(body) ? "" : buildPreview(previewSource, skipBoilerplate: kind == .agentChat),
            lineCount: countLines(body),
            attention: attention
        )
    }

    private static func countLines(_ text: String) -> Int {
        guard !text.isEmpty else { return 0 }
        return text.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n").count
    }

    private static func normalizeSpace(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }

    private static func clipPreview(_ text: String, maxChars: Int = previewMaxChars) -> String {
        guard text.count > maxChars else { return text }
        let prefix = String(text.prefix(maxChars - 1)).replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        return prefix + "…"
    }

    private static func buildPreview(_ body: String, skipBoilerplate: Bool) -> String {
        let rawLines = body
            .replacingOccurrences(of: "\r\n", with: "\n")
            .components(separatedBy: "\n")
            .map(normalizeSpace)
            .filter { line in
                guard !line.isEmpty else { return false }
                let ns = line as NSString
                return dividerRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) == nil
            }
        guard !rawLines.isEmpty else { return "" }
        let preferred: [String]
        if skipBoilerplate {
            let filtered = rawLines.filter { line in
                let ns = line as NSString
                return boilerplateRegex.firstMatch(in: line, range: NSRange(location: 0, length: ns.length)) == nil
            }
            preferred = filtered.isEmpty ? rawLines : filtered
        } else {
            preferred = rawLines
        }
        let first = preferred[0]
        if first.count < 70 && preferred.count > 1 {
            return clipPreview("\(first) · \(preferred[1])")
        }
        return clipPreview(first)
    }
}

/// Consecutive quiet traffic messages with nothing said to the user in between, folded into one line.
struct TrafficRun: Equatable, Hashable, Sendable {
    var ids: [String]
    var senders: [String]
    var relayed: Bool
    var actions: Int
    var errors: Int
}

enum Traffic {
    static func turnActions(_ turn: Turn) -> (actions: Int, errors: Int) {
        let tools = turn.process.filter { $0.kind == "tool" }
        return (tools.count, tools.filter { $0.isError == true }.count)
    }

    /// Runs of two or more quiet messages, keyed by member id. User-typed messages, replies, warnings,
    /// `[ATTENTION]` messages and active turns always break a run so nothing important is ever folded.
    static func runs(_ turns: [Turn]) -> [String: TrafficRun] {
        var result: [String: TrafficRun] = [:]
        var current: TrafficRun?

        func finish() {
            if let run = current, run.ids.count > 1 {
                for id in run.ids { result[id] = run }
            }
            current = nil
        }

        func append(id: String, message: TrafficMessage, work: Turn?) {
            var run = current ?? TrafficRun(ids: [], senders: [], relayed: true, actions: 0, errors: 0)
            run.ids.append(id)
            if !message.title.isEmpty, !run.senders.contains(message.title) { run.senders.append(message.title) }
            if message.kind != .conversation { run.relayed = false }
            if let work {
                let stats = turnActions(work)
                run.actions += stats.actions
                run.errors += stats.errors
            }
            current = run
        }

        for turn in turns {
            if let message = UserMessage.traffic(turn.user), !message.attention, !turn.active {
                append(id: turn.id, message: message, work: turn)
            } else if turn.user != nil || !turn.process.isEmpty || turn.active {
                finish()
            }
            for item in turn.messages {
                if let note = UserMessage.traffic(item), !note.attention {
                    append(id: item.id, message: note, work: nil)
                } else {
                    finish()
                }
            }
        }
        finish()
        return result
    }
}

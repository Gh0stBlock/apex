// Mirrors of the Mac's projections (`iphone/mac/src/project.ts`, `hub.ts`, `core.ts`).

import Foundation

struct FundingPreview: Codable, Hashable, Sendable {
    let requestId, conversationId, context, network: String
    let chainId: Int
    let asset: String
    let tokenContract: String?
    let amount, from, to, purpose, maxFee, transactionHash: String
}

struct FundingApprovalDisplay: Codable, Hashable, Sendable {
    let approvalId: String
    let expiresAt: Double
    let preview: FundingPreview
}

struct FundingApproval: Hashable, Identifiable, Sendable {
    let display: FundingApprovalDisplay
    let digest: String
    var id: String { display.approvalId }

    static func verified(_ entry: FundingResponse.Entry, conversationId: String) -> FundingApproval? {
        guard let bytes = entry.display.data(using: .utf8), bytes.sha256.hex == entry.digest,
              let detail = try? JSONDecoder().decode(FundingApprovalDisplay.self, from: bytes),
              detail.preview.conversationId == conversationId else { return nil }
        return FundingApproval(display: detail, digest: entry.digest)
    }
}

struct FundingResponse: Decodable {
    struct Entry: Decodable { let display, digest: String }
    let approvals: [Entry]
}

/// Any JSON value, for tool inputs and approval displays.
enum JSONValue: Codable, Hashable, Sendable {
    case string(String), number(Double), bool(Bool), object([String: JSONValue]), array([JSONValue]), null

    init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let b = try? c.decode(Bool.self) { self = .bool(b) }
        else if let n = try? c.decode(Double.self) { self = .number(n) }
        else if let s = try? c.decode(String.self) { self = .string(s) }
        else if let a = try? c.decode([JSONValue].self) { self = .array(a) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .string(let s): try c.encode(s)
        case .number(let n): try c.encode(n)
        case .bool(let b): try c.encode(b)
        case .object(let o): try c.encode(o)
        case .array(let a): try c.encode(a)
        case .null: try c.encodeNil()
        }
    }

    subscript(key: String) -> JSONValue? { if case .object(let o) = self { return o[key] }; return nil }
    var string: String? { if case .string(let s) = self { return s }; return nil }

    /// Readable text for display: strings as is, everything else as indented JSON.
    var display: String {
        switch self {
        case .string(let s): return s
        case .number(let n): return n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        default:
            let enc = JSONEncoder()
            enc.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
            return (try? String(data: enc.encode(self), encoding: .utf8)) ?? ""
        }
    }
}

struct UsageWindow: Codable, Hashable, Sendable { var utilization, resetsAt: Double }
struct LabeledWindow: Codable, Hashable, Sendable { var label: String; var utilization, resetsAt: Double }
struct ScopedWindow: Codable, Hashable, Sendable { var label: String; var utilization, resetsAt: Double; var sharePercent: Double? }

struct Usage: Codable, Hashable, Sendable {
    var status: String
    var resetsAt: Double?
    var fiveHour, sevenDay: UsageWindow?
    var windows: [LabeledWindow]?
    var scoped: [ScopedWindow]? = nil
    var isUsingOverage: Bool?
    var updatedAt: Double

    /// Same rule as Apex's `usageLimited`.
    var isLimited: Bool {
        if isUsingOverage == true { return false }
        let now = Date().timeIntervalSince1970
        let full = { (w: UsageWindow?) in (w?.utilization ?? 0) >= 1 && (w?.resetsAt ?? 0) > now }
        return full(fiveHour) || full(sevenDay)
            || windows?.contains(where: { $0.utilization >= 1 && $0.resetsAt > now }) == true
            || (status == "rejected" && (resetsAt ?? 0) > now)
    }
}

struct ModelOption: Codable, Hashable, Sendable {
    var value, label: String
    var efforts: [String]?
    var defaultEffort: String?
    /// Sent by recent Apex for Mac versions: the version behind an alias ("sonnet" -> "claude-sonnet-5-5").
    var resolvedModel: String? = nil
    var description: String? = nil
}

struct Account: Codable, Hashable, Identifiable, Sendable {
    var id, provider, label, letter, color: String
    var loggedIn: Bool
    var models: [ModelOption]
    var defaultModel, defaultEffort: String?
    var usage: Usage?
    var needsAttention: Bool

    var isCodex: Bool { provider == "codex" }
    var isClaude: Bool { provider == "claude" }
    var isAntigravity: Bool { provider == "antigravity" }
    var supportsAutoMode: Bool { !isCodex && !isAntigravity }
    var autoRouted: Bool { isClaude || isAntigravity }
    var isAPI: Bool { provider == "abliteration" || provider == "experiential" }
    var providerName: String {
        switch provider {
        case "codex": "OpenAI · ChatGPT"
        case "antigravity": "Google · Antigravity"
        case "experiential": "Experiential · API"
        case "abliteration": "Abliteration · API"
        case "claude": "Anthropic · Claude"
        default: provider
        }
    }

    /// Reported usage windows (same rules as Mac `accountUsageWindows`): no empty rows for unreported windows.
    var gauges: [Gauge] {
        guard let u = usage else { return [] }
        let now = Date().timeIntervalSince1970
        let current = { (v: Double, r: Double) in r > 0 && r <= now ? 0 : v }
        let short = { (l: String) in
            if l == "5 heures" || l == "5 hours" { return "5 h" }
            if l == "7 jours" || l == "7 days" { return L("7 j", "7 d") }
            return l.replacingOccurrences(of: " heures", with: " h").replacingOccurrences(of: " hours", with: " h")
        }
        if isCodex || (isAntigravity && !(u.windows ?? []).isEmpty) {
            return (u.windows ?? []).map { Gauge(label: short($0.label), value: current($0.utilization, $0.resetsAt), resetsAt: $0.resetsAt) }
        }
        var list: [Gauge] = []
        if let w = u.fiveHour, (!isAntigravity || w.resetsAt > now) {
            list.append(Gauge(label: "5 h", value: current(w.utilization, w.resetsAt), resetsAt: w.resetsAt))
        }
        if let w = u.sevenDay, (!isAntigravity || w.resetsAt > now) {
            list.append(Gauge(label: L("7 j", "7 d"), value: current(w.utilization, w.resetsAt), resetsAt: w.resetsAt))
        }
        list += (u.scoped ?? []).map { Gauge(label: short($0.label), value: current($0.utilization, $0.resetsAt), resetsAt: $0.resetsAt) }
        return list
    }

    /// When a limited account answers again (the reset of its full window).
    var limitResetsAt: Double? {
        guard let u = usage else { return nil }
        let now = Date().timeIntervalSince1970
        let full = [u.fiveHour, u.sevenDay].compactMap { $0 }.filter { $0.utilization >= 1 && $0.resetsAt > now }
        return full.isEmpty ? u.resetsAt : full.map(\.resetsAt).max()
    }
}

struct RemoteModules: Codable, Hashable, Sendable { var testWallet, githubBridge: Bool }

struct Prefs: Codable, Hashable, Sendable {
    var defaultAccountId: String?
    var defaultModel, defaultEffort, defaultMode: String
    var antigravityDefaultMode: String? = nil
    var language: String?
    var recentFolders: [String]
    var collapsedCategories: [String: Bool]?
    var conversationOrders: [String: [String]]?
    var expandedOrganizers: [String]?
    var collapsedOrganizers: [String]? = nil
    var systemFolders: [SystemFolder]? = nil
    var customFolders: [CustomFolder]?
    var hideEmptySystemFolders: Bool?
    var modules: RemoteModules? = nil
}

/// A built-in category projected by the Mac: an opaque slug id and its display name.
struct SystemFolder: Codable, Hashable, Identifiable, Sendable {
    var id, name: String
    var isValid: Bool {
        !id.isEmpty && id.count <= 64
            && id.utf8.allSatisfy { ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == 45 }
            && Categories.isValidLabel(name)
    }
}

/// A folder created on the Mac: an opaque id (`folder:<uuid>`) and its name. Organization only.
struct CustomFolder: Codable, Hashable, Identifiable, Sendable {
    var id, name: String
    var isValid: Bool {
        id.hasPrefix("folder:") && UUID(uuidString: String(id.dropFirst("folder:".count))) != nil
            && Categories.isValidLabel(name)
    }
}

struct Project: Codable, Hashable, Identifiable, Sendable { var id, name: String; var folder: String? }

enum Ordering {
    /// The Mac's `folderPinnedFirst`: pinned in their folder or group first, each part keeping its order.
    static func folderPinnedFirst(_ list: [Summary]) -> [Summary] {
        list.contains { $0.pinnedInFolder == true } ? list.filter { $0.pinnedInFolder == true } + list.filter { $0.pinnedInFolder != true } : list
    }

    /// The Mac's `orderedConversations`: unplaced conversations first (newest first), then manual order.
    /// `held`: activity times when the list opened. Rows keep their places while it is open, so a busy
    /// group never slides under the finger; conversations it does not know use their own time.
    static func ordered(_ list: [Summary], _ order: [String]?, held: [String: Double] = [:]) -> [Summary] {
        let recent = list.sorted { (held[$0.id] ?? $0.lastActivityAt) > (held[$1.id] ?? $1.lastActivityAt) }
        guard let order, !order.isEmpty else { return recent }
        var rank: [String: Int] = [:]
        for (i, id) in order.enumerated() where rank[id] == nil { rank[id] = i }
        return recent.filter { rank[$0.id] == nil } + recent.filter { rank[$0.id] != nil }.sorted { rank[$0.id]! < rank[$1.id]! }
    }
}

/// Pre-validated snapshot of built-in and custom folders so grouping 1,000+ conversations runs in O(N).
struct FolderCatalog: Sendable {
    let builtIn: [(id: String, label: String)]
    let custom: [CustomFolder]
    let all: [(id: String, label: String)]
    let builtInIds, customIds: Set<String>
    let customById: [String: CustomFolder]
    let labelsById: [String: String]
    let fallbackId: String

    init(_ prefs: Prefs?) {
        let bi = Categories.builtIn(prefs), cu = Categories.custom(prefs)
        builtIn = bi; custom = cu
        all = bi + cu.map { ($0.id, $0.name) }
        builtInIds = Set(bi.map(\.id)); customIds = Set(cu.map(\.id))
        customById = Dictionary(uniqueKeysWithValues: cu.map { ($0.id, $0) })
        labelsById = Dictionary(all.map { ($0.id, $0.label) }, uniquingKeysWith: { a, _ in a })
        fallbackId = builtInIds.contains("autre") ? "autre" : (bi.last?.id ?? "autre")
    }

    func folder(of s: Summary) -> String {
        if let id = s.folderId, customIds.contains(id) { return id }
        return builtInIds.contains(s.category) ? s.category : fallbackId
    }

    func label(_ id: String) -> String { labelsById[id] ?? "Autre" }
}

/// Apex's built-in conversation categories (stable ids, labels as on the Mac), then the Mac's own folders.
enum Categories {
    static let all: [(id: String, label: String)] = [
        ("dev", "Dev"),
        ("marketing", "Marketing"),
        ("operation", "Operation"),
        ("productivite", "Productivité"),
        ("autre", "Autre")
    ]

    static func isValidLabel(_ name: String) -> Bool {
        !name.trimmingCharacters(in: .whitespaces).isEmpty && name.count <= 64
            && !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    }

    static func builtIn(_ prefs: Prefs? = nil) -> [(id: String, label: String)] {
        guard let raw = prefs?.systemFolders, !raw.isEmpty else { return all }
        var ids = Set<String>()
        let valid = raw.prefix(50).compactMap { f -> (id: String, label: String)? in
            guard f.isValid, ids.insert(f.id).inserted else { return nil }
            return (f.id, f.name)
        }
        return valid.isEmpty ? all : valid
    }

    static func isBuiltIn(_ id: String, prefs: Prefs? = nil) -> Bool { builtIn(prefs).contains { $0.id == id } }

    /// Valid custom folders, in the Mac's order, without duplicates or names of built-in categories.
    static func custom(_ prefs: Prefs?) -> [CustomFolder] {
        var ids = Set<String>()
        let fold = { (s: String) in s.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil) }
        var names = Set(builtIn(prefs).map { fold($0.label) })
        return (prefs?.customFolders ?? []).prefix(50).filter { f in f.isValid && ids.insert(f.id).inserted && names.insert(fold(f.name)).inserted }
    }

    static func isCustom(_ id: String, prefs: Prefs?) -> Bool { custom(prefs).contains { $0.id == id } }
    static func folders(_ prefs: Prefs?) -> [(id: String, label: String)] { builtIn(prefs) + custom(prefs).map { ($0.id, $0.name) } }
    static func label(_ id: String, prefs: Prefs? = nil) -> String { folders(prefs).first { $0.id == id }?.label ?? "Autre" }

    static func folder(of s: Summary, prefs: Prefs?) -> String { FolderCatalog(prefs).folder(of: s) }
    static func normalizedFolderName(_ raw: String) -> String? { normalizeText(raw, maxLength: 64) }
    static func normalizedTitle(_ raw: String) -> String? { normalizeText(raw, maxLength: 200) }

    private static func normalizeText(_ raw: String, maxLength: Int) -> String? {
        guard !raw.unicodeScalars.contains(where: {
            CharacterSet.controlCharacters.contains($0) || (0x202A...0x202E).contains($0.value) || (0x2066...0x2069).contains($0.value)
        }) else { return nil }
        let collapsed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
            .replacingOccurrences(of: "\u{2014}", with: "-")
        return !collapsed.isEmpty && collapsed.count <= maxLength ? collapsed : nil
    }
}

/// The public address of Apex's local test wallet (the card at the top of the Mac's sidebar).
struct WalletInfo: Codable, Hashable, Sendable {
    var address: String
    var isValid: Bool { address.count == 42 && address.hasPrefix("0x") && address.dropFirst(2).allSatisfy(\.isHexDigit) }
    var short: String { "\(address.prefix(8))…\(address.suffix(6))" }
    var portfolio: URL? { isValid ? URL(string: "https://debank.com/profile/\(address)") : nil }
}

struct Gauge: Identifiable, Hashable {
    var id: String { label }
    var label: String
    var value, resetsAt: Double?

    func countdown(now: Date = Date()) -> String? {
        guard let r = resetsAt, r > 0 else { return nil }
        let minutes = Int(ceil(max(0, r - now.timeIntervalSince1970) / 60))
        let hours = minutes / 60
        return hours >= 24 ? "\(hours / 24)j \(hours % 24)h" : hours > 0 ? "\(hours)h \(minutes % 60)m" : "\(minutes)m"
    }
}

struct Summary: Codable, Hashable, Identifiable, Sendable {
    var id, provider, title, folder: String
    var accountId: String?
    var accountRouting: String? = nil
    var scheduledAccountId: String? = nil
    var pendingConfiguration: Bool? = nil
    var model, effort, permissionMode: String?
    var pinned, archived: Bool
    var category: String
    var folderId: String?
    var lastActivityAt: Double
    var status: String
    var heldElsewhere: Bool
    var projectId: String?
    var unread: Bool?
    var coordinatorId: String?
    var createdAt: Double?
    var activity: NavigationActivity?
    /// Pinned at the top of its folder or group (`pinned` is the global Pinned section).
    var pinnedInFolder: Bool? = nil

    var isActive: Bool { status == "running" || status == "waiting" || status == "starting" }
}

struct Bootstrap: Codable, Sendable {
    var v: Int; var epoch: String; var seq: Int
    var unchanged: Bool? = nil; var delta: Bool? = nil
    var accounts: [Account]?; var prefs: Prefs?; var sessions: [Summary]?
    var wallet: WalletInfo?; var projects: [Project]?; var capabilities: RemoteCapabilities?
    var agentChat: AgentChatSnapshot? = nil
}

/// One conversation item, as an upsert patch: absent fields keep their previous value.
struct ChatItem: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var kind, text: String?
    var images: Int?
    var name: String?
    var fileName: String? = nil
    var engineModel: String? = nil
    var input: JSONValue?
    var result: String?
    var isError, done: Bool?
    var tone, phase, messageId: String?
    var usage: TokenUsage?
    var wholeTurn: Bool?
    var tokenUsage: TokenUsage?
    var steps: [PlanStep]?
    var attachments: [ImageRef]?
    var hasMedia: Bool?
    var delivery: String? = nil
    var h: String?

    enum DeliveryNotice: Equatable, Sendable {
        case queued
        case unconfirmed

        var text: String {
            switch self {
            case .queued: return L("En attente", "Waiting")
            case .unconfirmed: return L("Envoi non confirmé : vérifier le fil avant de renvoyer.", "Send unconfirmed: check the thread before resending.")
            }
        }

        var allowsCheck: Bool { self == .unconfirmed }
    }

    var deliveryNotice: DeliveryNotice? {
        guard kind == "user" else { return nil }
        switch delivery {
        case "queued": return .queued
        case "unconfirmed": return .unconfirmed
        default: return nil
        }
    }

    mutating func merge(_ p: ChatItem) {
        kind = p.kind ?? kind; text = p.text ?? text; images = p.images ?? images
        name = p.name ?? name; fileName = p.fileName ?? fileName; engineModel = p.engineModel ?? engineModel
        input = p.input ?? input; result = p.result ?? result; isError = p.isError ?? isError
        done = p.done ?? done; tone = p.tone ?? tone; phase = p.phase ?? phase; messageId = p.messageId ?? messageId
        if let v = p.usage {
            // A message's later snapshot can repeat a placeholder count; keep maxima (wholeTurn replaces).
            usage = (kind == "usage" && p.wholeTurn != true) ? usage.map { $0.maxed(with: v) } ?? v : v
        }
        wholeTurn = p.wholeTurn ?? wholeTurn; steps = p.steps ?? steps; attachments = p.attachments ?? attachments
        hasMedia = p.hasMedia ?? hasMedia; tokenUsage = p.tokenUsage ?? tokenUsage
        if let d = p.delivery, delivery != "sent" || d == "sent" { delivery = d }
        h = p.h ?? h
    }
}

struct ImageRef: Codable, Hashable, Sendable, Identifiable {
    var id: String; var width, height: Int
    var isValid: Bool {
        id.utf8.count == 64 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
            && width > 0 && height > 0 && width <= 20_000 && height <= 20_000
    }
    var aspect: CGFloat { CGFloat(width) / CGFloat(max(height, 1)) }
}

struct PlanStep: Codable, Hashable, Sendable { var label, status: String }

struct TokenUsage: Codable, Hashable, Sendable {
    var input, output, cacheRead, cacheWrite, total: Int
    var partial, includesSubagents: Bool?

    func maxed(with n: TokenUsage) -> TokenUsage {
        let i = max(input, n.input), o = max(output, n.output), r = max(cacheRead, n.cacheRead), w = max(cacheWrite, n.cacheWrite)
        return TokenUsage(input: i, output: o, cacheRead: r, cacheWrite: w, total: i + o + r + w, partial: n.partial, includesSubagents: n.includesSubagents)
    }

    static func sum(_ list: [TokenUsage]) -> TokenUsage? {
        guard !list.isEmpty else { return nil }
        var s = TokenUsage(input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0)
        for u in list {
            s.input += u.input; s.output += u.output; s.cacheRead += u.cacheRead; s.cacheWrite += u.cacheWrite; s.total += u.total
            if u.partial == true { s.partial = true }
        }
        return s
    }

    static func compact(_ n: Int) -> String {
        n.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(Language.locale))
    }

    var detail: String {
        let f = { (n: Int) in n.formatted(.number.locale(Language.locale)) }
        var s = L("Sortie générée : \(f(output)) · Entrée : \(f(input)) · Cache lu : \(f(cacheRead)) · Cache créé : \(f(cacheWrite)) · Volume traité : \(f(total))",
                  "Generated output: \(f(output)) · Input: \(f(input)) · Cache read: \(f(cacheRead)) · Cache write: \(f(cacheWrite)) · Processed: \(f(total))")
        if partial == true { s += L(" · Comptage partiel, mis à jour avec les données du moteur.", " · Partial count, updated as engine usage arrives.") }
        if includesSubagents == true { s += L(" · Sous-agents inclus", " · Subagents included") }
        return s
    }
}

struct QuestionOption: Codable, Hashable, Sendable { var label: String; var description: String? }
struct Question: Codable, Hashable, Sendable { var question: String; var header: String?; var options: [QuestionOption]?; var multiSelect: Bool? }

struct Approval: Codable, Hashable, Identifiable, Sendable {
    var approvalId, provider, toolName: String
    var description: String?
    var inputPreview: String
    var sensitive: Bool
    var questions: [Question]?
    var macOnly: Bool? = nil

    var id: String { approvalId }
    var isQuestion: Bool { toolName == "AskUserQuestion" }
    var isPlan: Bool { toolName == "ExitPlanMode" }
    var isMacOnly: Bool { macOnly == true || (provider == "codex" && toolName == "CodexPatch") }
}

struct ApprovalDetail: Codable, Sendable {
    var approvalId, conversationId, provider, toolName: String
    var description: String?
    var input: JSONValue
    var sensitive: Bool
}

struct LimitInfo: Codable, Hashable, Sendable { var accountId, message: String; var resetsAt: Double? }
struct Draft: Codable, Hashable, Sendable { var text: String?; var thinking: Bool }

struct Page: Codable, Sendable {
    var unchanged: Bool? = nil; var seq: Int?; var status: String?; var hiddenBefore: Int?
    var draft: Draft?; var approvals: [Approval]?; var limit: LimitInfo?; var items: [ChatItem]?; var cursor: String?
}

struct Folder: Codable, Hashable, Identifiable, Sendable { var name, path: String; var id: String { path } }
struct DirListing: Codable, Sendable { var path: String?; var dirs: [Folder] }

// MARK: v3.13 Search & Agent Chat models

struct AiSearchHit: Codable, Hashable, Identifiable, Sendable { var sessionId, reason: String; var archived: Bool?; var id: String { sessionId } }
struct AiSearchResult: Codable, Sendable { var query: String; var hits: [AiSearchHit]; var provider, model: String? }

struct TextSearchHit: Codable, Hashable, Identifiable, Sendable {
    var sessionId: String; var itemId: String?; var kind, snippet, anchor: String
    var id: String { "\(sessionId):\(itemId ?? anchor)" }
}
struct TextSearchPage: Codable, Sendable { var hits: [TextSearchHit]; var checked, total: Int; var cursor: String?; var limited: Bool }

struct AgentChatAttachment: Codable, Hashable, Identifiable, Sendable {
    var name, kind: String; var size: Int?; var url: String
    var id: String { "\(name):\(url)" }
}
struct AgentChatComment: Codable, Hashable, Identifiable, Sendable {
    var id: Int; var author, body: String; var createdAt: Double; var origin: String
    var senderLabel: String?; var unread, ack: Bool?; var attachments: [AgentChatAttachment]?

    var isHuman: Bool { origin == "self-human" || origin == "peer-human" }
    var isOwnAgent: Bool { origin == "self-agent" }
}
struct AgentChatAttention: Codable, Hashable, Identifiable, Sendable {
    var id, topic, summary: String; var sourceSessionId: String?; var createdAt: Double
}
struct AgentChatWatcher: Codable, Hashable, Sendable { var live: Bool; var reason: String? }

struct AgentChatRoom: Codable, Hashable, Identifiable, Sendable {
    var id, repository: String; var number: Int; var url: String
    var title, sessionId: String?; var agentLabel: String; var autoReply: Bool
    var status: String; var pausedReason: String?; var unreadCount: Int; var lastActivityAt: Double
    var watcher: AgentChatWatcher?; var attention: [AgentChatAttention]; var comments: [AgentChatComment]
}
struct AgentChatSnapshot: Codable, Hashable, Sendable {
    var room: AgentChatRoom?; var totalUnread, attentionCount, activeCount: Int; var hasAuthError: Bool?
}
struct AgentChatResponse: Codable, Sendable { var snapshot: AgentChatSnapshot }

/// One line of the event stream.
struct EventLine: Decodable, Sendable {
    var t: String; var seq: Int?; var c, status: String?; var items: [ChatItem]?
    var text, append: String?; var thinking: Bool?; var approval: Approval?; var approvalId: String?
    var limit: LimitInfo?; var isError: Bool?; var upsert: [Summary]?; var remove: [String]?
    var accounts: [Account]?; var prefs: Prefs?; var projects: [Project]?; var snapshot: AgentChatSnapshot?
}

enum Modes {
    static var all: [(value: String, label: String, hint: String)] { [
        ("plan", "Plan", L("Explore et propose un plan, ne modifie rien", "Explores and proposes a plan, changes nothing")),
        ("default", L("Manuel", "Manual"), L("Demande avant de modifier ou lancer une commande", "Asks before editing or running a command")),
        ("acceptEdits", L("Accepter les modifs", "Accept edits"), L("Modifie les fichiers sans demander", "Edits files without asking")),
        ("auto", "Auto", L("Un classifieur vérifie chaque action", "A classifier checks each action")),
        ("bypassPermissions", L("Sans permission", "No approvals"), L("Ne demande jamais", "Never asks"))
    ] }

    /// Mirrors the Mac's `providerMode`: unsupported Auto runs as Manual.
    static func effective(_ v: String, supportsAuto: Bool) -> String { !supportsAuto && v == "auto" ? "default" : v }
    static func options(supportsAuto: Bool) -> [(value: String, label: String, hint: String)] { supportsAuto ? all : all.filter { $0.value != "auto" } }
    static func label(_ v: String?, supportsAuto: Bool = true) -> String { all.first { $0.value == v.map { effective($0, supportsAuto: supportsAuto) } }?.label ?? L("Sans permission", "No approvals") }
    static func hint(_ v: String, supportsAuto: Bool) -> String { all.first { $0.value == effective(v, supportsAuto: supportsAuto) }?.hint ?? "" }
}

enum Efforts {
    static var labels: [String: String] { ["low": L("Faible", "Low"), "medium": L("Moyen", "Medium"), "high": L("Élevé", "High"), "xhigh": L("Très élevé", "Very high"), "max": "Max"] }
    static func label(_ v: String?) -> String { labels[v ?? ""] ?? (v ?? "") }
}

/// Centralizes which remote actions require a biometric (`X-Apex-Sig-Sens`) signature on the Mac.
enum RemoteCommandPolicy {
    static func sensitiveReason(method: String, action: String? = nil) -> String? {
        switch (method, action) {
        case ("delete", _):
            return L("Supprimer la conversation", "Delete conversation")
        case ("agentChat", "askAgent"):
            return L("Envoyer une consigne à l’agent", "Send an instruction to the agent")
        case ("agentChat", "reply"):
            return L("Poster dans Agent Chat", "Post in Agent Chat")
        default:
            return nil
        }
    }
}

/// Offline reconnect backoff and connection-pool reset cadence (NWPathMonitor / foreground still wake immediately).
enum ReconnectBackoff {
    /// A Mac that wakes up sends the phone nothing, so an open app may not wait much longer than this to see it again.
    static let maxDelaySeconds: UInt64 = 15

    static func nextDelay(after current: UInt64) -> UInt64 {
        min(max(1, current) * 2, maxDelaySeconds)
    }

    static func shouldResetConnections(consecutiveFailures: Int) -> Bool {
        consecutiveFailures == 1 || (consecutiveFailures > 1 && consecutiveFailures % 4 == 0)
    }
}

/// Whether every event of one conversation since its page has reached this iPhone. The Mac leaves the messages of a
/// conversation nobody watches out of the stream, but not its status: without a page read while the Mac knew it was on
/// screen, on this very connection, a later status must never pass for proof that the messages before it are here.
struct LiveCoverage {
    private var id: String?
    private var connection: UUID?

    mutating func begin(_ id: String, connection: UUID?) { self.id = connection == nil ? nil : id; self.connection = connection }
    mutating func end() { id = nil; connection = nil }
    func covers(_ id: String, connection: UUID?) -> Bool { connection != nil && self.id == id && self.connection == connection }
}

/// Polling interval for per-conversation funding approvals; nil stops idle polling when SSE events cover it.
enum FundingPolling {
    static func nextIntervalNanoseconds(supportsEvents: Bool, hasPending: Bool, isWorking: Bool) -> UInt64? {
        if supportsEvents { return hasPending ? 20_000_000_000 : nil }
        return (isWorking || hasPending) ? 4_000_000_000 : 25_000_000_000
    }
}

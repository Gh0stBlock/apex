// Resolve the account/model/effort as one valid choice, including Claude's server-supported aliases.
import Foundation

struct NewDraft: Codable, Equatable, Sendable {
    var accountId: String?
    /// "manual" pins `accountId`; otherwise Claude and Google start in "auto" (Apex's default).
    var accountRouting: String? = nil
    var model: String?
    var effort: String?
    var mode = "bypassPermissions"
    var folder: String?
    var category: String?
    var projectId: String?
}

enum DraftChoices {
    static func account(_ accounts: [Account], preferred: String?) -> Account? {
        let eligible = accounts.filter(\.loggedIn)
        return eligible.first { $0.id == preferred } ?? eligible.first { $0.isClaude } ?? eligible.first
    }

    static func model(_ account: Account, preferred: String?, globalDefault: String?) -> String? {
        func supported(_ value: String) -> Bool {
            account.models.contains { $0.value == value } || (account.isClaude && (value == "default" || value == globalDefault))
        }
        if let preferred, supported(preferred) { return preferred }
        if let model = account.defaultModel, supported(model) { return model }
        return account.models.first?.value ?? (account.isClaude ? (globalDefault ?? "default") : nil)
    }

    static func efforts(_ account: Account, model: String?) -> [String] {
        let listed = account.models.first { $0.value == model }?.efforts ?? []
        return listed.isEmpty ? ["low", "medium", "high", "xhigh", "max"] : listed
    }

    static func effort(_ account: Account, model: String?, preferred: String?) -> String {
        let option = account.models.first { $0.value == model }
        let allowed = efforts(account, model: model)
        for value in [preferred, option?.defaultEffort, account.defaultEffort, "xhigh", "high"] {
            if let value, allowed.contains(value) { return value }
        }
        return allowed[0]
    }

    static func defaultMode(_ account: Account?, prefs: Prefs?) -> String {
        let mode = account?.isAntigravity == true ? (prefs?.antigravityDefaultMode ?? prefs?.defaultMode) : prefs?.defaultMode
        return Modes.effective(mode ?? "bypassPermissions", supportsAuto: account?.supportsAutoMode ?? true)
    }

    static func defaults(accounts: [Account], prefs: Prefs?, keeping draft: NewDraft) -> NewDraft {
        var draft = draft
        let account = account(accounts, preferred: prefs?.defaultAccountId)
        draft.accountId = account?.id
        draft.accountRouting = nil
        if let account {
            draft.model = model(account, preferred: account.isClaude ? prefs?.defaultModel : account.defaultModel, globalDefault: prefs?.defaultModel)
            draft.effort = effort(account, model: draft.model, preferred: account.isClaude ? prefs?.defaultEffort : account.defaultEffort)
        } else { draft.model = nil; draft.effort = nil }
        draft.mode = defaultMode(account, prefs: prefs)
        if draft.folder == nil { draft.folder = prefs?.recentFolders.first }
        return draft
    }
}

// Model names with their actual version, as on the Mac: an alias never hides which model answers
// ("sonnet" → "Sonnet 5.5", "default" → "Account default · Opus 5.5"), and pinned versions that a
// newer alias of the same family supersedes are listed apart, under previous versions.

enum ModelNames {
    struct Row: Hashable {
        let value: String
        let label: String
        let detail: String?
    }

    /// "claude-opus-5-5" → "Opus 5.5", "claude-fable-5-1[1m]" → "Fable 5.1 (1M)", "claude-haiku-4-5-20251001" → "Haiku 4.5".
    static func pretty(_ id: String) -> String {
        let oneM = id.lowercased().hasSuffix("[1m]")
        var s = oneM ? String(id.dropLast(4)) : id
        if s.lowercased().hasPrefix("claude-") { s = String(s.dropFirst(7)) }
        let parts = s.split(separator: "-").map(String.init).filter { !($0.count == 8 && $0.allSatisfy(\.isASCIIDigit)) }
        let digits = { (p: String) in !p.isEmpty && p.allSatisfy(\.isASCIIDigit) }
        let name = parts.filter { !digits($0) }.map { $0.prefix(1).uppercased() + $0.dropFirst() }
        let version = parts.filter(digits).joined(separator: ".")
        return name.joined(separator: " ") + (version.isEmpty ? "" : " " + version) + (oneM ? " (1M)" : "")
    }

    /// The Claude version behind a choice; nil when the Mac did not resolve an alias (older Apex).
    static func claudeName(_ m: ModelOption) -> String? {
        if m.value.lowercased().hasPrefix("claude-") { return pretty(m.value) }
        guard let resolved = m.resolvedModel, resolved.lowercased().hasPrefix("claude-") else { return nil }
        let oneM = m.value.lowercased().hasSuffix("[1m]") && !resolved.lowercased().hasSuffix("[1m]")
        return pretty(resolved) + (oneM ? " (1M)" : "")
    }

    /// A list row: the version for Claude accounts, the provider's own label otherwise.
    static func label(_ m: ModelOption, claude: Bool) -> String {
        let name = claude ? claudeName(m) : nil
        let accountDefault = L("Par défaut du compte", "Account default")
        if m.value == "default" { return name.map { accountDefault + " · " + $0 } ?? accountDefault }
        return name ?? m.label.replacingOccurrences(of: " (recommended)", with: "")
    }

    /// The composer's short label for the conversation's model.
    static func label(_ value: String?, account: Account?) -> String {
        guard let value else { return L("Modèle", "Model") }
        let claude = account?.isClaude ?? false
        if let m = account?.models.first(where: { $0.value == value }) {
            if value == "default", claude, let name = claudeName(m) { return L("Défaut", "Default") + " · " + name }
            return label(m, claude: claude)
        }
        if value == "default" { return L("Par défaut du compte", "Account default") }
        return claude || value.lowercased().hasPrefix("claude-") ? pretty(value) : value
    }

    private static func base(_ id: String) -> String { id.lowercased().hasSuffix("[1m]") ? String(id.dropLast(4)) : id }
    private static func family(_ id: String) -> String { pretty(base(id)).split(separator: " ").first.map(String.init) ?? "" }

    /// Pinned ids superseded by an alias of the same family ("claude-fable-5-1" next to "fable" → Fable 5.2).
    static func previous(_ models: [ModelOption]) -> Set<String> {
        var latest: [String: String] = [:]
        for m in models where m.value != "default" && !m.value.lowercased().hasPrefix("claude-") {
            if let r = m.resolvedModel, r.lowercased().hasPrefix("claude-") { latest[family(r)] = base(r) }
        }
        return Set(models.filter { m in
            guard m.value.lowercased().hasPrefix("claude-"), let current = latest[family(m.value)] else { return false }
            return current != base(m.value)
        }.map(\.value))
    }

    /// The picker: the conversation's own model and the Mac's default first when the list lacks them,
    /// then the current models, then the previous versions. An alias that resolves exactly to the
    /// Mac's default would only repeat that entry, so it is left out.
    static func rows(_ account: Account, current: String?, globalDefault: String?) -> (main: [Row], previous: [Row]) {
        let claude = account.isClaude
        let old = claude ? previous(account.models) : []
        let repeated = claude ? account.models.first { m in
            m.value != "default" && m.value != current && !m.value.lowercased().hasPrefix("claude-") && m.resolvedModel.map(base) == globalDefault
        }?.value : nil
        var main: [Row] = []
        var older: [Row] = []
        if claude, let d = globalDefault, d != "default", !account.models.contains(where: { $0.value == d }) {
            main.append(Row(value: d, label: pretty(d), detail: L("Défaut d’Apex", "Apex default")))
        }
        if claude, let c = current, c != globalDefault, !account.models.contains(where: { $0.value == c }) {
            main.insert(Row(value: c, label: label(c, account: account), detail: L("Modèle actuel de la conversation", "Current conversation model")), at: 0)
        }
        for m in account.models where m.value != repeated {
            let row = Row(value: m.value, label: label(m, claude: claude), detail: m.description)
            if old.contains(m.value) { older.append(row) } else { main.append(row) }
        }
        return (main, older)
    }
}

private extension Character {
    var isASCIIDigit: Bool { isASCII && isNumber }
}

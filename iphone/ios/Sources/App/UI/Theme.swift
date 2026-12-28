// Visual language: Apex's own palette (warm paper in light, warm charcoal in dark, Claude orange),
// serif answers, compact system UI around them, plus shared UI surfaces and helpers.

import AVFoundation
import SwiftUI
import UIKit

extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: dark) : UIColor(hex: light) })
    }

    init(hex: String) {
        var v: UInt64 = 0
        Scanner(string: hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))).scanHexInt64(&v)
        self.init(uiColor: UIColor(hex: UInt32(v & 0xFFFFFF)))
    }
}

extension UIColor {
    convenience init(hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

enum Theme {
    static let bg = Color(light: 0xFAF9F5, dark: 0x262624)
    static let sidebar = Color(light: 0xF3F1EA, dark: 0x1F1E1D)
    static let panel = Color(light: 0xFFFFFF, dark: 0x30302E)
    static let bubble = Color(light: 0xF0EEE6, dark: 0x383835)
    static let text = Color(light: 0x1F1E1D, dark: 0xECEBE6)
    static let muted = Color(light: 0x73726C, dark: 0xA6A39A)
    static let faint = Color(light: 0xA3A29C, dark: 0x75736C)
    static let border = Color(light: 0xE6E3D9, dark: 0x3A3936)
    static let borderStrong = Color(light: 0xD6D2C4, dark: 0x4A4945)
    static let accent = Color(light: 0xD97757, dark: 0xD97757)
    static let code = Color(light: 0xF3F1EA, dark: 0x1C1C1A)
    static let codePill = Color(light: 0xECE9E0, dark: 0x353532)
    static let tableHeader = Color(light: 0xF1EFE7, dark: 0x2F2F2C)
    static let info = Color(light: 0x3B6FD4, dark: 0x6F9CF0)
    static let tip = Color(light: 0x3A9A6E, dark: 0x57B88B)
    static let important = Color(light: 0x8250DF, dark: 0xA982E0)
    static let danger = Color(light: 0xB5432A, dark: 0xE0805F)
    static let warn = Color(light: 0xA8701A, dark: 0xD9A548)
    static let ok = Color(light: 0x5C7A2E, dark: 0x9CBF6A)
    // Conversation list legibility (WCAG AA on `sidebar` and on `selection`, light and dark):
    // secondary text 5.8:1 / 8.1:1, accent links 5.6:1 / 6.7:1.
    static let sidebarSecondary = Color(light: 0x5F5E58, dark: 0xB8B5AC)
    static let selection = Color(light: 0xE3DED0, dark: 0x403E3A)
    static let accentText = Color(light: 0x9E4524, dark: 0xE38F70)
    static let serif = Font.system(.body, design: .serif)
}

// MARK: Shared UI helpers & surfaces

struct PresentedImage: Identifiable {
    let id = UUID()
    let image: UIImage
}

struct HandoverPrompt {
    let account: Account
    let auto: Bool

    var message: String {
        let providerTitle = account.provider == "antigravity" ? "Google" : "Claude"
        let target = auto
            ? L("\(providerTitle) (compte choisi par Apex)", "\(providerTitle) (account picked by Apex)")
            : "\(account.label) (\(account.providerName))"
        return L("La suite passera sur \(target). Le contexte visible de la conversation lui sera transmis.",
                 "The conversation will continue on \(target). The visible context of the conversation is handed over.")
    }
}

extension Binding where Value == Bool {
    static func isPresent<T>(_ item: Binding<T?>) -> Binding<Bool> {
        Binding(get: { item.wrappedValue != nil }, set: { if !$0 { item.wrappedValue = nil } })
    }
}

extension UIPasteboard {
    @MainActor static func copyLocal(_ text: String) {
        general.setItems([[typeAutomatic: text]], options: [.localOnly: true])
        Haptics.light()
    }
}

extension URL {
    static func https(_ raw: String) -> URL? {
        guard let url = URL(string: raw), url.scheme?.lowercased() == "https" else { return nil }
        return url
    }
}

extension AudioSessionOwnership {
    static func activate(_ owner: UUID, category: AVAudioSession.Category? = nil, mode: AVAudioSession.Mode = .default, options: AVAudioSession.CategoryOptions = []) throws {
        let session = AVAudioSession.sharedInstance()
        claim(owner)
        if let category { try session.setCategory(category, mode: mode, options: options) }
        try session.setActive(true)
    }

    static func deactivate(_ owner: UUID) {
        if release(owner) { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    }
}

extension View {
    func cardSurface(fill: Color = Theme.panel, stroke: Color? = Theme.border, radius: CGFloat = 14, lineWidth: CGFloat = 1) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return background(fill, in: shape)
            .overlay { if let stroke { shape.stroke(stroke, lineWidth: lineWidth) } }
    }

    func capsuleSurface(fill: Color = Theme.panel, stroke: Color? = Theme.border, lineWidth: CGFloat = 0.75) -> some View {
        background(fill, in: Capsule())
            .overlay { if let stroke { Capsule().stroke(stroke, lineWidth: lineWidth) } }
    }

    func dropHighlight(_ active: Bool) -> some View {
        background {
            if active {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Theme.accent.opacity(0.14))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.accent, lineWidth: 2))
            }
        }
    }

    func plainListRow(insets: EdgeInsets? = nil) -> some View {
        listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(insets)
    }

    func drawerListStyle(refresh: @escaping () async -> Void) -> some View {
        listStyle(.plain)
            .scrollDismissesKeyboard(.interactively)
            .contentMargins(.top, 0, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .environment(\.defaultMinListRowHeight, 8)
            .refreshable { await refresh() }
    }

    func handoverAlert(target: Binding<HandoverPrompt?>, onConfirm: @escaping (HandoverPrompt) -> Void) -> some View {
        alert(L("Changer de moteur ?", "Switch engine?"), isPresented: .isPresent(target)) {
            Button(L("Annuler", "Cancel"), role: .cancel) { target.wrappedValue = nil }
            Button(L("Continuer", "Continue")) {
                if let prompt = target.wrappedValue { onConfirm(prompt) }
                target.wrappedValue = nil
            }
        } message: { Text(target.wrappedValue?.message ?? "") }
    }
}

struct CheckmarkRow: View {
    let title: String
    var detail: String? = nil
    let selected: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                    if let detail, !detail.isEmpty { Text(detail).font(.caption).foregroundStyle(Theme.muted).lineLimit(2) }
                }
                Spacer(minLength: 8)
                if selected { Image(systemName: "checkmark").font(.footnote.weight(.semibold)).foregroundStyle(Theme.accent) }
            }
            .padding(.vertical, 1)
            .contentShape(Rectangle())
        }
    }
}

/// Short titles and summaries for tool steps (French or English, as the app).
enum Tools {
    private static func isTitleTool(_ name: String) -> Bool {
        name == "set_conversation_title" || name == "mcp__relais_browser__set_conversation_title"
    }

    static func title(_ name: String) -> String {
        if isTitleTool(name) { return L("Titre", "Title") }
        if name.hasPrefix("mcp__") {
            let parts = name.replacingOccurrences(of: "mcp__claude_ai_", with: "").replacingOccurrences(of: "mcp__", with: "").components(separatedBy: "__")
            return parts.count == 2 ? "\(parts[0]) · \(parts[1].replacingOccurrences(of: "_", with: " "))" : name
        }
        switch name {
        case "Bash": return L("Commande", "Command")
        case "Read": return L("Lecture", "Read")
        case "Write": return L("Écriture", "Write")
        case "Edit", "MultiEdit": return L("Modification", "Edit")
        case "Grep", "Glob": return L("Recherche", "Search")
        case "WebFetch", "WebSearch": return "Web"
        case "Task", "Agent": return L("Sous-agent", "Subagent")
        case "TodoWrite": return L("Liste de tâches", "Task list")
        case "AskUserQuestion": return L("Question", "Question")
        case "ExitPlanMode": return "Plan"
        case "CodexPatch": return L("Modification de fichiers (Codex)", "File changes (Codex)")
        default: return name
        }
    }

    static func symbol(_ name: String) -> String {
        switch name {
        case "Bash": return "terminal"
        case "Read": return "doc.text"
        case "Write", "Edit", "MultiEdit", "CodexPatch": return "pencil"
        case "Grep", "Glob": return "magnifyingglass"
        case "WebFetch", "WebSearch": return "globe"
        case "Task", "Agent": return "person.2"
        case "TodoWrite": return "checklist"
        case _ where isTitleTool(name): return "character.cursor.ibeam"
        default: return name.hasPrefix("mcp__") ? "puzzlepiece.extension" : "wrench.and.screwdriver"
        }
    }

    /// One line describing a tool call: the command, the file, the pattern...
    static func detail(_ item: ChatItem) -> String {
        if let fileName = item.fileName, item.input?["command"]?.string == nil { return fileName }
        guard let input = item.input else { return "" }
        if isTitleTool(item.name ?? "") { return input["title"]?.string ?? "" }
        for key in ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt"] {
            if let s = input[key]?.string, !s.isEmpty {
                let line = s.split(separator: "\n").first.map(String.init) ?? s
                return (key == "file_path" || key == "path") ? (line as NSString).lastPathComponent : line
            }
        }
        return ""
    }

    /// "3 commandes, 2 fichiers lus" for a run of steps.
    static func summary(_ items: [ChatItem]) -> String {
        var counts = (cmd: 0, read: 0, edit: 0, search: 0, other: 0, thought: 0)
        for i in items {
            if i.kind == "thinking" { counts.thought += 1; continue }
            switch i.name ?? "" {
            case "Bash": counts.cmd += 1
            case "Read": counts.read += 1
            case "Write", "Edit", "MultiEdit": counts.edit += 1
            case "Grep", "Glob", "WebSearch", "WebFetch": counts.search += 1
            default: counts.other += 1
            }
        }
        let entries: [(Int, String, String)] = [
            (counts.cmd, L("commande", "command"), L("commandes", "commands")),
            (counts.read, L("fichier lu", "file read"), L("fichiers lus", "files read")),
            (counts.edit, L("modification", "edit"), L("modifications", "edits")),
            (counts.search, L("recherche", "search"), L("recherches", "searches")),
            (counts.other, "action", "actions")
        ]
        let parts = entries.compactMap { $0.0 > 0 ? "\($0.0) \($0.0 > 1 ? $0.2 : $0.1)" : nil }
        return parts.isEmpty ? (counts.thought > 0 ? L("Réflexion", "Reasoning") : L("Étapes", "Steps")) : parts.joined(separator: ", ")
    }
}

extension Date {
    private static func makeFormatter(_ locale: String, template: String? = nil) -> DateFormatter {
        let f = DateFormatter()
        f.locale = Locale(identifier: locale)
        if let template { f.setLocalizedDateFormatFromTemplate(template) } else { f.dateStyle = .none; f.timeStyle = .short }
        return f
    }

    private static let timeFmtFR = makeFormatter("fr_FR"), timeFmtEN = makeFormatter("en_US")
    private static let dayFmtFR = makeFormatter("fr_FR", template: "dMMM"), dayFmtEN = makeFormatter("en_US", template: "dMMM")

    var relative: String { relative(to: Date()) }

    func relative(to now: Date) -> String {
        let s = now.timeIntervalSince(self)
        if s < 60 { return L("à l’instant", "just now") }
        if s < 3600 { return L("il y a \(Int(s / 60)) min", "\(Int(s / 60)) min ago") }
        let cal = Calendar.current
        if cal.isDate(self, inSameDayAs: now) { return (Language.isEnglish ? Self.timeFmtEN : Self.timeFmtFR).string(from: self) }
        if let y = cal.date(byAdding: .day, value: -1, to: now), cal.isDate(self, inSameDayAs: y) { return L("hier", "yesterday") }
        return (Language.isEnglish ? Self.dayFmtEN : Self.dayFmtFR).string(from: self)
    }

    /// "14:05" today, else "ven. 17 14:05" (the Mac's `clockTime`).
    var clockTime: String {
        Calendar.current.isDateInToday(self)
            ? formatted(date: .omitted, time: .shortened)
            : formatted(.dateTime.weekday(.abbreviated).day().hour().minute())
    }
}

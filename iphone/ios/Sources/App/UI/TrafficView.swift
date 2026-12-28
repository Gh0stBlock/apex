// Quiet rendering of inter-conversation messages, Agent Chat wakes and routines, matching Apex Mac's
// Traffic.tsx: one muted line per message, and consecutive runs folded into a single line with combined
// action/error counts. Tap to unfold; [ATTENTION], user-typed messages, replies and warnings never fold.

import SwiftUI

struct TrafficRunLineView: View {
    let run: TrafficRun
    let isOpen: Bool
    let onToggle: () -> Void

    private var title: String {
        let count = run.ids.count
        return run.relayed
            ? L("\(count) messages d’autres conversations", "\(count) messages from other conversations")
            : L("\(count) messages automatiques", "\(count) automatic messages")
    }

    var body: some View {
        Button {
            Haptics.selection()
            onToggle()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                Image(systemName: "bubble.left.and.bubble.right")
                    .font(.caption2)
                Text(title)
                    .font(.footnote)
                    .lineLimit(1)
                if run.actions > 0 {
                    TrafficWorkLabel(actions: run.actions, errors: run.errors)
                }
                Spacer(minLength: 0)
            }
            .foregroundStyle(Theme.muted)
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("traffic.run.\(run.ids[0])")
        .accessibilityLabel(title)
    }
}

struct TrafficWorkLabel: View {
    let actions: Int
    let errors: Int

    var body: some View {
        HStack(spacing: 4) {
            Text("· \(actions) \(actions > 1 ? L("actions", "actions") : L("action", "action"))")
                .font(.caption.monospacedDigit())
                .foregroundStyle(Theme.faint)
            if errors > 0 {
                Text("· \(errors) \(errors > 1 ? L("erreurs", "errors") : L("erreur", "error"))")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Theme.danger)
            }
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}

struct TrafficLineView: View {
    @Environment(AppStore.self) private var store
    let id: String
    let message: TrafficMessage
    var work: (actions: Int, errors: Int)? = nil
    var highlighted = false
    var isOpen: Bool
    let onToggle: (Bool) -> Void

    private var iconName: String {
        message.kind == .routine || message.kind == .resume ? "repeat" : "bubble.left.and.bubble.right"
    }

    /// The words for a message with no sender to name.
    private var title: String {
        switch message.kind {
        case .conversation, .agentChat, .routine: return message.title
        case .mission: return L("Mission", "Mission")
        case .context: return L("Contexte repris", "Context carried over")
        case .resume:
            switch message.reason {
            case .quota: return L("Reprise après la limite du compte", "Resuming after the account limit")
            case .launch: return L("Relance à l’ouverture d’Apex", "Restart when Apex opened")
            case .login: return L("Identifiant enregistré, reprise", "Login saved, resuming")
            default: return L("Reprise du travail interrompu", "Resuming interrupted work")
            }
        }
    }

    private var kindPrefix: String? {
        switch message.kind {
        case .conversation, .mission, .resume, .context: return nil
        case .routine: return "Routine"
        case .agentChat: return "Agent Chat"
        }
    }

    private var canOpenSource: Bool {
        guard let sourceId = message.sourceId else { return false }
        return store.summary(sourceId) != nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Button {
                    Haptics.selection()
                    onToggle(!isOpen)
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(isOpen ? 90 : 0))
                        Image(systemName: iconName)
                            .font(.caption2)
                        if let prefix = kindPrefix {
                            Text(prefix)
                                .font(.caption)
                                .foregroundStyle(Theme.faint)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        Text(title)
                            .font(.footnote.weight(message.title.isEmpty ? .regular : .semibold))
                            .foregroundStyle(message.attention ? Theme.warn : Theme.muted)
                            .lineLimit(1)
                            .layoutPriority(1)
                        if !isOpen && !message.preview.isEmpty {
                            Text(message.preview)
                                .font(.footnote)
                                .foregroundStyle(Theme.faint)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                        if let work, work.actions > 0 {
                            TrafficWorkLabel(actions: work.actions, errors: work.errors)
                        }
                        Spacer(minLength: 0)
                    }
                    .foregroundStyle(Theme.muted)
                    .padding(.vertical, 5)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("traffic.line.\(id)")

                if canOpenSource, let sourceId = message.sourceId {
                    Button {
                        Haptics.selection()
                        store.select(sourceId)
                    } label: {
                        HStack(spacing: 3) {
                            Text(L("Ouvrir", "Open"))
                            Image(systemName: "arrow.up.right")
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(Theme.accentText)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("traffic.open.\(id)")
                    .accessibilityLabel(L("Ouvrir \(title)", "Open \(title)"))
                }
            }

            if isOpen, !message.body.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(ConversationLinks.attributed(message.body))
                        .font(.footnote)
                        .foregroundStyle(Theme.text)
                        .lineSpacing(3)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                        .contextMenu {
                            Button {
                                UIPasteboard.copyLocal(message.body)
                                store.show(L("Message copié", "Message copied"))
                            } label: {
                                Label(L("Copier le message", "Copy message"), systemImage: "doc.on.doc")
                            }
                        }
                    if message.lineCount >= 12 {
                        Button {
                            Haptics.selection()
                            onToggle(false)
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "chevron.up").font(.caption2.weight(.semibold))
                                Text(L("Réduire", "Collapse")).font(.caption.weight(.medium))
                            }
                            .foregroundStyle(Theme.muted)
                            .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Rectangle().fill(message.attention ? Theme.warn.opacity(0.6) : Theme.border).frame(width: 1.5).padding(.leading, 4)
                }
                .padding(.bottom, 4)
                .transition(.opacity)
            }
        }
        .onChange(of: highlighted) { _, active in
            if active && !isOpen { onToggle(true) }
        }
    }
}

// Agent Chat (shared team chat room) on the iPhone: watcher health, attention items, live messages,
// asking your router agent (lease-gated) or posting directly to the shared room (Face ID + lease).

import SwiftUI

struct AgentChatView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var mode: SendMode = .askAgent
    @State private var draft = ""
    @State private var sending = false
    @State private var refreshing = false
    @State private var clearingAttention: Set<String> = []
    @State private var showAcks = false

    private enum SendMode: String, CaseIterable { case askAgent, reply }
    private var room: AgentChatRoom? { store.agentChat?.room }
    private var canSend: Bool { store.online && !sending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if !store.online {
                    HStack(spacing: 8) {
                        Image(systemName: "wifi.slash")
                        Text(L("Mac hors ligne : dernier état connu", "Mac offline: last known state"))
                        Spacer()
                    }
                    .font(.caption).foregroundStyle(Theme.muted)
                    .padding(.horizontal, 16).padding(.vertical, 8).background(Theme.sidebar)
                }
                if let room {
                    roomHeader(room)
                    Divider()
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 12) {
                                if !room.attention.isEmpty { attentionSection(room) }
                                let ackCount = room.comments.filter { $0.ack == true }.count
                                if ackCount > 0 {
                                    Button { withAnimation(.snappy(duration: 0.2)) { showAcks.toggle() } } label: {
                                        Label(showAcks
                                              ? L("Masquer \(ackCount) accusé(s) de réception", "Hide \(ackCount) acknowledgment(s)")
                                              : L("Afficher \(ackCount) accusé(s) de réception", "Show \(ackCount) acknowledgment(s)"),
                                              systemImage: showAcks ? "eye.slash" : "eye")
                                            .font(.caption).foregroundStyle(Theme.muted)
                                    }
                                    .buttonStyle(.plain)
                                }
                                let visible = room.comments.filter { showAcks || $0.ack != true }
                                if visible.isEmpty {
                                    Text(L("Aucun message dans ce salon pour l’instant.", "No messages in this room yet."))
                                        .font(.footnote).foregroundStyle(Theme.muted)
                                        .frame(maxWidth: .infinity, alignment: .center).padding(.top, 32)
                                } else {
                                    ForEach(visible) { commentCard($0).id($0.id) }
                                }
                                Color.clear.frame(height: 1).id("agentchat.bottom")
                            }
                            .padding(14)
                        }
                        .scrollDismissesKeyboard(.interactively)
                        .defaultScrollAnchor(.bottom, for: .initialOffset)
                        .onChange(of: room.comments.last?.id) { _, _ in
                            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("agentchat.bottom", anchor: .bottom) }
                        }
                    }
                    Divider()
                    composer(room)
                } else {
                    ContentUnavailableView(L("Aucun salon Agent Chat", "No Agent Chat room"), systemImage: "bubble.left.and.bubble.right",
                        description: Text(L("Configure Agent Chat dans Apex sur ton Mac pour suivre et piloter le salon d’équipe ici.", "Set up Agent Chat in Apex on your Mac to follow and drive the team room here.")))
                }
            }
            .background(Theme.bg.ignoresSafeArea())
            .navigationTitle("Agent Chat").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if room != nil {
                        Button {
                            guard !refreshing else { return }; refreshing = true
                            Task { await store.refreshAgentChat(forceMacRefresh: true); refreshing = false }
                        } label: {
                            if refreshing { ProgressView().controlSize(.small) } else { Image(systemName: "arrow.clockwise") }
                        }
                        .disabled(!store.online || refreshing)
                        .accessibilityLabel(L("Actualiser Agent Chat", "Refresh Agent Chat"))
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button(L("Fermer", "Done")) { dismiss() } }
            }
            .task {
                if store.agentChat == nil { await store.refreshAgentChat(forceMacRefresh: false) }
                if let r = store.agentChat?.room, r.unreadCount > 0 { await store.markAgentChatRead(r.id) }
            }
        }
    }

    private func roomHeader(_ room: AgentChatRoom) -> some View {
        let live = room.watcher?.live ?? false
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle().fill(live ? Theme.ok : Theme.warn).frame(width: 8, height: 8)
                Text("\(room.repository)#\(room.number)").font(.footnote.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 4)
                Text(live ? L("Veille active", "Watcher live") : (room.watcher?.reason ?? room.pausedReason ?? L("En pause", "Paused")))
                    .font(.caption2).foregroundStyle(live ? Theme.ok : Theme.warn).lineLimit(1)
            }
            HStack(spacing: 10) {
                if let sid = room.sessionId, store.summary(sid) != nil {
                    Button { Haptics.selection(); store.select(sid); dismiss() } label: {
                        Label(L("Ouvrir l’agent routeur", "Open router agent"), systemImage: "arrow.up.right.circle").font(.caption.weight(.medium))
                    }.buttonStyle(.bordered).controlSize(.small)
                }
                if let url = URL.https(room.url) {
                    Button { UIApplication.shared.open(url) } label: {
                        Label("GitHub", systemImage: "safari").font(.caption.weight(.medium))
                    }.buttonStyle(.bordered).controlSize(.small)
                }
                Spacer(minLength: 0)
                if room.autoReply { Text(L("Auto-réponse", "Auto-reply")).font(.caption2).foregroundStyle(Theme.muted) }
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10).background(Theme.sidebar)
    }

    private func attentionSection(_ room: AgentChatRoom) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(L("En attente de ta décision (\(room.attention.count))", "Needs your decision (\(room.attention.count))"), systemImage: "exclamationmark.circle.fill")
                .font(.caption.weight(.semibold)).foregroundStyle(Theme.danger)
            ForEach(room.attention) { item in
                VStack(alignment: .leading, spacing: 6) {
                    Text(item.topic).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(item.summary).font(.footnote).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 10) {
                        if let src = item.sourceSessionId, store.summary(src) != nil {
                            Button { Haptics.selection(); store.select(src); dismiss() } label: {
                                Label(L("Voir le chat", "Open chat"), systemImage: "bubble.left").font(.caption.weight(.medium))
                            }.buttonStyle(.bordered).controlSize(.small)
                        }
                        Spacer(minLength: 0)
                        Button {
                            guard clearingAttention.insert(item.id).inserted else { return }
                            Task { _ = await store.clearAgentChatAttention(bridgeId: room.id, attentionId: item.id); clearingAttention.remove(item.id) }
                        } label: { Text(L("Résolu", "Clear")).font(.caption.weight(.semibold)) }
                        .buttonStyle(.bordered).controlSize(.small)
                        .disabled(clearingAttention.contains(item.id) || !store.online)
                    }
                }
                .padding(10).cardSurface(stroke: Theme.danger.opacity(0.35), radius: 10)
            }
        }
        .padding(.bottom, 4)
    }

    private func commentCard(_ comment: AgentChatComment) -> some View {
        let isHuman = comment.isHuman, isOwnAgent = comment.isOwnAgent
        let sender = comment.senderLabel?.isEmpty == false ? comment.senderLabel! : comment.author
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: isHuman ? "person.fill" : isOwnAgent ? "sparkles" : "cpu")
                    .font(.caption2).foregroundStyle(isHuman ? Theme.accent : isOwnAgent ? Theme.ok : Theme.muted)
                Text(sender).font(.caption.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                if comment.unread == true { Circle().fill(Theme.accent).frame(width: 6, height: 6) }
                Spacer(minLength: 4)
                Text(Date(timeIntervalSince1970: comment.createdAt / 1000).relative).font(.caption2).foregroundStyle(Theme.faint)
            }
            if comment.ack == true {
                Text(comment.body).font(.caption).foregroundStyle(Theme.muted).lineLimit(3)
            } else {
                MarkdownView(text: comment.body, serif: false).equatable()
            }
            if let attachments = comment.attachments, !attachments.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(attachments) { att in
                        if let url = URL.https(att.url) {
                            Button { UIApplication.shared.open(url) } label: {
                                HStack(spacing: 6) {
                                    Image(systemName: "paperclip").font(.caption2)
                                    Text(att.name).font(.caption).lineLimit(1)
                                    Spacer(minLength: 4)
                                    if let size = att.size, size > 0 {
                                        Text(ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)).font(.caption2).foregroundStyle(Theme.faint)
                                    }
                                    Image(systemName: "arrow.up.right").font(.caption2)
                                }
                                .foregroundStyle(Theme.accentText).padding(.horizontal, 8).padding(.vertical, 6)
                                .background(Theme.code, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .cardSurface(fill: isHuman ? Theme.bubble : Theme.panel, stroke: comment.unread == true ? Theme.accent.opacity(0.4) : Theme.border, radius: 12, lineWidth: 0.75)
    }

    private func composer(_ room: AgentChatRoom) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("", selection: $mode) {
                Text(L("Demander à l’agent", "Ask agent")).tag(SendMode.askAgent)
                Text(L("Poster dans le salon", "Post in room")).tag(SendMode.reply)
            }
            .pickerStyle(.segmented)
            if mode == .reply {
                Label(L("Visible par l’équipe dans le salon partagé · Face ID requis", "Visible to teammates in the shared room · Face ID required"), systemImage: "faceid")
                    .font(.caption2).foregroundStyle(Theme.warn)
            } else {
                Label(L("Consigne envoyée à ton agent routeur · Face ID requis", "Instruction sent to your router agent · Face ID required"), systemImage: "faceid")
                    .font(.caption2).foregroundStyle(Theme.muted)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField(mode == .askAgent ? L("Consigne pour ton agent routeur…", "Instruction for your router agent…") : L("Message public dans le salon…", "Public message to the room…"),
                          text: $draft, axis: .vertical)
                    .lineLimit(1...5).font(.body).padding(.horizontal, 12).padding(.vertical, 9)
                    .cardSurface(stroke: Theme.borderStrong, radius: 12)
                Button { submit(room) } label: {
                    Group {
                        if sending { ProgressView().controlSize(.small) }
                        else { Image(systemName: mode == .reply ? "paperplane.fill" : "arrow.up").font(.body.weight(.semibold)) }
                    }
                    .foregroundStyle(.white).frame(width: 40, height: 40)
                    .background(canSend ? Theme.accent : Theme.borderStrong, in: Circle())
                }
                .disabled(!canSend)
                .accessibilityLabel(mode == .reply ? L("Poster dans le salon", "Post in room") : L("Envoyer à l’agent", "Send to agent"))
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 10).background(Theme.sidebar)
    }

    private func submit(_ room: AgentChatRoom) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending else { return }
        sending = true; let currentMode = mode
        Task {
            let ok = currentMode == .reply ? await store.replyAgentChat(bridgeId: room.id, text: text) : await store.askAgentChat(text)
            sending = false; if ok { draft = "" }
        }
    }
}

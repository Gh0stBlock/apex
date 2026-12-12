// Account (with usage gauges), model, effort and mode, for a new or an existing conversation.
// As on the Mac: "Claude · Auto" lets Apex pick the account, a specific one stays one tap away.

import SwiftUI

struct ConfigSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let conversationId: String?
    @State private var handover: HandoverPrompt?
    @State private var expanded: Set<String> = []
    @State private var busy = false
    @State private var failure: String?
    @State private var now = Date()

    private var summary: Summary? { store.summary(conversationId) }
    private var accountId: String? { conversationId == nil ? store.newDraft.accountId : summary?.accountId }
    private var account: Account? { store.account(accountId) }
    private var routing: String { store.routing(conversationId) }
    private var model: String? { conversationId == nil ? store.newDraft.model : summary?.model }
    private var effort: String? { conversationId == nil ? store.newDraft.effort : summary?.effort }
    private var mode: String {
        let selected = (conversationId == nil ? store.newDraft.mode : summary?.permissionMode) ?? DraftChoices.defaultMode(account, prefs: store.prefs)
        return Modes.effective(selected, supportsAuto: account?.supportsAutoMode ?? true)
    }

    var body: some View {
        NavigationStack {
            List {
                if busy {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text(L("Changement en cours sur le Mac…", "Changing on the Mac…")).font(.footnote).foregroundStyle(Theme.muted)
                        }
                        .accessibilityIdentifier("config.updating")
                    }
                }
                if let failure {
                    Section { Label(failure, systemImage: "exclamationmark.circle").font(.footnote).foregroundStyle(Theme.danger) }
                        .accessibilityIdentifier("config.failure")
                }
                Section(L("Compte", "Account")) {
                    let accounts = store.accounts.filter(\.loggedIn)
                    if store.supportsAccountRouting {
                        let claude = accounts.filter(\.isClaude), google = accounts.filter(\.isAntigravity)
                        if !claude.isEmpty { autoGroup("claude", title: "Claude", accounts: claude, now: now) }
                        ForEach(accounts.filter { !$0.autoRouted && !$0.isAPI }) { accountButton($0, showProvider: true, now: now) }
                        if !google.isEmpty { autoGroup("antigravity", title: "Google", accounts: google, now: now) }
                        ForEach(accounts.filter(\.isAPI)) { accountButton($0, showProvider: true, now: now) }
                    } else {
                        ForEach(accounts) { accountButton($0, showProvider: true, now: now) }
                    }
                }
                if let account {
                    let rows = ModelNames.rows(account, current: model, globalDefault: store.prefs?.defaultModel)
                    Section {
                        ForEach(rows.main, id: \.value) { modelRow($0) }
                    } header: { Text(L("Modèle", "Model")) } footer: {
                        if account.provider == "experiential", model?.hasSuffix(":free") == true {
                            Text(L("Route gratuite uniquement : arrêt au quota gratuit, sans bascule sur les crédits.", "Free-only route: stops at the free allowance, without switching to credits."))
                        }
                    }
                    if !rows.previous.isEmpty {
                        Section(L("Versions précédentes", "Previous versions")) { ForEach(rows.previous, id: \.value) { modelRow($0) } }
                    }
                    Section(L("Réflexion", "Reasoning")) {
                        let currentEffort = effort ?? "xhigh"
                        let options = DraftChoices.efforts(account, model: model)
                        Menu {
                            ForEach(options, id: \.self) { opt in
                                Button {
                                    if opt != currentEffort { apply(effort: opt) }
                                } label: {
                                    if opt == currentEffort {
                                        Label(Efforts.label(opt), systemImage: "checkmark")
                                    } else {
                                        Text(Efforts.label(opt))
                                    }
                                }
                            }
                        } label: {
                            HStack(spacing: 8) {
                                Text(L("Niveau", "Level")).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text)
                                Spacer(minLength: 8)
                                Text(Efforts.label(currentEffort)).font(.subheadline).foregroundStyle(Theme.muted)
                                Image(systemName: "chevron.up.chevron.down").font(.caption2.weight(.semibold)).foregroundStyle(Theme.faint)
                            }
                            .frame(maxWidth: .infinity, minHeight: 28)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("config.effort")
                    }
                    Section {
                        ForEach(Modes.options(supportsAuto: account.supportsAutoMode), id: \.value) { m in
                            CheckmarkRow(title: m.label, detail: Modes.hint(m.value, supportsAuto: account.supportsAutoMode), selected: m.value == mode) { apply(mode: m.value) }
                        }
                    } header: { Text(L("Mode", "Mode")) } footer: {
                        Text(L("Assouplir le mode demande Face ID.", "A looser mode asks for Face ID."))
                    }
                }
            }
            .disabled(busy).interactiveDismissDisabled(busy)
            .navigationTitle(conversationId == nil ? L("Nouvelle conversation", "New conversation") : L("Conversation", "Conversation"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("OK") { dismiss() }.disabled(busy).accessibilityIdentifier("config.done") } }
            .handoverAlert(target: $handover) { h in
                let a = h.account
                run { await store.update(conversationId!, accountId: a.id, accountRouting: h.auto ? "auto" : "manual", model: a.isClaude ? nil : (a.defaultModel ?? a.models.first?.value), confirmHandover: true) }
            }
            .onAppear { if routing == "manual", let a = account, a.autoRouted { expanded.insert(a.provider) } }
            .task {
                now = Date()
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 60_000_000_000)
                    now = Date()
                }
            }
        }
    }

    @ViewBuilder private func autoGroup(_ provider: String, title: String, accounts list: [Account], now: Date) -> some View {
        let selected = routing == "auto" && account?.provider == provider
        let isOpen = expanded.contains(provider)
        Button { pickAuto(provider) } label: {
            AutoRow(title: title, badge: selected ? account : list.first, current: selected && conversationId != nil ? account : nil, selected: selected)
        }
        .buttonStyle(.plain).accessibilityIdentifier("config.auto.\(provider)")
        Button {
            Haptics.selection()
            withAnimation(.easeInOut(duration: 0.2)) {
                if isOpen { expanded.remove(provider) } else { expanded.insert(provider) }
            }
        } label: {
            HStack(spacing: 6) {
                Text(provider == "antigravity" ? L("Choisir un compte Google", "Choose a Google account") : L("Choisir un compte Claude", "Choose a Claude account"))
                    .font(.subheadline).foregroundStyle(Theme.muted).lineLimit(1)
                Spacer(minLength: 4)
                Text("\(list.count)").font(.caption.monospacedDigit()).foregroundStyle(Theme.faint)
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.faint)
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
            }
            .frame(maxWidth: .infinity, minHeight: 28)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isOpen ? L("Déplié", "Expanded") : L("Replié", "Collapsed"))
        .accessibilityIdentifier("config.expand.\(provider)")
        if isOpen {
            ForEach(list) { accountButton($0, showProvider: false, now: now) }
        }
    }

    private func accountButton(_ a: Account, showProvider: Bool, now: Date) -> some View {
        Button { pickAccount(a) } label: {
            AccountRow(account: a, selected: a.id == accountId && routing == "manual", routed: a.id == accountId && routing == "auto", showProvider: showProvider, now: now)
        }
        .buttonStyle(.plain).accessibilityIdentifier("config.account.\(a.id)")
    }

    private func modelRow(_ row: ModelNames.Row) -> some View {
        CheckmarkRow(title: row.label, detail: row.detail, selected: row.value == model) { apply(model: row.value) }
            .accessibilityIdentifier("config.model.\(row.value)")
    }

    private func run(_ op: @escaping () async -> Result<Void, Error>) {
        guard !busy else { return }
        busy = true; failure = nil
        Task {
            if case .failure(let error) = await op() {
                switch error {
                case KeyError.cancelled, is CancellationError: break
                case ApexError.offline, ApexError.epochChanged, ApexError.invalidResponse:
                    failure = L("La réponse du Mac n’est pas arrivée. Le changement a peut-être été appliqué : vérifie le modèle après reconnexion avant de réessayer.", "The Mac did not respond. The change may have been applied: check the model after reconnecting before retrying.")
                default: failure = store.message(error)
                }
            }
            busy = false
        }
    }

    private func pickAccount(_ a: Account) {
        guard a.id != accountId || routing == "auto" else { return }
        Haptics.selection()
        guard let id = conversationId else {
            if a.id == accountId { store.newDraft.accountRouting = "manual" } else { store.setDraftAccount(a.id, routing: "manual") }
            return
        }
        if store.isHandover(id, to: a.id) { handover = HandoverPrompt(account: a, auto: false) }
        else { run { await store.update(id, accountId: a.id, accountRouting: "manual") } }
    }

    private func pickAuto(_ provider: String) {
        guard !(routing == "auto" && account?.provider == provider) else { return }
        Haptics.selection()
        guard let id = conversationId else { store.setDraftAuto(provider: provider); return }
        let candidates = store.accounts.filter { $0.loggedIn && $0.provider == provider }
        guard let hint = account?.provider == provider ? account : DraftChoices.account(candidates, preferred: store.prefs?.defaultAccountId) else { return }
        if store.isHandover(id, to: hint.id) { handover = HandoverPrompt(account: hint, auto: true) }
        else { run { await store.update(id, accountId: hint.id, accountRouting: "auto") } }
    }

    private func apply(model: String? = nil, effort: String? = nil, mode: String? = nil) {
        Haptics.selection()
        guard let id = conversationId else {
            if let model { store.setDraftModel(model) }
            if let effort { store.newDraft.effort = effort }
            if let mode { store.newDraft.mode = mode }
            return
        }
        run { await store.update(id, model: model, effort: effort, mode: mode) }
    }
}

private struct StatusPill: View {
    let text: String
    let color: Color
    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .lineLimit(1)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .overlay(Capsule().stroke(color.opacity(0.45)))
            .fixedSize()
    }
}

private struct AutoRow: View {
    let title: String; let badge: Account?; let current: Account?; let selected: Bool
    var body: some View {
        HStack(spacing: 12) {
            AccountBadge(account: badge, size: 28)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(title).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                    StatusPill(text: "Auto", color: Theme.muted)
                }
                Text(current.map { L("Compte actuel · \($0.label)", "Current account · \($0.label)") } ?? L("Apex choisit le compte selon les quotas", "Apex picks the account by quota"))
                    .font(.caption).foregroundStyle(Theme.faint).lineLimit(1)
            }
            Spacer(minLength: 8)
            if selected { Image(systemName: "checkmark").font(.footnote.weight(.semibold)).foregroundStyle(Theme.accent) }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle()).accessibilityElement(children: .combine).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct AccountRow: View {
    let account: Account; let selected: Bool; var routed = false; var showProvider = true; var now: Date = Date()
    var body: some View {
        let gauges = account.gauges
        let hasCountdown = gauges.contains { $0.countdown(now: now) != nil }
        HStack(alignment: .top, spacing: 12) {
            AccountBadge(account: account, size: 28).padding(.top, 2)
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(account.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Theme.text)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .layoutPriority(1)
                    if showProvider {
                        Text(account.providerName)
                            .font(.caption)
                            .foregroundStyle(Theme.faint)
                            .lineLimit(1)
                            .truncationMode(.tail)
                    }
                    if routed { StatusPill(text: "Auto", color: Theme.muted) }
                    if account.usage?.isLimited == true { StatusPill(text: L("Limite", "Limited"), color: Theme.danger) }
                    Spacer(minLength: 4)
                    if selected { Image(systemName: "checkmark").font(.footnote.weight(.semibold)).foregroundStyle(Theme.accent) }
                }
                if account.isAPI {
                    Text(L("Clé API vérifiée · usage sur crédits", "Verified API key · credit-based usage"))
                        .font(.caption2).foregroundStyle(Theme.faint).lineLimit(1)
                } else if !gauges.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(gauges) { g in
                            HStack(spacing: 8) {
                                Text(g.label)
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(Theme.faint)
                                    .lineLimit(1)
                                    .frame(width: 44, alignment: .leading)
                                UsageBar(value: g.value)
                                Text(g.value.map { "\(Int(($0 * 100).rounded()))%" } ?? "–")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(Theme.muted)
                                    .lineLimit(1)
                                    .frame(width: 34, alignment: .trailing)
                                if hasCountdown {
                                    Text(g.countdown(now: now) ?? "")
                                        .font(.caption2.monospacedDigit())
                                        .foregroundStyle(Theme.faint)
                                        .lineLimit(1)
                                        .frame(width: 48, alignment: .trailing)
                                }
                            }
                        }
                    }
                } else if account.usage == nil {
                    Text(L("Quotas en cours de lecture…", "Reading quotas…"))
                        .font(.caption2).foregroundStyle(Theme.faint).lineLimit(1)
                }
            }
        }
        .padding(.vertical, 2)
        .contentShape(Rectangle())
    }
}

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
                        if !claude.isEmpty { autoGroup("claude", title: "Claude", accounts: claude) }
                        ForEach(accounts.filter { !$0.autoRouted && !$0.isAPI }) { accountButton($0) }
                        if !google.isEmpty { autoGroup("antigravity", title: "Google", accounts: google) }
                        ForEach(accounts.filter(\.isAPI)) { accountButton($0) }
                    } else {
                        ForEach(accounts) { accountButton($0) }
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
                        Picker(L("Réflexion", "Reasoning"), selection: Binding(get: { effort ?? "xhigh" }, set: { apply(effort: $0) })) {
                            ForEach(DraftChoices.efforts(account, model: model), id: \.self) { Text(Efforts.label($0)).tag($0) }
                        }
                        .pickerStyle(.menu).accessibilityIdentifier("config.effort").listRowBackground(Color.clear)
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
        }
    }

    @ViewBuilder private func autoGroup(_ provider: String, title: String, accounts list: [Account]) -> some View {
        let selected = routing == "auto" && account?.provider == provider
        Button { pickAuto(provider) } label: {
            AutoRow(title: title, badge: selected ? account : list.first, current: selected && conversationId != nil ? account : nil, selected: selected)
        }
        .buttonStyle(.plain).accessibilityIdentifier("config.auto.\(provider)")
        DisclosureGroup(isExpanded: Binding(get: { expanded.contains(provider) }, set: { if $0 { expanded.insert(provider) } else { expanded.remove(provider) } })) {
            ForEach(list) { accountButton($0) }
        } label: {
            Text(provider == "antigravity" ? L("Choisir un compte Google", "Choose a Google account") : L("Choisir un compte Claude", "Choose a Claude account"))
                .font(.subheadline).foregroundStyle(Theme.muted)
        }
        .accessibilityIdentifier("config.expand.\(provider)")
    }

    private func accountButton(_ a: Account) -> some View {
        Button { pickAccount(a) } label: {
            AccountRow(account: a, selected: a.id == accountId && routing == "manual", routed: a.id == accountId && routing == "auto")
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

private struct AutoRow: View {
    let title: String; let badge: Account?; let current: Account?; let selected: Bool
    var body: some View {
        HStack(spacing: 12) {
            AccountBadge(account: badge, size: 28)
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(title).foregroundStyle(Theme.text)
                    Text("Auto").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6).padding(.vertical, 1).overlay(Capsule().stroke(Theme.border))
                }
                Text(current.map { L("Compte actuel · \($0.label)", "Current account · \($0.label)") } ?? L("Apex choisit le compte selon les quotas", "Apex picks the account by quota"))
                    .font(.caption2).foregroundStyle(Theme.faint)
            }
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
        }
        .contentShape(Rectangle()).accessibilityElement(children: .combine).accessibilityAddTraits(selected ? .isSelected : [])
    }
}

private struct AccountRow: View {
    let account: Account; let selected: Bool; var routed = false
    var body: some View {
        HStack(spacing: 12) {
            AccountBadge(account: account, size: 28)
            VStack(alignment: .leading, spacing: 5) {
                HStack {
                    Text(account.label).foregroundStyle(Theme.text)
                    Text(account.providerName).font(.caption).foregroundStyle(Theme.faint)
                    if routed { Text("auto").font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted) }
                    if account.usage?.isLimited == true { Text(L("limite", "limited")).font(.caption2.weight(.semibold)).foregroundStyle(Theme.danger) }
                }
                if account.isAPI {
                    Text(L("Clé API vérifiée · usage sur crédits", "Verified API key · credit-based usage")).font(.caption2).foregroundStyle(Theme.faint)
                } else if account.usage != nil {
                    HStack(spacing: 10) {
                        ForEach(account.gauges) { g in
                            HStack(spacing: 4) {
                                Text(g.label).font(.caption2).foregroundStyle(Theme.faint)
                                UsageBar(value: g.value).frame(width: 40)
                                Text(g.value.map { "\(Int(($0 * 100).rounded())) %" } ?? "–").font(.caption2.monospacedDigit()).foregroundStyle(Theme.muted)
                                if let c = g.countdown() { Text(c).font(.caption2.monospacedDigit()).foregroundStyle(Theme.faint) }
                            }
                        }
                    }
                }
            }
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
        }
        .contentShape(Rectangle())
    }
}

// The conversation list, organized like Apex's sidebar on the Mac: test wallet card, pinned
// conversations, built-in categories and custom folders, archived toggle, and account gauges.

import SwiftUI
import UniformTypeIdentifiers

/// Memoizes the O(N) grouped sidebar snapshot outside SwiftUI state so toggling folders, expanding
/// groups, paging "Show more", or reopening an unchanged drawer never rebuilds the 1,000+ node tree.
private final class DrawerGroupCache {
    struct Key: Equatable { var sessionsVersion: UInt64; var prefs: Prefs?; var archived: Bool; var query: String; var heldRevision: Int }
    typealias Value = (pinned: [Summary], categories: [(id: String, label: String, items: [Summary])], tree: ConversationGroups)
    var key: Key?
    var value: Value?
}

private func groupActivity(_ items: [Summary], tree: ConversationGroups) -> (attention: Bool, working: Bool) {
    let attention = items.contains { s in s.navigationActivity.attention || tree.members(of: s.id).contains { $0.navigationActivity.attention } }
    let working = items.contains { s in s.navigationActivity.running || tree.members(of: s.id).contains { $0.navigationActivity.running } }
    return (attention, working)
}

struct DrawerView: View {
    @Environment(AppStore.self) private var store
    @Binding var showSettings: Bool
    /// When false (drawer completely closed offscreen), skips rebuilding the 1,000+ conversation list.
    var isVisible: Bool = true
    @State private var search = ""
    @State private var debouncedSearch = ""
    @State private var groupCache = DrawerGroupCache()
    /// Each category shows 10 conversations across its date groups, then 10 more per tap; search shows all.
    @State private var shownByCategory: [String: Int] = [:]
    @State private var expandedGroups: [String: Bool] = (UserDefaults.standard.dictionary(forKey: "apex.organizerExpansion") as? [String: Bool]) ?? [:]
    @State private var openProjects: Set<String> = []
    /// Groups, folders ("folder:" ids) and projects folded by hand in the current search results.
    @State private var closedInSearch: Set<String> = []
    /// Activity times when the list opened: working conversations do not swap places while it is open.
    @State private var heldTimes: [String: Double] = [:]
    @State private var heldRevision = 0
    @State private var showActivity = false
    @State private var showAgentChat = false
    @State private var showRecents = false
    @State private var aiResult: AiSearchResult?
    @State private var aiLoading = false
    @State private var aiError: String?
    @State private var textHits: [TextSearchHit] = []
    @State private var textCursor: String?
    @State private var textLoading = false
    @State private var textError: String?
    @State private var textActiveQuery: String?
    @State private var aiSearchTask: Task<Void, Never>?
    @State private var textSearchTask: Task<Void, Never>?
    /// The conversation being dragged in this list (the dropped payload is checked against it).
    @State private var dragging: String?
    @State private var creatingFolder = false
    @State private var createFolderForConversationId: String? = nil
    @State private var folderNameDraft = ""
    @State private var renamingFolder: CustomFolder? = nil
    @State private var deletingFolder: CustomFolder? = nil
    @State private var renamingConversation: Summary? = nil
    @State private var conversationTitleDraft = ""
    @State private var deletingConversation: Summary? = nil
    private static let categoryPage = 10

    var body: some View {
        Group {
            if isVisible {
                drawerContent
                    .onAppear { holdOrder() }
                    // Back online, the Mac's catalog has just replaced the cached one.
                    .onChange(of: store.online) { _, online in if online { holdOrder() } }
            } else { Theme.sidebar.ignoresSafeArea() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Theme.sidebar.ignoresSafeArea())
        .onChange(of: search) { _, _ in closedInSearch = [] }
        .task(id: search) {
            let trimmed = search.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { debouncedSearch = ""; clearRemoteSearch(); return }
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard !Task.isCancelled else { return }
            debouncedSearch = search
            if aiResult?.query.lowercased() != trimmed.lowercased() { aiResult = nil; aiError = nil }
            if textActiveQuery?.lowercased() != trimmed.lowercased() { textHits = []; textCursor = nil; textError = nil; textActiveQuery = nil }
        }
    }

    private var drawerContent: some View {
        VStack(spacing: 0) {
            headerBar
            searchBar
            if !search.trimmingCharacters(in: .whitespaces).isEmpty && (store.supportsAiSearch || store.supportsTextSearch) {
                remoteSearchPills
            }
            if store.showTestWallet, let wallet = store.wallet { WalletCard(wallet: wallet).padding(.horizontal, 14).padding(.bottom, 4) }
            sidebarNavRow(symbol: "waveform.path", color: Theme.accent, title: L("Activité", "Activity"), id: "drawer.activity") {
                showActivity = true
            } trailing: {
                if store.workingCount > 0 { Text(L("\(store.workingCount) en cours", "\(store.workingCount) working")).foregroundStyle(Theme.sidebarSecondary) }
            }
            if store.supportsAgentChat && (store.prefs?.modules?.githubBridge ?? true) {
                sidebarNavRow(symbol: "bubble.left.and.bubble.right",
                              color: store.agentChat?.room?.watcher?.live == true ? Theme.ok : Theme.accent,
                              title: "Agent Chat", id: "drawer.agentChat") {
                    showAgentChat = true
                } trailing: {
                    if let snap = store.agentChat {
                        if snap.attentionCount > 0 {
                            badgePill("\(snap.attentionCount)", fg: .white, bg: Theme.danger, bold: true)
                        } else if snap.totalUnread > 0 {
                            badgePill("\(snap.totalUnread)", fg: Theme.accentText, bg: Theme.accent.opacity(0.16), bold: false)
                        }
                    }
                }
            }
            if store.projects != nil {
                Picker("", selection: Binding(get: { store.drawerTab }, set: { store.drawerTab = $0; Haptics.selection() })) {
                    Text(L("Conversations", "Conversations")).tag("conversations")
                    Text(L("Projets", "Projects")).tag("projects")
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14).padding(.bottom, 6)
                .drawerProbe("drawer.tabs")
            }
            if store.drawerTab == "projects" && store.projects != nil { projectsList } else { list }
            Divider()
            footerControls
        }
        .sheet(isPresented: $showActivity) { ActivityView() }
        .sheet(isPresented: $showAgentChat) { AgentChatView() }
        .sheet(isPresented: $showRecents) { recentsSheet }
        .alert(L("Nouveau dossier", "New folder"), isPresented: $creatingFolder) {
            TextField(L("Nom du dossier", "Folder name"), text: $folderNameDraft)
            Button(L("Annuler", "Cancel"), role: .cancel) { createFolderForConversationId = nil; folderNameDraft = "" }
            Button(L("Créer", "Create")) {
                let name = folderNameDraft, targetId = createFolderForConversationId
                createFolderForConversationId = nil; folderNameDraft = ""
                Task {
                    if let created = await store.createFolder(name: name), let targetId {
                        await store.organize(targetId, [.folder(created.id)])
                    }
                }
            }
        } message: {
            Text(L("Le dossier est synchronisé aussitôt avec Apex sur ton Mac.", "The folder syncs immediately with Apex on your Mac."))
        }
        .alert(L("Renommer le dossier", "Rename folder"), isPresented: .isPresent($renamingFolder)) {
            TextField(L("Nom du dossier", "Folder name"), text: $folderNameDraft)
            Button(L("Annuler", "Cancel"), role: .cancel) { renamingFolder = nil; folderNameDraft = "" }
            Button(L("Enregistrer", "Save")) {
                guard let folder = renamingFolder else { return }
                let name = folderNameDraft; renamingFolder = nil; folderNameDraft = ""
                Task { await store.renameFolder(folder.id, name: name) }
            }
        }
        .alert(L("Supprimer le dossier ?", "Delete folder?"), isPresented: .isPresent($deletingFolder), presenting: deletingFolder) { folder in
            Button(L("Annuler", "Cancel"), role: .cancel) { deletingFolder = nil }
            Button(L("Supprimer le dossier", "Delete folder"), role: .destructive) {
                deletingFolder = nil; Task { await store.deleteFolder(folder.id) }
            }
        } message: { folder in
            Text(L("« \(folder.name) »\n\nLes conversations de ce dossier ne seront pas supprimées : elles retrouveront leur classement automatique.",
                   "“\(folder.name)”\n\nConversations in this folder will not be deleted: they will return to their automatic category."))
        }
        .alert(L("Renommer la conversation", "Rename conversation"), isPresented: .isPresent($renamingConversation)) {
            TextField(L("Titre", "Title"), text: $conversationTitleDraft)
            Button(L("Annuler", "Cancel"), role: .cancel) { renamingConversation = nil; conversationTitleDraft = "" }
            Button(L("Enregistrer", "Save")) {
                guard let conv = renamingConversation else { return }
                let title = conversationTitleDraft; renamingConversation = nil; conversationTitleDraft = ""
                Task { await store.renameConversation(conv.id, title: title) }
            }
        }
        .alert(L("Supprimer cette conversation ?", "Delete this conversation?"), isPresented: .isPresent($deletingConversation), presenting: deletingConversation) { conv in
            Button(L("Annuler", "Cancel"), role: .cancel) { deletingConversation = nil }
            Button(L("Supprimer d’Apex", "Delete from Apex"), role: .destructive) {
                deletingConversation = nil; Task { await store.deleteConversation(conv.id) }
            }
        } message: { conv in
            Text(L("« \(conv.title) »\n\nApex arrêtera le travail local de cette conversation et supprimera son historique dans Apex.",
                   "“\(conv.title)”\n\nApex will stop local work in this conversation and remove its local history."))
        }
    }

    private var headerBar: some View {
        HStack {
            Text("Apex").font(.title2.weight(.semibold)).foregroundStyle(Theme.text)
            Spacer()
            if store.hasUnread {
                Button { Task { await store.markAllRead() } } label: {
                    Group {
                        if store.markingAllRead { ProgressView().controlSize(.small) }
                        else { Image(systemName: "envelope.open").font(.title3) }
                    }
                    .frame(width: 44, height: 44)
                }
                .disabled(store.markingAllRead).foregroundStyle(Theme.text)
                .accessibilityLabel(L("Tout marquer comme lu", "Mark all as read"))
                .accessibilityIdentifier("drawer.markAllRead")
            }
            if store.supportsManageFolders && store.drawerTab != "projects" && !store.showArchived {
                Button { createFolderForConversationId = nil; folderNameDraft = ""; creatingFolder = true } label: {
                    Image(systemName: "folder.badge.plus").font(.title3).frame(width: 44, height: 44)
                }
                .foregroundStyle(Theme.text)
                .accessibilityLabel(L("Nouveau dossier", "New folder"))
                .accessibilityIdentifier("drawer.newFolder")
            }
            Button { store.newConversation(in: nil) } label: {
                Image(systemName: "square.and.pencil").font(.title3).frame(width: 44, height: 44)
            }
            .foregroundStyle(Theme.text)
            .accessibilityLabel(L("Nouvelle conversation", "New conversation"))
            Button { store.drawerOpen = false } label: {
                Image(systemName: "xmark").font(.body).frame(width: 44, height: 44)
            }
            .foregroundStyle(Theme.sidebarSecondary)
            .accessibilityLabel(L("Fermer la liste des conversations", "Close conversation list"))
            .accessibilityIdentifier("drawer.close")
        }
        .padding(.leading, 18).padding(.trailing, 8).padding(.top, 6)
        .drawerProbe("drawer.header")
    }

    private var searchBar: some View {
        HStack {
            Image(systemName: "magnifyingglass").foregroundStyle(Theme.sidebarSecondary)
            TextField(L("Rechercher", "Search"), text: $search)
                .textInputAutocapitalization(.never).autocorrectionDisabled().submitLabel(.search)
                .onSubmit { if store.supportsAiSearch && store.online { runAiSearch() } }
                .accessibilityIdentifier("drawer.search")
            if !search.isEmpty {
                Button { search = "" } label: { Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.sidebarSecondary) }
                    .accessibilityLabel(L("Effacer", "Clear"))
            }
        }
        .font(.body).padding(.horizontal, 11).padding(.vertical, 10)
        .cardSurface(stroke: Theme.borderStrong, radius: 12)
        .padding(.horizontal, 14).padding(.bottom, 6)
    }

    private var remoteSearchPills: some View {
        HStack(spacing: 8) {
            if store.supportsAiSearch {
                searchPill(title: L("Recherche IA", "AI search"), symbol: "sparkles", active: aiResult != nil, loading: aiLoading) { runAiSearch() }
            }
            if store.supportsTextSearch {
                searchPill(title: L("Dans les messages", "Full text"), symbol: "doc.text.magnifyingglass", active: textActiveQuery != nil, loading: textLoading) { runTextSearch(reset: true) }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.bottom, 6)
    }

    private func searchPill(title: String, symbol: String, active: Bool, loading: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if loading { ProgressView().controlSize(.mini) } else { Image(systemName: symbol).font(.caption) }
                Text(title).font(.caption.weight(.medium))
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .capsuleSurface(fill: active ? Theme.accent.opacity(0.16) : Theme.panel, stroke: active ? Theme.accent : Theme.borderStrong, lineWidth: 0.8)
            .foregroundStyle(active ? Theme.accentText : Theme.text)
        }
        .buttonStyle(.plain)
        .disabled(!store.online || loading)
    }

    private func sidebarNavRow<T: View>(symbol: String, color: Color, title: String, id: String, action: @escaping () -> Void, @ViewBuilder trailing: () -> T) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: symbol).foregroundStyle(color)
                Text(title)
                Spacer()
                trailing()
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(Theme.sidebarSecondary)
            }
            .font(.subheadline).foregroundStyle(Theme.text)
            .frame(minHeight: 40).padding(.horizontal, 18).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    private func badgePill(_ text: String, fg: Color, bg: Color, bold: Bool) -> some View {
        Text(text).font(.caption2.weight(bold ? .bold : .semibold).monospacedDigit()).foregroundStyle(fg)
            .padding(.horizontal, 6).padding(.vertical, 2).background(bg, in: Capsule())
    }

    private var footerControls: some View {
        Group {
            Button { store.showArchived.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: "archivebox").font(.subheadline)
                    Text(store.showArchived ? L("Retour aux conversations", "Back to conversations") : "\(L("Archivées", "Archived")) (\(store.archivedCount))").font(.subheadline)
                    Spacer()
                }
                .foregroundStyle(Theme.sidebarSecondary).padding(.horizontal, 18).padding(.vertical, 10).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            UsagePanel()
            Button { showSettings = true } label: {
                HStack(spacing: 10) {
                    Circle().fill(store.online ? Theme.ok : Theme.sidebarSecondary).frame(width: 8, height: 8)
                    Text(store.macName).font(.subheadline).foregroundStyle(Theme.text)
                    Spacer()
                    Image(systemName: "gearshape").foregroundStyle(Theme.sidebarSecondary)
                }
                .padding(.horizontal, 18).padding(.vertical, 12).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Réglages", "Settings"))
            .accessibilityIdentifier("drawer.settings")
            .drawerProbe("drawer.footer")
        }
    }

    /// Native recycled rows, with explicit compact headers. Plain list styling keeps category and
    /// project gutters identical in both folded and expanded states.
    private var list: some View {
        let groups = grouped, searching = !debouncedSearch.trimmingCharacters(in: .whitespaces).isEmpty
        let catalog = store.folderCatalog, now = Date()
        let selectedSummary = store.summary(store.selected), selectedAncestors = rawAncestors(of: selectedSummary)
        let recents = recentSummaries
        return ScrollViewReader { proxy in
            VStack(spacing: 0) {
                if !searching && !store.showArchived && (!groups.categories.isEmpty || !recents.isEmpty) {
                    folderQuickBar(categories: groups.categories, tree: groups.tree, hasRecents: !recents.isEmpty, proxy: proxy)
                }
                List {
                    remoteSearchResultsSection
                    if store.showArchived {
                        Text(L("Conversations archivées", "Archived conversations")).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                            .listRowBackground(Color.clear)
                    }
                    if !groups.pinned.isEmpty {
                        PinnedSectionHeader(drop: pinDrop())
                        rows(groups.pinned, tree: groups.tree, organizable: true, catalog: catalog, selectedSummary: selectedSummary, selectedAncestors: selectedAncestors, now: now)
                    }
                    ForEach(groups.categories, id: \.id) { cat in
                        let expanded = expandedBinding(cat.id, searching: searching)
                        let key = "\(store.showArchived ? "archived" : "active"):\(cat.id)"
                        let customFolder = catalog.customById[cat.id], manual = hasManualOrder(key)
                        let act = groupActivity(cat.items, tree: groups.tree)
                        NavigationFolderHeader(id: cat.id, title: cat.label, symbol: "folder", count: cat.items.count, expanded: expanded.wrappedValue,
                            attention: !expanded.wrappedValue && act.attention, working: act.working,
                            onToggle: { expanded.wrappedValue.toggle() }, onNew: { store.newConversation(in: cat.id) },
                            drop: folderDrop(cat.id), canManage: store.supportsManageFolders, isCustom: customFolder != nil, hasManualOrder: manual,
                            onRename: customFolder.map { f in { folderNameDraft = f.name; renamingFolder = f } },
                            onDelete: customFolder.map { f in { deletingFolder = f } },
                            onResetOrder: manual ? { Task { await store.resetFolderOrder(cat.id, archived: store.showArchived) } } : nil)
                            .id("folder.\(cat.id)")
                        if expanded.wrappedValue {
                            let limit = shownByCategory[key] ?? Self.categoryPage
                            let shown = searching ? cat.items : Array(cat.items.prefix(limit))
                            let pinnedHere = shown.filter { $0.pinnedInFolder == true }, others = shown.filter { $0.pinnedInFolder != true }
                            if !pinnedHere.isEmpty {
                                Label(L("Épinglées", "Pinned"), systemImage: "pin.fill").font(.footnote.weight(.semibold)).foregroundStyle(Theme.sidebarSecondary)
                                    .plainListRow(insets: EdgeInsets(top: 10, leading: 20, bottom: 2, trailing: 12))
                                    .accessibilityAddTraits(.isHeader)
                                rows(pinnedHere, tree: groups.tree, organizable: true, catalog: catalog, selectedSummary: selectedSummary, selectedAncestors: selectedAncestors, now: now)
                            }
                            if manual {
                                rows(others, tree: groups.tree, organizable: true, catalog: catalog, selectedSummary: selectedSummary, selectedAncestors: selectedAncestors, now: now)
                            } else {
                                ForEach(DateGroup.split(others), id: \.key) { g in
                                    Text(g.label).font(.footnote.weight(.semibold)).foregroundStyle(Theme.sidebarSecondary)
                                        .plainListRow(insets: EdgeInsets(top: 10, leading: 20, bottom: 2, trailing: 12))
                                        .accessibilityAddTraits(.isHeader)
                                    rows(g.items, tree: groups.tree, organizable: true, catalog: catalog, selectedSummary: selectedSummary, selectedAncestors: selectedAncestors, now: now)
                                }
                            }
                            if cat.items.isEmpty {
                                Text(L("Aucune conversation.", "No conversations.")).font(.footnote).foregroundStyle(Theme.sidebarSecondary)
                                    .plainListRow(insets: EdgeInsets(top: 4, leading: 20, bottom: 4, trailing: 12))
                            }
                            if !searching && cat.items.count > limit {
                                Button { shownByCategory[key] = limit + Self.categoryPage } label: {
                                    Text(L("Afficher \(min(Self.categoryPage, cat.items.count - limit)) de plus", "Show \(min(Self.categoryPage, cat.items.count - limit)) more"))
                                        .font(.subheadline.weight(.medium)).foregroundStyle(Theme.accentText)
                                        .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .plainListRow(insets: EdgeInsets(top: 6, leading: 20, bottom: 6, trailing: 12))
                            }
                        }
                    }
                    if groups.pinned.isEmpty && groups.categories.allSatisfy(\.items.isEmpty) && aiResult == nil && textActiveQuery == nil {
                        Text(searching ? L("Aucun résultat.", "No results.") : store.showArchived ? L("Rien d’archivé.", "Nothing archived.") : L("Aucune conversation.", "No conversations."))
                            .font(.subheadline).foregroundStyle(Theme.sidebarSecondary).listRowBackground(Color.clear)
                    }
                }
                .drawerListStyle { await store.refresh(); holdOrder() }
            }
        }
    }

    private func folderQuickBar(categories: [(id: String, label: String, items: [Summary])], tree: ConversationGroups, hasRecents: Bool, proxy: ScrollViewProxy) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                if hasRecents {
                    Button { Haptics.selection(); showRecents = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "clock.arrow.circlepath").font(.caption2)
                            Text(L("Récents", "Recent")).font(.caption.weight(.medium))
                        }
                        .foregroundStyle(Theme.text).padding(.horizontal, 10).padding(.vertical, 6).capsuleSurface()
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("drawer.folderBar.recent")
                }
                ForEach(categories, id: \.id) { cat in
                    let act = groupActivity(cat.items, tree: tree)
                    Button {
                        Haptics.selection()
                        if store.isCollapsed(cat.id) { store.toggleCategory(cat.id) }
                        withAnimation(.snappy(duration: 0.22)) { proxy.scrollTo("folder.\(cat.id)", anchor: .top) }
                    } label: {
                        HStack(spacing: 5) {
                            if act.attention { Circle().fill(Theme.accent).frame(width: 6, height: 6) }
                            else if act.working { Circle().fill(Theme.ok).frame(width: 6, height: 6) }
                            Text(cat.label).font(.caption.weight(.medium)).lineLimit(1)
                        }
                        .foregroundStyle(Theme.text).padding(.horizontal, 10).padding(.vertical, 6).capsuleSurface()
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14).padding(.vertical, 4)
        }
        .padding(.bottom, 2)
    }

    @ViewBuilder private var remoteSearchResultsSection: some View {
        if let aiError { Text(aiError).font(.caption).foregroundStyle(Theme.danger).plainListRow() }
        if let ai = aiResult {
            searchSectionHeader(symbol: "sparkles", title: L("Résultats IA (\(ai.hits.count))", "AI results (\(ai.hits.count))"), subtitle: ai.model) { aiResult = nil }
            if ai.hits.isEmpty {
                Text(L("Aucune conversation trouvée par l’IA.", "No conversations matched by AI.")).font(.footnote).foregroundStyle(Theme.sidebarSecondary).plainListRow()
            } else {
                ForEach(ai.hits) { hit in
                    searchHitCard(sessionId: hit.sessionId, titleLines: 2, badge: hit.archived == true ? L("Archivée", "Archived") : nil, body: hit.reason, bodyLines: 2)
                }
            }
        }
        if let textError { Text(textError).font(.caption).foregroundStyle(Theme.danger).plainListRow() }
        if textActiveQuery != nil {
            searchSectionHeader(symbol: "doc.text.magnifyingglass", title: L("Dans les messages (\(textHits.count))", "In messages (\(textHits.count))")) {
                textHits = []; textCursor = nil; textActiveQuery = nil
            }
            if textHits.isEmpty && !textLoading {
                Text(L("Aucune correspondance dans les messages.", "No matches inside messages.")).font(.footnote).foregroundStyle(Theme.sidebarSecondary).plainListRow()
            } else {
                ForEach(textHits) { hit in
                    searchHitCard(sessionId: hit.sessionId, titleLines: 1, badge: nil, body: hit.snippet, bodyLines: 3)
                }
                if textCursor != nil {
                    Button { runTextSearch(reset: false) } label: {
                        HStack(spacing: 6) {
                            if textLoading { ProgressView().controlSize(.mini) }
                            Text(L("Chercher plus loin", "Search more")).font(.subheadline.weight(.medium)).foregroundStyle(Theme.accentText)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain).disabled(textLoading)
                    .plainListRow(insets: EdgeInsets(top: 4, leading: 16, bottom: 6, trailing: 12))
                }
            }
        }
    }

    private func searchSectionHeader(symbol: String, title: String, subtitle: String? = nil, onClose: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            Image(systemName: symbol).font(.caption).foregroundStyle(Theme.accent)
            Text(title).font(.footnote.weight(.semibold)).foregroundStyle(Theme.text)
            if let subtitle, !subtitle.isEmpty { Text(subtitle).font(.caption2).foregroundStyle(Theme.sidebarSecondary).lineLimit(1) }
            Spacer()
            Button(action: onClose) { Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(Theme.sidebarSecondary) }.buttonStyle(.plain)
        }
        .plainListRow(insets: EdgeInsets(top: 6, leading: 16, bottom: 2, trailing: 14))
    }

    private func searchHitCard(sessionId: String, titleLines: Int, badge: String?, body: String, bodyLines: Int) -> some View {
        Button { Haptics.selection(); store.select(sessionId) } label: {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(store.summary(sessionId)?.title ?? sessionId).font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(titleLines)
                    if let badge { Spacer(minLength: 4); Text(badge).font(.caption2).foregroundStyle(Theme.sidebarSecondary) }
                }
                if !body.isEmpty { Text(body).font(.caption).foregroundStyle(Theme.sidebarSecondary).lineLimit(bodyLines) }
            }
            .padding(.horizontal, 12).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
            .cardSurface(stroke: nil, radius: 10)
        }
        .buttonStyle(.plain)
        .plainListRow(insets: EdgeInsets(top: 2, leading: 12, bottom: 2, trailing: 12))
    }

    private func foldInSearch(_ id: String, _ open: Bool) {
        Haptics.selection()
        if open { closedInSearch.remove(id) } else { closedInSearch.insert(id) }
    }

    /// Folding is saved on this iPhone; search opens every category without changing that choice, and a
    /// fold made in the results lasts for that search only.
    private func expandedBinding(_ id: String, searching: Bool) -> Binding<Bool> {
        Binding(get: { searching ? !closedInSearch.contains("folder:" + id) : !store.isCollapsed(id) }, set: { open in
            if searching { foldInSearch("folder:" + id, open); return }
            guard open == store.isCollapsed(id) else { return }
            Haptics.selection(); store.toggleCategory(id)
        })
    }

    private var recentSummaries: [Summary] {
        store.recentOpened.compactMap { id in store.summary(id).flatMap { $0.archived ? nil : $0 } }
    }

    private var recentsSheet: some View {
        let catalog = store.folderCatalog, now = Date()
        return NavigationStack {
            List {
                ForEach(recentSummaries) { s in
                    Button { Haptics.selection(); showRecents = false; store.select(s.id) } label: {
                        HStack(spacing: 10) {
                            AccountBadge(account: store.account(s.accountId), size: 20)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(s.title).font(.body).foregroundStyle(Theme.text).lineLimit(2)
                                Text("\(catalog.label(catalog.folder(of: s))) · \(Date(timeIntervalSince1970: s.lastActivityAt / 1000).relative(to: now))")
                                    .font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                            }
                            Spacer(minLength: 4)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .navigationTitle(L("Récents", "Recent")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Fermer", "Done")) { showRecents = false } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func clearRemoteSearch() {
        aiSearchTask?.cancel(); aiSearchTask = nil; textSearchTask?.cancel(); textSearchTask = nil
        aiResult = nil; aiLoading = false; aiError = nil
        textHits = []; textCursor = nil; textLoading = false; textError = nil; textActiveQuery = nil
    }

    private func runAiSearch() {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, store.supportsAiSearch, store.online else { return }
        aiSearchTask?.cancel(); aiLoading = true; aiError = nil
        let archived = store.showArchived
        aiSearchTask = Task {
            do {
                let res = try await store.aiSearch(q, archived: archived)
                guard !Task.isCancelled else { return }
                aiResult = res
            } catch { if !Task.isCancelled { aiError = store.message(error) } }
            aiLoading = false
        }
    }

    private func runTextSearch(reset: Bool) {
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty, store.supportsTextSearch, store.online else { return }
        textSearchTask?.cancel(); textLoading = true; textError = nil
        if reset { textHits = []; textCursor = nil }
        textActiveQuery = q
        let archived = store.showArchived, cursor = reset ? nil : textCursor
        textSearchTask = Task {
            do {
                let page = try await store.textSearch(q, archived: archived, cursor: cursor)
                guard !Task.isCancelled else { return }
                if reset { textHits = page.hits } else {
                    let seen = Set(textHits.map(\.id))
                    textHits.append(contentsOf: page.hits.filter { !seen.contains($0.id) })
                }
                textCursor = page.cursor
            } catch { if !Task.isCancelled { textError = store.message(error) } }
            textLoading = false
        }
    }

    private func rawAncestors(of selected: Summary?) -> Set<String> {
        guard let selected else { return [] }
        var seen: Set<String> = [], cur: String? = selected.id
        while let id = cur, seen.insert(id).inserted, seen.count <= 64 { cur = store.summary(id)?.coordinatorId }
        return seen
    }

    private var grouped: DrawerGroupCache.Value {
        let key = DrawerGroupCache.Key(sessionsVersion: store.sessionsVersion, prefs: store.prefs, archived: store.showArchived, query: debouncedSearch, heldRevision: heldRevision)
        if groupCache.key == key, let cached = groupCache.value { return cached }
        let parsedQuery = ConversationGroups.SearchQuery(debouncedSearch), prefs = store.prefs, catalog = store.folderCatalog
        let orders = prefs?.conversationOrders ?? [:], view = store.showArchived ? "archived" : "active"
        let tree = ConversationGroups(store.sessions.filter { $0.archived == store.showArchived }, groupOrders: Organizing.groupOrders(prefs, archived: store.showArchived))
        var pinnedRaw: [Summary] = [], byFolder: [String: [Summary]] = [:]
        for root in tree.roots where parsedQuery.isEmpty || tree.matches(root, parsed: parsedQuery) {
            if root.pinned { pinnedRaw.append(root) } else { byFolder[catalog.folder(of: root), default: []].append(root) }
        }
        let pinned = Ordering.ordered(pinnedRaw, orders["\(view):pinned"], held: heldTimes)
        let hideEmpty = prefs?.hideEmptySystemFolders == true
        let categories = catalog.all.compactMap { c -> (id: String, label: String, items: [Summary])? in
            let items = Ordering.folderPinnedFirst(Ordering.ordered(byFolder[c.id] ?? [], orders["\(view):\(c.id)"], held: heldTimes))
            return (hideEmpty && catalog.builtInIds.contains(c.id) && items.isEmpty) ? nil : (id: c.id, label: c.label, items: items)
        }
        let result = (pinned, categories, tree)
        groupCache.key = key; groupCache.value = result
        return result
    }

    private func holdOrder() { heldTimes = ConversationGroups.activityTimes(store.sessions); heldRevision += 1 }

    private func hasManualOrder(_ key: String) -> Bool { !(store.prefs?.conversationOrders?[key]?.isEmpty ?? true) }

    // MARK: projects

    @ViewBuilder private var projectsList: some View {
        let parsedQuery = ConversationGroups.SearchQuery(debouncedSearch)
        let byProject = Dictionary(grouping: store.sessions.filter { !$0.archived && $0.projectId != nil }, by: { $0.projectId! })
        let projects = (store.projects ?? []).filter { p in
            parsedQuery.isEmpty || parsedQuery.matches(p.name) || (byProject[p.id] ?? []).contains { parsedQuery.matches("\($0.title)\n\($0.folder)") }
        }
        let catalog = store.folderCatalog, now = Date(), selectedSummary = store.summary(store.selected)
        List {
            ForEach(projects) { p in
                let tree = ConversationGroups(byProject[p.id] ?? [])
                let projectQuery = parsedQuery.matches(p.name) ? "" : debouncedSearch
                let projectParsed = ConversationGroups.SearchQuery(projectQuery)
                let items = Ordering.ordered(tree.roots.filter { tree.matches($0, parsed: projectParsed) }, nil, held: heldTimes)
                let expanded = Binding(get: { parsedQuery.isEmpty ? openProjects.contains(p.id) : !closedInSearch.contains(p.id) }, set: { open in
                    guard parsedQuery.isEmpty else { foldInSearch(p.id, open); return }; Haptics.selection()
                    if open { openProjects.insert(p.id) } else { openProjects.remove(p.id) }
                })
                let act = groupActivity(items, tree: tree)
                NavigationFolderHeader(title: p.name, symbol: "square.stack.3d.up", count: items.count, expanded: expanded.wrappedValue,
                    attention: act.attention, working: act.working,
                    onToggle: { expanded.wrappedValue.toggle() }, onNew: { store.newConversation(inProject: p.id) })
                if expanded.wrappedValue {
                    if items.isEmpty {
                        Text(L("Aucune conversation.", "No conversations.")).font(.footnote).foregroundStyle(Theme.sidebarSecondary).plainListRow()
                    }
                    rows(items, tree: tree, query: projectQuery, catalog: catalog, selectedSummary: selectedSummary, selectedAncestors: [], now: now)
                }
            }
            if projects.isEmpty {
                Text(parsedQuery.isEmpty ? L("Aucun projet. Les projets se créent sur le Mac (Apex > Projets).", "No projects. Projects are created on the Mac (Apex > Projects).") : L("Aucun résultat.", "No results."))
                    .font(.subheadline).foregroundStyle(Theme.sidebarSecondary).listRowBackground(Color.clear)
            }
        }
        .drawerListStyle { await store.refresh(); holdOrder() }
    }

    @ViewBuilder private func rows(_ items: [Summary], tree: ConversationGroups, query: String? = nil, organizable: Bool = false, catalog: FolderCatalog, selectedSummary: Summary?, selectedAncestors: Set<String>, now: Date) -> some View {
        let q = query ?? debouncedSearch.trimmingCharacters(in: .whitespaces)
        let entries = tree.entries(items, expanded: expandedGroups, defaults: Set(store.prefs?.expandedOrganizers ?? []), selected: store.selected, query: q, closed: Set(store.prefs?.collapsedOrganizers ?? []), closedInSearch: closedInSearch)
        let organizing = organizable && store.supportsOrganize ? rowOrganizing(tree) : nil
        ForEach(entries) { entry in
            let canGroup = selectedSummary.map { open in
                organizable && open.id != entry.summary.id && open.id != entry.summary.coordinatorId && open.archived == entry.summary.archived && !selectedAncestors.contains(entry.summary.id)
            } ?? false
            ConversationNavigationRow(entry: entry, onToggle: {
                    if !q.isEmpty { foldInSearch(entry.id, !entry.expanded) } else { Haptics.selection(); setGroupExpanded(entry.id, !entry.expanded) }
                },
                organizing: organizing, folderCatalog: catalog, selectedSummary: selectedSummary, canGroupUnderSelected: canGroup, now: now,
                onRename: store.supportsConversationManage ? { conversationTitleDraft = entry.summary.title; renamingConversation = entry.summary } : nil,
                onDelete: store.supportsDeleteConversation ? { deletingConversation = entry.summary } : nil,
                onNewFolder: store.supportsManageFolders ? { createFolderForConversationId = entry.summary.id; folderNameDraft = ""; creatingFolder = true } : nil)
                .plainListRow(insets: EdgeInsets(top: 1, leading: 4, bottom: 1, trailing: 4))
        }
    }

    private func setGroupExpanded(_ id: String, _ open: Bool) {
        expandedGroups[id] = open
        if expandedGroups.count > 200, let old = expandedGroups.keys.first(where: { $0 != id }) { expandedGroups.removeValue(forKey: old) }
        UserDefaults.standard.set(expandedGroups, forKey: "apex.organizerExpansion")
    }

    // MARK: drag and drop (the Mac's rules, checked again by the Mac)

    private func rowOrganizing(_ tree: ConversationGroups) -> RowOrganizing {
        RowOrganizing(dragged: { dragging.flatMap { store.summary($0) } },
                      plan: { Organizing.plan($0, onto: $1, zone: $2, tree: tree, sessions: store.sessions, prefs: store.prefs, canPin: store.supportsConversationManage) },
                      canGroup: { Organizing.canGroup($0, under: $1, sessions: store.sessions) },
                      begin: { dragging = $0 },
                      perform: { drop($0, $1, $2) })
    }

    private func makeDrop(enabled: Bool, plan: @escaping (Summary) -> [OrganizeChange]?) -> FolderDrop? {
        guard enabled else { return nil }
        return FolderDrop(plan: { dragging.flatMap { store.summary($0) }.flatMap(plan) },
                          perform: { provider, changes in if let id = dragging { drop(provider, id, changes) } })
    }

    private func pinDrop() -> FolderDrop? { makeDrop(enabled: store.supportsOrganize && store.supportsConversationManage) { Organizing.pinPlan($0) } }
    private func folderDrop(_ folder: String) -> FolderDrop? { makeDrop(enabled: store.supportsOrganize) { Organizing.folderPlan($0, folder: folder, prefs: store.prefs) } }

    /// Runs a drop only when its payload is the conversation dragged from this list (never text from another app or a stale drag).
    private func drop(_ provider: NSItemProvider?, _ id: String, _ changes: [OrganizeChange]) {
        dragging = nil
        guard let provider else { return }
        _ = provider.loadDataRepresentation(forTypeIdentifier: UTType.apexConversation.identifier) { payload, _ in
            Task { @MainActor in
                guard payload == RowOrganizing.payload(id) else { return }
                Haptics.success()
                for change in changes { if case .group(let organizer?) = change { setGroupExpanded(organizer, true) } }
                await store.organize(id, changes)
            }
        }
    }
}

struct FolderDrop {
    var plan: () -> [OrganizeChange]?
    var perform: (_ payload: NSItemProvider?, _ changes: [OrganizeChange]) -> Void
}

private struct FolderDropDelegate: DropDelegate {
    let drop: FolderDrop
    @Binding var targeted: Bool

    func validateDrop(info: DropInfo) -> Bool { info.hasItemsConforming(to: [.apexConversation]) }
    func dropExited(info: DropInfo) { targeted = false }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        let ok = drop.plan() != nil
        if ok != targeted { targeted = ok; if ok { Haptics.selection() } }
        return DropProposal(operation: ok ? .move : .forbidden)
    }

    func performDrop(info: DropInfo) -> Bool {
        defer { targeted = false }
        guard let changes = drop.plan() else { return false }
        drop.perform(info.itemProviders(for: [.apexConversation]).first, changes)
        return true
    }
}

private struct DateGroup {
    var key: String; var label: String; var items: [Summary]

    static func split(_ list: [Summary]) -> [DateGroup] {
        let start = Calendar.current.startOfDay(for: Date()).timeIntervalSince1970 * 1000, day = 86_400_000.0
        var groups = [
            DateGroup(key: "today", label: L("Aujourd’hui", "Today"), items: []),
            DateGroup(key: "yesterday", label: L("Hier", "Yesterday"), items: []),
            DateGroup(key: "week", label: L("7 derniers jours", "Previous 7 days"), items: []),
            DateGroup(key: "month", label: L("30 derniers jours", "Previous 30 days"), items: []),
            DateGroup(key: "older", label: L("Plus ancien", "Older"), items: [])
        ]
        for s in list {
            let t = s.lastActivityAt
            groups[t >= start ? 0 : t >= start - day ? 1 : t >= start - 7 * day ? 2 : t >= start - 30 * day ? 3 : 4].items.append(s)
        }
        return groups.filter { !$0.items.isEmpty }
    }
}

private struct PinnedSectionHeader: View {
    var drop: FolderDrop? = nil
    @State private var targeted = false

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "pin.fill").font(.footnote).foregroundStyle(Theme.sidebarSecondary).frame(width: 20)
            Text(L("Épinglées", "Pinned")).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
        }
        .textCase(nil).frame(maxWidth: .infinity, minHeight: 40, alignment: .leading).padding(.horizontal, 6)
        .dropHighlight(targeted)
        .modifier(FolderDropTarget(drop: drop, targeted: $targeted))
        .plainListRow(insets: EdgeInsets(top: 6, leading: 12, bottom: 0, trailing: 12))
        .accessibilityAddTraits(.isHeader)
    }
}

private struct NavigationFolderHeader: View {
    var id: String = ""; let title: String; let symbol: String; var count: Int? = nil
    let expanded: Bool; let attention: Bool; let working: Bool
    let onToggle: () -> Void; let onNew: () -> Void
    var drop: FolderDrop? = nil; var canManage = false; var isCustom = false; var hasManualOrder = false
    var onRename: (() -> Void)? = nil; var onDelete: (() -> Void)? = nil; var onResetOrder: (() -> Void)? = nil
    @State private var targeted = false

    private var hasActions: Bool { canManage && (isCustom || hasManualOrder) }

    @ViewBuilder private var folderActionsMenu: some View {
        if hasManualOrder, let onResetOrder { Button(action: onResetOrder) { Label(L("Tri récent", "Sort by recent"), systemImage: "arrow.up.arrow.down") } }
        if isCustom, let onRename { Button(action: onRename) { Label(L("Renommer le dossier", "Rename folder"), systemImage: "pencil") } }
        if isCustom, let onDelete { Button(role: .destructive, action: onDelete) { Label(L("Supprimer le dossier", "Delete folder"), systemImage: "trash") } }
    }

    var body: some View {
        HStack(spacing: 4) {
            Button(action: onToggle) {
                HStack(spacing: 8) {
                    Image(systemName: symbol).font(.footnote).foregroundStyle(Theme.sidebarSecondary).frame(width: 20)
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                    if let count, count > 0 { Text("\(count)").font(.footnote.monospacedDigit()).foregroundStyle(Theme.sidebarSecondary) }
                }
                .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain).layoutPriority(1).accessibilityAddTraits(.isHeader)
            .accessibilityValue(expanded ? L("Déplié", "Expanded") : L("Replié", "Collapsed"))
            Button(action: onNew) { Image(systemName: "plus.circle").font(.body).frame(width: 44, height: 44).contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .accessibilityLabel(L("Nouvelle conversation dans \(title)", "New conversation in \(title)"))
            Spacer(minLength: 4)
            ZStack {
                if attention {
                    Circle().fill(Theme.accent).frame(width: 9, height: 9).accessibilityLabel(L("Une conversation attend ta réponse", "A conversation needs you"))
                } else if working {
                    ProgressView().controlSize(.small).accessibilityLabel(L("Travail en cours", "Work in progress"))
                }
            }
            .frame(width: 20, height: 22)
            if hasActions {
                Menu { folderActionsMenu } label: {
                    Image(systemName: "ellipsis").font(.footnote.weight(.semibold)).frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("Actions du dossier \(title)", "Folder actions for \(title)"))
                .accessibilityIdentifier("drawer.folder.menu.\(id)")
            }
            Button(action: onToggle) {
                Image(systemName: expanded ? "chevron.down" : "chevron.right").font(.footnote.weight(.semibold)).frame(width: 44, height: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("\(expanded ? "Replier" : "Déplier") \(title)", "\(expanded ? "Collapse" : "Expand") \(title)"))
        }
        .foregroundStyle(Theme.sidebarSecondary).padding(.leading, 6)
        .dropHighlight(targeted)
        .overlay(alignment: .top) { Rectangle().fill(Theme.border).frame(height: 1).padding(.leading, 6).offset(y: -4) }
        .modifier(FolderDropTarget(drop: drop, targeted: $targeted))
        .modifier(FolderContextMenu(enabled: hasActions) { folderActionsMenu })
        .textCase(nil)
        .plainListRow(insets: EdgeInsets(top: 10, leading: 8, bottom: 0, trailing: 8))
        .drawerProbe("drawer.folder.\(title)")
    }
}

private struct FolderContextMenu<MenuContent: View>: ViewModifier {
    let enabled: Bool
    @ViewBuilder let menu: () -> MenuContent
    func body(content: Content) -> some View { if enabled { content.contextMenu { menu() } } else { content } }
}

private struct FolderDropTarget: ViewModifier {
    let drop: FolderDrop?
    @Binding var targeted: Bool
    func body(content: Content) -> some View {
        if let drop { content.onDrop(of: [.apexConversation], delegate: FolderDropDelegate(drop: drop, targeted: $targeted)) } else { content }
    }
}

private struct WalletCard: View {
    let wallet: WalletInfo
    @State private var copied = false

    var body: some View {
        HStack(spacing: 8) {
            Button { if let url = wallet.portfolio { UIApplication.shared.open(url) } } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(L("Wallet de test ↗", "Test wallet ↗")).font(.caption.weight(.semibold)).foregroundStyle(Theme.sidebarSecondary)
                    Text(wallet.short).font(.footnote.monospaced()).foregroundStyle(Theme.text)
                }
                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L("Wallet de test, ouvrir sur DeBank", "Test wallet, open on DeBank"))
            Button {
                UIPasteboard.copyLocal(wallet.address); copied = true
                Task { try? await Task.sleep(nanoseconds: 1_500_000_000); copied = false }
            } label: {
                Text(copied ? "✓" : L("Copier", "Copy")).font(.caption.weight(.semibold))
                    .padding(.horizontal, 10).padding(.vertical, 5).background(Theme.bg, in: Capsule())
            }
            .buttonStyle(.plain).foregroundStyle(Theme.text)
            .accessibilityLabel(L("Copier l’adresse du wallet", "Copy the wallet address"))
        }
        .padding(.horizontal, 12).padding(.vertical, 8)
        .cardSurface(radius: 12)
    }
}

private struct UsagePanel: View {
    @Environment(AppStore.self) private var store
    @AppStorage("apex.usageDetailed") private var detailed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button { detailed.toggle(); Haptics.selection() } label: {
                HStack(spacing: 6) {
                    Image(systemName: "person.2").font(.caption2)
                    Text(L("Comptes", "Accounts")).font(.caption.weight(.semibold))
                    Text("\(store.accounts.count)").font(.caption2.monospacedDigit())
                    Spacer()
                    Image(systemName: detailed ? "chevron.down" : "chevron.up").font(.caption2.weight(.semibold))
                }
                .foregroundStyle(Theme.sidebarSecondary).frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(detailed ? L("Réduire les limites des comptes", "Collapse account limits") : L("Détailler les limites des comptes", "Expand account limits"))
            .accessibilityValue(detailed ? L("Déplié", "Expanded") : L("Replié", "Collapsed"))
            .accessibilityIdentifier("drawer.accounts.toggle")
            if detailed {
                TimelineView(.periodic(from: .now, by: 60)) { context in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(store.accounts) { a in
                                AccountUsageLine(account: a, detailed: true, now: context.date).accessibilityIdentifier("drawer.account.\(a.id)")
                            }
                            if store.accounts.isEmpty { Text(L("Aucun compte.", "No accounts.")).font(.caption).foregroundStyle(Theme.sidebarSecondary) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxHeight: 200)
                    .accessibilityIdentifier("drawer.accounts.list")
                }
            }
        }
        .padding(.horizontal, 18).padding(.top, 6).padding(.bottom, 4)
    }
}

private struct AccountUsageLine: View {
    let account: Account; let detailed: Bool; let now: Date

    var body: some View {
        let limited = account.usage?.isLimited ?? false
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                AccountBadge(account: account, size: 16).opacity(account.loggedIn ? 1 : 0.45)
                Text(account.label).font(.caption).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 4)
                if !account.loggedIn {
                    Text(L("non connecté", "signed out")).font(.caption2).foregroundStyle(Theme.sidebarSecondary)
                } else if limited {
                    Text(L("limite", "limit") + "\(account.limitResetsAt.map { " · " + Date(timeIntervalSince1970: $0).clockTime } ?? "")")
                        .font(.caption2.weight(.semibold)).foregroundStyle(Theme.danger)
                } else if account.isAPI {
                    Text(L("crédits API", "API credits")).font(.caption2).foregroundStyle(Theme.sidebarSecondary)
                } else if !detailed {
                    ForEach(account.gauges.prefix(2)) { g in
                        HStack(spacing: 4) {
                            Text(g.label).font(.caption2).foregroundStyle(Theme.sidebarSecondary)
                            UsageBar(value: g.value).frame(width: 30)
                            Text(g.value.map { "\(Int(($0 * 100).rounded()))%" } ?? "–").font(.caption2.monospacedDigit()).foregroundStyle(Theme.sidebarSecondary)
                                .frame(minWidth: 28, alignment: .trailing)
                        }
                    }
                }
            }
            if detailed && account.loggedIn && account.isAPI {
                Text(L("Clé API vérifiée · usage sur crédits, solde sur le Mac", "Verified API key · credit-based usage, balance on the Mac"))
                    .font(.caption2).foregroundStyle(Theme.sidebarSecondary).padding(.leading, 24)
            } else if detailed && account.loggedIn {
                ForEach(account.gauges) { g in
                    HStack(spacing: 8) {
                        Text(g.label).font(.caption2).foregroundStyle(Theme.sidebarSecondary).lineLimit(1).frame(width: 44, alignment: .leading)
                        UsageBar(value: g.value)
                        Text(g.value.map { "\(Int(($0 * 100).rounded()))%" } ?? "–").font(.caption2.monospacedDigit()).foregroundStyle(Theme.sidebarSecondary)
                            .lineLimit(1).frame(width: 34, alignment: .trailing)
                        Text(g.countdown(now: now) ?? "").font(.caption2.monospacedDigit()).foregroundStyle(Theme.sidebarSecondary)
                            .lineLimit(1).frame(width: 48, alignment: .trailing)
                    }
                    .padding(.leading, 24)
                    .accessibilityElement(children: .combine)
                }
                if account.usage == nil {
                    Text(L("Lecture en cours…", "Reading…")).font(.caption2).foregroundStyle(Theme.sidebarSecondary).padding(.leading, 24)
                }
            }
        }
    }
}

/// The Mac's usage bar: orange as it fills, red when full.
struct UsageBar: View {
    let value: Double?

    var body: some View {
        let v = min(1, max(0, value ?? 0))
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.border)
                Capsule().fill(v >= 1 ? Theme.danger : v >= 0.85 ? Theme.warn : Theme.accent)
                    .frame(width: max(v > 0 ? 3 : 0, geo.size.width * v))
            }
        }
        .frame(height: 4)
    }
}

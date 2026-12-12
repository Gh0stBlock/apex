// New conversation: the working folder (recent folders, then a browser of the home folder on the Mac).

import SwiftUI

struct NewConversationView: View {
    @Environment(AppStore.self) private var store
    @State private var browsing = false

    var body: some View {
        VStack(spacing: 14) {
            Spacer()
            if let p = store.pendingStart { PendingStartCard(pending: p) }
            Text(L("Nouvelle conversation", "New conversation")).font(.system(.title2, design: .serif).weight(.medium)).foregroundStyle(Theme.text)
            Menu {
                ForEach(store.prefs?.recentFolders ?? [], id: \.self) { f in
                    Button { store.newDraft.folder = f } label: { Label(f, systemImage: f == store.newDraft.folder ? "checkmark" : "folder") }
                }
                Divider()
                Button { browsing = true } label: { Label(L("Parcourir…", "Browse…"), systemImage: "folder.badge.gearshape") }
                    .accessibilityIdentifier("new.folder.browse")
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "folder")
                    Text(store.newDraft.folder ?? L("Choisir un dossier", "Choose a folder")).font(.footnote.monospaced()).lineLimit(1).truncationMode(.head)
                    Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                }
                .foregroundStyle(Theme.muted).padding(.horizontal, 12).padding(.vertical, 7)
                .capsuleSurface(lineWidth: 1).frame(minHeight: 44).contentShape(Rectangle())
            }
            .accessibilityIdentifier("new.folder")
            if let pid = store.newDraft.projectId, let p = store.projects?.first(where: { $0.id == pid }) {
                HStack(spacing: 6) {
                    Image(systemName: "square.stack.3d.up").font(.caption)
                    Text(L("Projet : ", "Project: ") + p.name).font(.footnote).lineLimit(1)
                    Button { store.newDraft.projectId = nil } label: { Image(systemName: "xmark.circle.fill").frame(width: 44, height: 44) }
                        .accessibilityLabel(L("Sans projet", "No project"))
                }
                .foregroundStyle(Theme.accent).padding(.horizontal, 12).padding(.vertical, 6).capsuleSurface(stroke: nil)
            }
            let category = store.newDraft.category.flatMap { store.acceptsStartCategory($0) ? $0 : nil }
            Menu {
                Button { store.newDraft.category = nil } label: { Label(L("Classement automatique", "Automatic category"), systemImage: category == nil ? "checkmark" : "sparkles") }
                ForEach(Categories.folders(store.prefs).filter { store.acceptsStartCategory($0.id) }, id: \.id) { c in
                    Button { store.newDraft.category = c.id } label: { Label(c.label, systemImage: category == c.id ? "checkmark" : "folder") }
                }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: category == nil ? "sparkles" : "folder.fill").font(.caption)
                    Text(category.map { Categories.label($0, prefs: store.prefs) } ?? L("Catégorie automatique", "Automatic category")).font(.footnote)
                    Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                }
                .foregroundStyle(category == nil ? Theme.faint : Theme.accent).padding(.horizontal, 12).padding(.vertical, 6).frame(minHeight: 44).contentShape(Rectangle())
            }
            Spacer(); Spacer()
        }
        .frame(maxWidth: .infinity).padding(.horizontal, 24)
        .sheet(isPresented: $browsing) { FolderPicker { store.newDraft.folder = $0 } }
    }
}

private struct PendingStartCard: View {
    @Environment(AppStore.self) private var store
    let pending: Outgoing
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(pending.state == .sending ? L("Démarrage…", "Starting…") : pending.state == .failed ? L("Démarrage à vérifier", "Start to check") : L("Démarrage incertain", "Start uncertain"),
                  systemImage: pending.state == .sending ? "hourglass" : "questionmark.circle")
                .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
            Text(pending.text).font(.footnote).foregroundStyle(Theme.muted).lineLimit(3)
            if let e = pending.error { Text(e).font(.caption).foregroundStyle(Theme.danger) }
            if pending.state == .unknown {
                HStack {
                    Button(L("Vérifier", "Check")) { busy = true; Task { await store.verifyStart(); busy = false } }.buttonStyle(.borderedProminent).tint(Theme.accent)
                    Button(L("Abandonner", "Give up")) { store.abandonStart() }.buttonStyle(.bordered).accessibilityIdentifier("pending.start.abandon")
                }
                .disabled(busy).font(.footnote)
            } else if pending.state == .failed {
                Button(L("Reprendre le texte", "Take the text back")) { store.abandonStart() }.buttonStyle(.bordered).font(.footnote)
            }
        }
        .padding(14).frame(maxWidth: .infinity, alignment: .leading).cardSurface()
    }
}

struct FolderPicker: View {
    @Environment(\.dismiss) private var dismiss
    let pick: (String) -> Void
    var body: some View {
        NavigationStack {
            FolderList(path: "~", pick: { pick($0); dismiss() })
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L("Annuler", "Cancel")) { dismiss() }.accessibilityIdentifier("folders.cancel") } }
        }
    }
}

private struct FolderList: View {
    @Environment(AppStore.self) private var store
    let path: String; let pick: (String) -> Void
    @State private var dirs: [Folder]?; @State private var failed = false; @State private var attempt = 0

    var body: some View {
        List {
            if path != "~" { Section { Button { pick(path) } label: { Label(L("Choisir ce dossier", "Choose this folder"), systemImage: "checkmark.circle") } } }
            Section {
                if let dirs {
                    if dirs.isEmpty { Text(L("Aucun sous-dossier.", "No subfolders.")).foregroundStyle(Theme.faint) }
                    ForEach(dirs) { d in NavigationLink(value: d.path) { Label(d.name, systemImage: "folder") } }
                } else if failed {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L("Impossible de lire les dossiers du Mac.", "Could not load folders from the Mac.")).foregroundStyle(Theme.muted)
                        Button(L("Réessayer", "Retry")) { attempt += 1 }.frame(minHeight: 44)
                    }
                    .accessibilityIdentifier("folders.failure")
                } else { ProgressView() }
            }
        }
        .navigationTitle(path == "~" ? L("Dossier personnel", "Home folder") : (path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: String.self) { FolderList(path: $0, pick: pick) }
        .task(id: attempt) {
            failed = false
            do { dirs = try await store.folders(path) }
            catch is CancellationError {}
            catch { if !Task.isCancelled { failed = true } }
        }
    }
}

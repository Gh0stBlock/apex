// Separate selection and expansion targets: folding a coordinator never opens its conversation.
// As on the Mac's sidebar: swipe right or long-press to mark read/unread, archive, delete, file,
// or drag onto a folder heading, between rows (manual order) or onto one (its group).

import SwiftUI
import UniformTypeIdentifiers

struct RowOrganizing {
    var dragged: () -> Summary?
    var plan: (_ source: Summary, _ target: Summary, _ zone: DropZone) -> [OrganizeChange]?
    var canGroup: (_ source: Summary, _ organizer: Summary) -> Bool
    var begin: (String) -> Void
    var perform: (_ payload: NSItemProvider?, _ sourceId: String, _ changes: [OrganizeChange]) -> Void

    static func payload(_ id: String) -> Data { Data("apex-conversation:\(id)".utf8) }
}

/// Stores row height outside SwiftUI state so scrolling doesn't cause double-layout passes.
private final class HeightBox { var value: CGFloat = 56 }

struct ConversationNavigationRow: View {
    @Environment(AppStore.self) private var store
    let entry: ConversationGroups.Entry
    var onOpen: (() -> Void)? = nil
    var onToggle: (() -> Void)? = nil
    var organizing: RowOrganizing? = nil
    var folderCatalog: FolderCatalog? = nil
    var selectedSummary: Summary? = nil
    var canGroupUnderSelected: Bool = false
    var now: Date? = nil
    var onRename: (() -> Void)? = nil
    var onDelete: (() -> Void)? = nil
    var onNewFolder: (() -> Void)? = nil
    @State private var hover: DropZone?
    @State private var heightBox = HeightBox()

    private var summary: Summary { entry.summary }
    private var ownUnread: Bool { store.isUnread(summary) }
    private var unread: Bool { ownUnread || entry.members.contains { store.isUnread($0) } }
    private var running: Bool { summary.navigationActivity.running || entry.members.contains { $0.navigationActivity.running } }
    private var attention: Bool { summary.navigationActivity.attention || entry.members.contains { $0.navigationActivity.attention } }
    private var selected: Bool { summary.id == (selectedSummary?.id ?? store.selected) }
    /// The open conversation is read again by presence, so it is never offered as unread.
    private var canToggleRead: Bool { ownUnread || (store.supportsOrganize && !selected) }
    private var catalog: FolderCatalog { folderCatalog ?? store.folderCatalog }

    private func toggleArchive() {
        Haptics.selection()
        Task { await store.organize(summary.id, [summary.archived ? .unarchive : .archive]) }
    }

    var body: some View {
        let refNow = now ?? Date()
        HStack(spacing: 0) {
            Button {
                Haptics.selection(); store.select(summary.id); onOpen?()
            } label: {
                HStack(spacing: 10) {
                    AccountBadge(account: store.account(summary.accountId), size: 20)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(summary.title).font(.body.weight(unread ? .semibold : .regular)).foregroundStyle(Theme.text).lineLimit(2)
                        Text("\((summary.folder as NSString).lastPathComponent) · \(Date(timeIntervalSince1970: summary.lastActivityAt / 1000).relative(to: refNow))")
                            .font(.footnote).foregroundStyle(Theme.sidebarSecondary).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    ZStack {
                        if attention {
                            Image(systemName: "hand.raised.fill").font(.footnote).foregroundStyle(Theme.warn)
                                .accessibilityLabel(L("Action requise dans cette conversation ou son groupe", "Action needed in this conversation or its group"))
                        } else if running {
                            ProgressView().controlSize(.small).accessibilityLabel(L("Travail en cours", "Work in progress"))
                        } else if unread {
                            Circle().fill(Theme.accent).frame(width: 9, height: 9).accessibilityLabel(L("Non lu", "Unread"))
                        } else if summary.pinned || summary.pinnedInFolder == true {
                            Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Theme.sidebarSecondary).accessibilityLabel(L("Épinglée", "Pinned"))
                        }
                    }
                    .frame(width: 20, height: 22)
                }
                .padding(.leading, 12).padding(.trailing, 8).padding(.vertical, 9)
                .frame(minHeight: 52).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("conversation.\(summary.id)")
            .accessibilityAddTraits(selected ? .isSelected : [])
            if !entry.members.isEmpty, let onToggle {
                Button(action: onToggle) {
                    HStack(spacing: 4) {
                        Text("\(entry.members.count)").font(.footnote.monospacedDigit()).lineLimit(1).minimumScaleFactor(0.75)
                        Image(systemName: entry.expanded ? "chevron.down" : "chevron.right").font(.caption.weight(.semibold))
                    }
                    .foregroundStyle(Theme.sidebarSecondary).frame(width: 52, height: 52).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("group.toggle.\(summary.id)")
                .accessibilityLabel(L("\(entry.expanded ? "Replier" : "Déplier") le groupe de \(summary.title), \(entry.members.count) sous-conversations",
                                      "\(entry.expanded ? "Collapse" : "Expand") \(summary.title)'s group, \(entry.members.count) conversations"))
                .accessibilityValue(entry.expanded ? L("Déplié", "Expanded") : L("Replié", "Collapsed"))
            }
        }
        .background(selected ? Theme.selection : .clear, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(alignment: .leading) {
            if selected { Capsule().fill(Theme.accent).frame(width: 3).padding(.vertical, 10) }
            else if entry.depth > 0 { RoundedRectangle(cornerRadius: 1).fill(Theme.borderStrong).frame(width: 2).padding(.vertical, 8) }
        }
        .overlay { DropIndicator(zone: hover) }
        .padding(.leading, CGFloat(min(entry.depth, 5)) * 14).padding(.horizontal, 4)
        .contentShape(.dragPreview, RoundedRectangle(cornerRadius: 10, style: .continuous))
        .contextMenu { menu }
        .swipeActions(edge: .leading, allowsFullSwipe: true) {
            if canToggleRead {
                Button { store.setRead(summary.id, read: ownUnread) } label: {
                    Label(ownUnread ? L("Lu", "Read") : L("Non lu", "Unread"), systemImage: ownUnread ? "envelope.open" : "envelope.badge")
                }
                .tint(ownUnread ? Theme.ok : Theme.accent)
            }
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if store.supportsDeleteConversation, let onDelete {
                Button(role: .destructive) { Haptics.selection(); onDelete() } label: { Label(L("Supprimer", "Delete"), systemImage: "trash") }
            }
            if store.supportsConversationManage {
                Button(action: toggleArchive) {
                    Label(summary.archived ? L("Désarchiver", "Unarchive") : L("Archiver", "Archive"),
                          systemImage: summary.archived ? "tray.and.arrow.up" : "archivebox")
                }
                .tint(Theme.sidebarSecondary)
            }
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { heightBox.value = $0 }
        .modifier(RowDragDrop(summary: summary, organizing: organizing, height: { heightBox.value }, hover: $hover))
        .drawerProbe("drawer.row.\(summary.id)")
    }

    @ViewBuilder private var menu: some View {
        if canToggleRead {
            Button { store.setRead(summary.id, read: ownUnread) } label: {
                Label(ownUnread ? L("Marquer comme lu", "Mark as read") : L("Marquer comme non lu", "Mark as unread"), systemImage: ownUnread ? "envelope.open" : "envelope.badge")
            }
        }
        if store.supportsConversationManage {
            Button { Haptics.selection(); Task { await store.organize(summary.id, [summary.pinned ? .unpin : .pin]) } } label: {
                Label(summary.pinned ? L("Désépingler", "Unpin") : L("Épingler", "Pin"), systemImage: summary.pinned ? "pin.slash" : "pin")
            }
            if store.supportsFolderPins, !summary.pinned {
                let on = summary.pinnedInFolder == true, grouped = summary.coordinatorId != nil
                Button { Haptics.selection(); Task { await store.organize(summary.id, [on ? .unpinInFolder : .pinInFolder]) } } label: {
                    Label(on ? (grouped ? L("Désépingler du groupe", "Unpin from group") : L("Désépingler du dossier", "Unpin from folder"))
                             : (grouped ? L("Épingler en haut du groupe", "Pin to top of group") : L("Épingler en haut du dossier", "Pin to top of folder")),
                          systemImage: on ? "pin.slash" : "arrow.up.to.line")
                }
            }
            if let onRename { Button(action: onRename) { Label(L("Renommer", "Rename"), systemImage: "pencil") } }
        }
        if store.supportsOrganize {
            let current = summary.pinned || summary.coordinatorId != nil ? nil : catalog.folder(of: summary)
            Menu {
                ForEach(catalog.all, id: \.id) { folder in
                    Button { Task { await store.organize(summary.id, [.folder(folder.id)]) } } label: {
                        Label(folder.label, systemImage: current == folder.id ? "checkmark" : "folder")
                    }
                    .disabled(current == folder.id)
                }
                if store.supportsConversationManage {
                    Divider()
                    Button { Task { await store.organize(summary.id, [.autoFolder]) } } label: {
                        Label(L("Classement automatique", "Automatic category"), systemImage: "sparkles")
                    }
                }
                if store.supportsManageFolders, let onNewFolder {
                    Divider()
                    Button(action: onNewFolder) { Label(L("Nouveau dossier…", "New folder…"), systemImage: "folder.badge.plus") }
                }
            } label: { Label(L("Classer dans", "Move to"), systemImage: "folder") }
            if organizing != nil, canGroupUnderSelected, let open = selectedSummary {
                Button { Task { await store.organize(summary.id, [.group(organizerId: open.id)]) } } label: {
                    Label(L("Ranger sous « \(open.title.prefix(36)) »", "Group under “\(open.title.prefix(36))”"), systemImage: "arrow.turn.down.right")
                }
            }
            if summary.coordinatorId != nil {
                Button { Task { await store.organize(summary.id, [.group(organizerId: nil)]) } } label: {
                    Label(L("Sortir du groupe", "Move out of the group"), systemImage: "arrow.turn.up.left")
                }
            }
        }
        if store.supportsConversationManage {
            Button(action: toggleArchive) {
                Label(summary.archived ? L("Désarchiver", "Unarchive") : L("Archiver", "Archive"),
                      systemImage: summary.archived ? "tray.and.arrow.up" : "archivebox")
            }
        }
        if store.supportsDeleteConversation, let onDelete {
            Divider()
            Button(role: .destructive, action: onDelete) { Label(L("Supprimer d’Apex", "Delete from Apex"), systemImage: "trash") }
        }
    }
}

private struct DropIndicator: View {
    let zone: DropZone?

    var body: some View {
        switch zone {
        case .inside:
            Color.clear.dropHighlight(true).allowsHitTesting(false)
        case .before, .after:
            VStack(spacing: 0) {
                if zone == .after { Spacer(minLength: 0) }
                HStack(spacing: 0) {
                    Circle().stroke(Theme.accent, lineWidth: 2).frame(width: 8, height: 8)
                    Rectangle().fill(Theme.accent).frame(height: 3)
                }
                .offset(y: zone == .before ? -3 : 3)
                if zone == .before { Spacer(minLength: 0) }
            }
            .allowsHitTesting(false)
        case nil: EmptyView()
        }
    }
}

private struct RowDragDrop: ViewModifier {
    let summary: Summary; let organizing: RowOrganizing?; let height: () -> CGFloat; @Binding var hover: DropZone?

    func body(content: Content) -> some View {
        if let organizing {
            content.onDrag {
                organizing.begin(summary.id)
                let provider = NSItemProvider(), payload = RowOrganizing.payload(summary.id)
                provider.registerDataRepresentation(forTypeIdentifier: UTType.apexConversation.identifier, visibility: .ownProcess) { $0(payload, nil); return nil }
                return provider
            } preview: {
                Label(summary.title, systemImage: "bubble.left")
                    .font(.subheadline.weight(.medium)).foregroundStyle(Theme.text).lineLimit(1)
                    .padding(.horizontal, 14).padding(.vertical, 10).frame(maxWidth: 280, alignment: .leading)
                    .cardSurface(stroke: nil, radius: 12)
            }
            .onDrop(of: [.apexConversation], delegate: RowDropDelegate(target: summary, organizing: organizing, height: height, hover: $hover))
        } else { content }
    }
}

private struct RowDropDelegate: DropDelegate {
    let target: Summary; let organizing: RowOrganizing; let height: () -> CGFloat; @Binding var hover: DropZone?

    private func resolve(_ info: DropInfo) -> (zone: DropZone, changes: [OrganizeChange])? {
        let h = height()
        guard let source = organizing.dragged(), let zone = Organizing.zone(y: Double(info.location.y), height: Double(h)) else { return nil }
        if let changes = organizing.plan(source, target, zone) { return (zone, changes) }
        guard zone == .inside else { return nil }
        let edge: DropZone = info.location.y < h / 2 ? .before : .after
        guard let changes = organizing.plan(source, target, edge), changes.count == 1, case .move = changes[0] else { return nil }
        return (edge, changes)
    }

    func validateDrop(info: DropInfo) -> Bool { info.hasItemsConforming(to: [.apexConversation]) && organizing.dragged() != nil }
    func dropExited(info: DropInfo) { hover = nil }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        let next = resolve(info)?.zone
        if next != hover { hover = next; if next != nil { Haptics.selection() } }
        return DropProposal(operation: next == nil ? .forbidden : .move)
    }

    func performDrop(info: DropInfo) -> Bool {
        defer { hover = nil }
        guard let source = organizing.dragged(), let plan = resolve(info) else { return false }
        organizing.perform(info.itemProviders(for: [.apexConversation]).first, source.id, plan.changes)
        return true
    }
}

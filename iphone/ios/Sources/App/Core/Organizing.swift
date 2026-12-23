// Organizing the conversation list from the phone with the Mac sidebar's own rules
// (shared/conversationOrder.ts and shared/coordination.ts): a manual order lives inside one folder,
// the pins or one group; a conversation is never grouped under itself or one of its descendants.
// The Mac checks every change again; these rules only decide what the drawer offers and shows at once.

import Foundation
import UniformTypeIdentifiers

extension UTType {
    /// The drawer's drag item: private to this process, so no text field or other app takes it.
    static let apexConversation = UTType(exportedAs: "com.apex.mobile.conversation-reference", conformingTo: .data)
}

/// Where a dragged conversation lands on a row: above it, under it as a group, or below it.
enum DropZone: Equatable, Sendable {
    case before, inside, after
}

/// One organizing change, as sent to the Mac's `organize` call.
enum OrganizeChange: Equatable, Sendable {
    case read
    case unread
    case folder(String)
    case autoFolder
    case pin
    case unpin
    case pinInFolder
    case unpinInFolder
    case archive
    case unarchive
    case rename(String)
    case move(targetId: String, before: Bool)
    case group(organizerId: String?)

    var wire: [String: Any] {
        switch self {
        case .read: return ["action": "read"]
        case .unread: return ["action": "unread"]
        case .folder(let id): return ["action": "folder", "folder": id]
        case .autoFolder: return ["action": "autoFolder"]
        case .pin: return ["action": "pin"]
        case .unpin: return ["action": "unpin"]
        case .pinInFolder: return ["action": "pinInFolder"]
        case .unpinInFolder: return ["action": "unpinInFolder"]
        case .archive: return ["action": "archive"]
        case .unarchive: return ["action": "unarchive"]
        case .rename(let title): return ["action": "rename", "title": title]
        case .move(let target, let before): return ["action": "move", "targetId": target, "placement": before ? "before" : "after"]
        case .group(let organizer): return ["action": "group", "organizerId": organizer.map { $0 as Any } ?? NSNull()]
        }
    }
}

/// One sidebar folder change, as sent to the Mac's `folders` call.
enum FolderChange: Equatable, Sendable {
    case create(name: String)
    case rename(folderId: String, name: String)
    case remove(folderId: String)
    case resetOrder(folderId: String, archived: Bool)

    var wire: [String: Any] {
        switch self {
        case .create(let name): return ["action": "create", "name": name]
        case .rename(let folderId, let name): return ["action": "rename", "folderId": folderId, "name": name]
        case .remove(let folderId): return ["action": "remove", "folderId": folderId]
        case .resetOrder(let folderId, let archived): return ["action": "resetOrder", "folderId": folderId, "archived": archived]
        }
    }
}

enum Organizing {
    /// The Mac's order section: the conversation's group, the pins, or its folder.
    static func section(_ s: Summary, prefs: Prefs?) -> String {
        if let organizer = s.coordinatorId { return "group:\(organizer)" }
        return s.pinned ? "pinned" : Categories.folder(of: s, prefs: prefs)
    }

    static func orderKey(_ s: Summary, prefs: Prefs?) -> String {
        "\(s.archived ? "archived" : "active"):\(section(s, prefs: prefs))"
    }

    /// The finger's zone on a row of `height` points: the middle groups, the outer thirds insert
    /// (wider than the Mac's quarters, for a fingertip).
    static func zone(y: Double, height: Double) -> DropZone? {
        guard y.isFinite, height.isFinite, height > 0, y >= 0, y <= height else { return nil }
        let p = y / height
        return p < 0.3 ? .before : p > 0.7 ? .after : .inside
    }

    /// The Mac's `canGroupConversation` over its raw links (every `coordinatorId`, pinned or not,
    /// in either view): same view, never under itself or one of its own descendants.
    static func canGroup(_ source: Summary, under target: Summary, sessions: [Summary]) -> Bool {
        guard source.id != target.id, source.archived == target.archived else { return false }
        var parents: [String: String] = [:]
        for s in sessions { if let p = s.coordinatorId, p != s.id, parents[s.id] == nil { parents[s.id] = p } }
        var seen: Set<String> = []
        var current: String? = target.id
        while let id = current {
            if id == source.id || !seen.insert(id).inserted || seen.count > 64 { return false }
            current = parents[id]
        }
        return true
    }

    /// What dropping `source` on the row of `target` does, or nil when the Mac would refuse it.
    /// Between rows of another folder, the conversation is filed there first. Inside a group the Mac
    /// keeps no manual order: dropping between its rows joins the group.
    static func plan(_ source: Summary, onto target: Summary, zone: DropZone, tree: ConversationGroups, sessions: [Summary], prefs: Prefs?, canPin: Bool = false) -> [OrganizeChange]? {
        guard source.id != target.id, source.archived == target.archived else { return nil }
        if zone == .inside {
            guard source.coordinatorId != target.id, canGroup(source, under: target, sessions: sessions) else { return nil }
            return [.group(organizerId: target.id)]
        }
        if tree.nested.contains(target.id), let organizer = target.coordinatorId {
            guard source.coordinatorId != organizer, let parent = sessions.first(where: { $0.id == organizer }),
                  canGroup(source, under: parent, sessions: sessions) else { return nil }
            return [.group(organizerId: organizer)]
        }
        // A detached group member cannot receive cross-section drops.
        if target.coordinatorId != nil { return nil }
        let move = OrganizeChange.move(targetId: target.id, before: zone == .before)
        if section(source, prefs: prefs) == section(target, prefs: prefs) { return [move] }
        if target.pinned { return canPin ? [.pin, move] : nil }
        return [.folder(Categories.folder(of: target, prefs: prefs)), move]
    }

    /// Dropping on the Pinned heading; nil when already pinned.
    static func pinPlan(_ source: Summary) -> [OrganizeChange]? {
        source.pinned ? nil : [.pin]
    }

    /// Dropping on a folder heading; nil when the conversation already sits there at the top level.
    static func folderPlan(_ source: Summary, folder: String, prefs: Prefs?) -> [OrganizeChange]? {
        if !source.pinned && source.coordinatorId == nil && Categories.folder(of: source, prefs: prefs) == folder { return nil }
        return [.folder(folder)]
    }

    /// The Mac's `moveConversationOrder`, against the full latest section (never a filtered page).
    static func moved(_ sessions: [Summary], orders: [String: [String]], id: String, targetId: String, before: Bool, prefs: Prefs?) -> [String: [String]]? {
        guard let source = sessions.first(where: { $0.id == id }), let target = sessions.first(where: { $0.id == targetId }),
              source.archived == target.archived, section(source, prefs: prefs) == section(target, prefs: prefs) else { return nil }
        if id == targetId { return orders }
        let key = orderKey(target, prefs: prefs)
        let members = sessions.filter { $0.archived == target.archived && section($0, prefs: prefs) == section(target, prefs: prefs) }
        var ids = Ordering.ordered(members, orders[key]).map(\.id).filter { $0 != id }
        guard let index = ids.firstIndex(of: targetId) else { return nil }
        ids.insert(id, at: before ? index : index + 1)
        var next = orders
        next[key] = ids
        return next
    }

    /// Shows an accepted change at once; the Mac's next catalog or preferences event stays authoritative.
    static func apply(_ change: OrganizeChange, to id: String, sessions: inout [Summary], prefs: inout Prefs?) {
        guard let i = sessions.firstIndex(where: { $0.id == id }) else { return }
        switch change {
        case .read: sessions[i].unread = false
        case .unread: sessions[i].unread = true
        case .folder(let folder):
            sessions[i].pinned = false
            sessions[i].coordinatorId = nil
            if Categories.isBuiltIn(folder, prefs: prefs) { sessions[i].category = folder; sessions[i].folderId = nil } else { sessions[i].folderId = folder }
        case .autoFolder:
            sessions[i].folderId = nil
        case .pin:
            sessions[i].pinned = true
            sessions[i].pinnedInFolder = nil
            sessions[i].coordinatorId = nil
        case .unpin:
            sessions[i].pinned = false
        case .pinInFolder, .unpinInFolder:
            sessions[i].pinnedInFolder = change == .pinInFolder ? true : nil
        case .archive:
            sessions[i].archived = true
        case .unarchive:
            sessions[i].archived = false
        case .rename(let title):
            sessions[i].title = title
        case .group(let organizer):
            sessions[i].coordinatorId = organizer
            if organizer != nil { sessions[i].pinned = false }
        case .move(let target, let before):
            guard var p = prefs, let next = moved(sessions, orders: p.conversationOrders ?? [:], id: id, targetId: target, before: before, prefs: p) else { return }
            p.conversationOrders = next
            prefs = p
        }
    }

    /// The Mac's manual orders of groups in one view, keyed by organizer.
    static func groupOrders(_ prefs: Prefs?, archived: Bool) -> [String: [String]] {
        let prefix = "\(archived ? "archived" : "active"):group:"
        var out: [String: [String]] = [:]
        for (key, ids) in prefs?.conversationOrders ?? [:] where key.hasPrefix(prefix) { out[String(key.dropFirst(prefix.count))] = ids }
        return out
    }
}

// Local cache for an instant first screen and offline reading (SECURITY.md section 10): files in
// Application Support with complete data protection (unreadable while the phone is locked),
// excluded from backups. Conversation content only, never keys.

import Foundation

struct CachedState: Codable {
    var accounts: [Account]; var prefs: Prefs?; var sessions: [Summary]
    var lastOnline: Date?; var selected: String?; var pendingStart: Outgoing?
    var pendingConversations: [String]?; var wallet: WalletInfo?; var projects: [Project]?
    var conversationMedia: Bool?; var consumedDraftRevisions: [String: UInt64]?
    /// (v3.13) Persisted sync cursor so cold app launches can resume via delta bootstrap in <5 ms.
    var seq: Int?; var epoch: String?; var deltaBootstrap: Bool?
}

struct CachedConversation: Codable { var items: [ChatItem]; var status: String; var outgoing: [Outgoing] }

enum Cache {
    #if APEX_LOGIC_TESTS
    static var testingDirectory: URL?
    #endif
    // Split locks prevent background image/draft writes from priority-inverting main-thread reads.
    // `wipeEpoch` increments only on `wipe()`, so concurrent image downloads never abort each other.
    private static let storageLock = NSRecursiveLock()
    private static let imageLock = NSRecursiveLock()
    private static let draftsLock = NSRecursiveLock()
    private static let writeQueue = DispatchQueue(label: "com.apex.mobile.cache", qos: .utility)
    nonisolated(unsafe) private static var storageRevision: UInt64 = 0
    nonisolated(unsafe) private static var wipeCounter: UInt64 = 0
    nonisolated(unsafe) private static var draftRevision: UInt64 = 0
    nonisolated(unsafe) private static var asyncStateGen: UInt64 = 0

    static var revision: UInt64 { storageLock.withLock { storageRevision } }
    static var wipeEpoch: UInt64 { storageLock.withLock { wipeCounter } }

    static func maintain(revision expected: UInt64, alive: Set<String>?, protect: Set<String>, bodies: Set<String>) {
        let ok: Bool = storageLock.withLock {
            guard expected == storageRevision else { return false }
            if let alive { prune(alive: alive, protect: protect) }
            pruneBodies(keep: bodies)
            return true
        }
        if ok { imageLock.withLock { pruneImages() } }
    }

    private static func excludeFromBackup(_ url: URL) throws {
        var u = url, values = URLResourceValues()
        values.isExcludedFromBackup = true
        try u.setResourceValues(values)
    }

    private static func writeProtected(_ data: Data, to url: URL, requireExclude: Bool = false) throws {
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        if requireExclude { try excludeFromBackup(url) } else { try? excludeFromBackup(url) }
    }

    private static var dir: URL {
        #if APEX_LOGIC_TESTS
        if let testingDirectory {
            try? FileManager.default.createDirectory(at: testingDirectory, withIntermediateDirectories: true)
            return testingDirectory
        }
        #endif
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("cache", isDirectory: true)
        if !FileManager.default.fileExists(atPath: base.path) {
            try? FileManager.default.createDirectory(at: base, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
            try? excludeFromBackup(base)
        }
        return base
    }

    private static func writeStrict<T: Encodable>(_ value: T, _ name: String) throws {
        try storageLock.withLock {
            try writeProtected(try JSONEncoder().encode(value), to: dir.appendingPathComponent(name))
            storageRevision &+= 1
        }
    }

    private static func read<T: Decodable>(_ type: T.Type, _ name: String) -> T? {
        storageLock.withLock {
            guard let data = try? Data(contentsOf: dir.appendingPathComponent(name)) else { return nil }
            return try? JSONDecoder().decode(T.self, from: data)
        }
    }

    private static func saveAsync<T: Encodable & Sendable>(_ value: T, name: String, stateGen: UInt64? = nil) {
        let epoch = wipeEpoch
        let valid: () -> Bool = { epoch == wipeCounter && (stateGen == nil || stateGen == asyncStateGen) }
        writeQueue.async {
            guard storageLock.withLock(valid), let data = try? JSONEncoder().encode(value) else { return }
            storageLock.withLock {
                guard valid(), (try? writeProtected(data, to: dir.appendingPathComponent(name))) != nil else { return }
                storageRevision &+= 1
            }
        }
    }

    static func saveState(_ s: CachedState) { try? writeStrict(s, "state.json") }
    static func saveStateAsync(_ s: CachedState) {
        let gen: UInt64 = storageLock.withLock { asyncStateGen &+= 1; return asyncStateGen }
        saveAsync(s, name: "state.json", stateGen: gen)
    }
    static func saveStateStrict(_ s: CachedState) throws { try writeStrict(s, "state.json") }
    static func loadState() -> CachedState? { read(CachedState.self, "state.json") }

    static func nextDraftWrite() -> UInt64 { draftsLock.withLock { draftRevision &+= 1; return draftRevision } }

    static func saveDrafts(_ archive: ComposerArchive, revision: UInt64) throws {
        guard archive.isValid else { throw CocoaError(.fileWriteOutOfSpace) }
        let data = try JSONEncoder().encode(archive)
        try draftsLock.withLock {
            guard revision == draftRevision else { throw CancellationError() }
            try writeProtected(data, to: dir.appendingPathComponent("drafts.json"), requireExclude: true)
        }
    }

    static func loadDrafts(binding: String) -> ComposerArchive? {
        draftsLock.withLock {
            let url = dir.appendingPathComponent("drafts.json")
            guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size <= 180 * 1024 * 1024,
                  let data = try? Data(contentsOf: url),
                  let value = try? JSONDecoder().decode(ComposerArchive.self, from: data),
                  value.binding == binding, value.isValid else { return nil }
            return value
        }
    }

    private static func safeName(_ id: String) -> String { "conv-" + Data(id.utf8).sha256.hex.prefix(32) + ".json" }

    static func saveConversation(_ id: String, _ c: CachedConversation) { try? saveConversationStrict(id, c) }
    static func saveConversationAsync(_ id: String, _ c: CachedConversation) {
        var trimmed = c; trimmed.items = keptItems(c.items)
        saveAsync(trimmed, name: safeName(id))
    }
    static func saveConversationStrict(_ id: String, _ c: CachedConversation) throws {
        var trimmed = c; trimmed.items = keptItems(c.items)
        try writeStrict(trimmed, safeName(id))
    }

    /// The last 80 items, reaching back (up to 400) to the user message that starts their turn.
    static func keptItems(_ items: [ChatItem], last: Int = 80, cap: Int = 400) -> [ChatItem] {
        guard items.count > last else { return items }
        var start = items.count - last
        let floor = max(0, items.count - cap)
        while start > floor, items[start].kind != "user" { start -= 1 }
        return Array(items[start...])
    }

    static func loadConversation(_ id: String) -> CachedConversation? { read(CachedConversation.self, safeName(id)) }

    // MARK: message images (loaded on request; Complete protection, excluded from backup)

    private static func imageURL(_ sha: String) -> URL { dir.appendingPathComponent("img-" + sha.prefix(64) + ".bin") }

    static func saveImage(_ sha: String, _ data: Data, expectedEpoch: UInt64? = nil) {
        imageLock.withLock {
            if let expectedEpoch, expectedEpoch != wipeEpoch { return }
            try? writeProtected(data, to: imageURL(sha))
        }
    }

    static func saveImage(_ sha: String, _ data: Data, expectedRevision: UInt64) {
        storageLock.withLock {
            guard expectedRevision == storageRevision else { return }
            saveImage(sha, data, expectedEpoch: wipeCounter)
        }
    }

    static func loadImage(_ sha: String) -> Data? { imageLock.withLock { try? Data(contentsOf: imageURL(sha)) } }

    private static func pruneOldest(prefix: String, keep: Int, protect: Set<String> = []) {
        let fm = FileManager.default
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) else { return }
        let dated = files.filter { $0.lastPathComponent.hasPrefix(prefix) && !protect.contains($0.lastPathComponent) }.map {
            ($0, (try? $0.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast)
        }.sorted { $0.1 > $1.1 }
        for (f, _) in dated.dropFirst(keep) { try? fm.removeItem(at: f) }
    }

    static func pruneImages(keep: Int = 120) { pruneOldest(prefix: "img-", keep: keep) }

    // MARK: frozen request bodies (one file each, written once)

    private static func bodyURL(_ operationId: String) -> URL {
        dir.appendingPathComponent("body-" + Data(operationId.utf8).sha256.hex.prefix(32) + ".bin")
    }

    static func saveBody(_ operationId: String, _ body: Data) throws {
        try storageLock.withLock {
            try writeProtected(body, to: bodyURL(operationId))
            storageRevision &+= 1
        }
    }

    static func pruneBodies(keep operationIds: Set<String>) {
        let fm = FileManager.default, names = Set(operationIds.map { bodyURL($0).lastPathComponent })
        guard let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) else { return }
        for f in files where f.lastPathComponent.hasPrefix("body-") && !names.contains(f.lastPathComponent) { try? fm.removeItem(at: f) }
    }

    static func loadBody(_ operationId: String) -> Data? { storageLock.withLock { try? Data(contentsOf: bodyURL(operationId)) } }

    static func deleteBody(_ operationId: String) {
        storageLock.withLock { storageRevision &+= 1; try? FileManager.default.removeItem(at: bodyURL(operationId)) }
    }

    static func prune(keep: Int = 60, alive: Set<String>? = nil, protect: Set<String> = []) {
        let fm = FileManager.default, kept = Set(protect.map(safeName))
        if let alive {
            let names = Set(alive.map(safeName)).union(kept)
            if let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                for f in files where f.lastPathComponent.hasPrefix("conv-") && !names.contains(f.lastPathComponent) { try? fm.removeItem(at: f) }
            }
        }
        pruneOldest(prefix: "conv-", keep: keep, protect: kept)
    }

    static func wipe() {
        storageLock.withLock {
            imageLock.withLock {
                draftsLock.withLock {
                    storageRevision &+= 1; wipeCounter &+= 1; draftRevision &+= 1; asyncStateGen &+= 1
                    try? FileManager.default.removeItem(at: dir)
                }
            }
        }
    }

    // MARK: install marker (a reinstall must not reuse surviving Keychain items)

    private static var marker: URL {
        #if APEX_LOGIC_TESTS
        if let testingDirectory { return testingDirectory.appendingPathComponent(".installed") }
        #endif
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent(".installed")
    }

    static func isFreshInstall() -> Bool { !FileManager.default.fileExists(atPath: marker.path) }

    static func markInstalled() {
        let fm = FileManager.default
        try? fm.createDirectory(at: marker.deletingLastPathComponent(), withIntermediateDirectories: true)
        fm.createFile(atPath: marker.path, contents: Data(), attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        try? excludeFromBackup(marker)
    }
}

// Pairing-bound media cache. Complete-protected, excluded from backup, bounded and wiped on unpair.
import Foundation

enum MediaCache {
    private static let lock = NSRecursiveLock()
    nonisolated(unsafe) private static var binding: String?
    nonisolated(unsafe) private static var generation: UInt64 = 0
    nonisolated(unsafe) private static var writesSincePrune = 0
    #if APEX_LOGIC_TESTS
    nonisolated(unsafe) static var testingDirectory: URL?
    #endif
    static var epoch: UInt64 { lock.withLock { generation } }

    static func bind(_ identity: String) {
        lock.withLock {
            let next = Data(identity.utf8).sha256.hex
            if binding != next { generation &+= 1; binding = next }
        }
    }

    private static var root: URL {
        #if APEX_LOGIC_TESTS
        if let testingDirectory { return testingDirectory }
        #endif
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("conversation-media", isDirectory: true)
    }

    private static func directory() throws -> URL {
        guard let binding else { throw ConversationMediaError.unavailable }
        var path = root.appendingPathComponent(binding, isDirectory: true)
        try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try path.setResourceValues(values)
        return path
    }

    private static func key(_ conversation: String, _ id: String) -> String { Data((conversation + "\0" + id).utf8).sha256.hex }
    private static func fileName(_ c: String, _ ref: ConversationMedia) -> String { "file-" + key(c, ref.id) + "." + (ref.fileExtension ?? "bin") }

    private static func writeEntry(_ data: Data, named: String, epoch: UInt64) throws {
        try lock.withLock {
            guard epoch == generation else { throw CancellationError() }
            let dir = try directory()
            try data.write(to: dir.appendingPathComponent(named), options: [.atomic, .completeFileProtection])
            writesSincePrune += 1
            if writesSincePrune >= 16 { writesSincePrune = 0; prune(dir) }
        }
    }

    static func manifest(_ c: String, item: String, text: String, serverEpoch: String? = nil) -> [ConversationMedia]? {
        lock.withLock {
            guard let dir = try? directory(), let data = try? Data(contentsOf: dir.appendingPathComponent("manifest-" + key(c, item + "\0" + text) + ".json")),
                  let manifest = try? JSONDecoder().decode(ConversationMediaManifest.self, from: data) else { return nil }
            return manifest.usableItems(forEpoch: serverEpoch)
        }
    }

    static func saveManifest(_ refs: [ConversationMedia], conversation: String, item: String, text: String, epoch: UInt64, serverEpoch: String? = nil) throws {
        let manifest = ConversationMediaManifest(items: refs, serverEpoch: serverEpoch)
        guard manifest.isValid else { throw ConversationMediaError.invalidDownload }
        try writeEntry(try JSONEncoder().encode(manifest), named: "manifest-" + key(conversation, item + "\0" + text) + ".json", epoch: epoch)
    }

    static func preview(_ c: String, _ ref: ConversationMedia) -> Data? {
        lock.withLock { (try? directory()).flatMap { try? Data(contentsOf: $0.appendingPathComponent("preview-" + key(c, ref.id) + ".bin")) } }
    }

    static func savePreview(_ data: Data, conversation: String, ref: ConversationMedia, epoch: UInt64) throws {
        guard data.count <= 8 * 1024 * 1024, ref.isValid else { throw ConversationMediaError.invalidDownload }
        try writeEntry(data, named: "preview-" + key(conversation, ref.id) + ".bin", epoch: epoch)
    }

    static func file(_ c: String, _ ref: ConversationMedia) -> URL? {
        lock.withLock {
            guard ref.isValid, let dir = try? directory() else { return nil }
            let url = dir.appendingPathComponent(fileName(c, ref))
            guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
                  attrs[.type] as? FileAttributeType == .typeRegular, (attrs[.size] as? NSNumber)?.intValue == ref.size else { return nil }
            try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: url.path)
            return url
        }
    }

    static func begin(_ c: String, ref: ConversationMedia, epoch: UInt64) throws -> URL {
        try lock.withLock {
            guard epoch == generation, ref.isValid, ref.available else { throw ConversationMediaError.unavailable }
            let url = try directory().appendingPathComponent("part-" + UUID().uuidString)
            guard FileManager.default.createFile(atPath: url.path, contents: nil, attributes: [.protectionKey: FileProtectionType.complete]) else { throw ConversationMediaError.invalidDownload }
            return url
        }
    }

    static func commit(_ part: URL, conversation: String, ref: ConversationMedia, epoch: UInt64) throws -> URL {
        try lock.withLock {
            guard epoch == generation else { throw CancellationError() }
            let dir = try directory()
            guard part.deletingLastPathComponent() == dir,
                  (try FileManager.default.attributesOfItem(atPath: part.path)[.size] as? NSNumber)?.intValue == ref.size else { throw ConversationMediaError.invalidDownload }
            let target = dir.appendingPathComponent(fileName(conversation, ref))
            if FileManager.default.fileExists(atPath: target.path) { try FileManager.default.removeItem(at: target) }
            try FileManager.default.moveItem(at: part, to: target)
            prune(dir, protecting: target)
            return target
        }
    }

    static func pruneNow() { lock.withLock { writesSincePrune = 0; if let dir = try? directory() { prune(dir) } } }

    private static func prune(_ dir: URL, protecting: URL? = nil) {
        let fm = FileManager.default, now = Date()
        guard let urls = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey, .fileSizeKey]) else { return }
        var finished: [(url: URL, date: Date, size: Int)] = []
        for url in urls {
            let rv = try? url.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
            let date = rv?.contentModificationDate ?? .distantPast
            if url.lastPathComponent.hasPrefix("part-") { if now.timeIntervalSince(date) > 3600 { try? fm.removeItem(at: url) } }
            else { finished.append((url, date, rv?.fileSize ?? 0)) }
        }
        finished.sort { $0.date > $1.date }
        var bytes = 0
        for (index, item) in finished.enumerated() {
            bytes += item.size
            if (index >= 200 || bytes > 600 * 1024 * 1024), item.url != protecting { try? fm.removeItem(at: item.url) }
        }
    }

    static func wipe() { lock.withLock { generation &+= 1; binding = nil; try? FileManager.default.removeItem(at: root) } }
}

actor MediaDownloadWriter {
    private let url: URL
    private var handle: FileHandle?
    private var written = 0
    init(conversation: String, ref: ConversationMedia, epoch: UInt64) throws {
        url = try MediaCache.begin(conversation, ref: ref, epoch: epoch)
        handle = try FileHandle(forWritingTo: url)
    }
    func append(_ data: Data) throws {
        try Task.checkCancellation()
        guard let handle else { throw ConversationMediaError.invalidDownload }
        try handle.write(contentsOf: data); written += data.count
    }
    func finish(conversation: String, ref: ConversationMedia, epoch: UInt64) throws -> URL {
        guard written == ref.size else { throw ConversationMediaError.invalidDownload }
        try handle?.close(); handle = nil
        return try MediaCache.commit(url, conversation: conversation, ref: ref, epoch: epoch)
    }
    func cancel() { try? handle?.close(); handle = nil; try? FileManager.default.removeItem(at: url) }
}

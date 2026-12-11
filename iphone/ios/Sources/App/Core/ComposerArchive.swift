// Pairing-bound unsent drafts. A separately journaled send consumes only its original revision,
// so an old autosave cannot resurrect sent text or swallow text typed while that send was pending.
import Foundation

struct ComposerContent: Codable, Equatable, Sendable {
    var revision: UInt64
    var text: String
    var images: [String]
    var audio: Data?
    var isEmpty: Bool { text.isEmpty && images.isEmpty && audio == nil }
    var byteCount: Int { text.utf8.count + images.reduce(0) { $0 + $1.utf8.count } + (audio?.count ?? 0) * 4 / 3 }
    var isValid: Bool {
        revision < UInt64.max - 1000 && text.utf8.count <= 1_000_000 && images.count <= 4
            && images.allSatisfy { $0.utf8.count <= 7_000_000 }
            && (audio?.count ?? 0) <= 25 * 1024 * 1024
    }
}

struct ComposerSnapshot: Codable, Equatable, Sendable {
    var content: ComposerContent
    var inFlight: ComposerContent?
    var isEmpty: Bool { content.isEmpty && (inFlight?.isEmpty ?? true) }
    var isValid: Bool { content.isValid && (inFlight?.isValid ?? true) && content.images.count + (inFlight?.images.count ?? 0) <= 4 }
    var byteCount: Int { content.byteCount + (inFlight?.byteCount ?? 0) }
    func recover(consumed: UInt64) -> (content: ComposerContent, revision: UInt64) {
        var current = content
        if current.revision <= consumed { current.text = ""; current.images = []; current.audio = nil }
        if let pending = inFlight, pending.revision > consumed {
            current.text = pending.text + (pending.text.isEmpty || current.text.isEmpty ? "" : "\n") + current.text
            current.images = pending.images + current.images
            current.audio = current.audio ?? pending.audio
        }
        return (current, max(consumed, max(content.revision, inFlight?.revision ?? 0)) + 1)
    }
}

struct ComposerArchive: Codable, Sendable {
    var binding: String
    var drafts: [String: ComposerSnapshot]
    var configuration: NewDraft
    var isValid: Bool {
        drafts.count <= 32 && drafts.keys.allSatisfy { !$0.isEmpty && $0.utf8.count <= 200 }
            && drafts.values.allSatisfy(\.isValid)
            && drafts.values.reduce(0, { $0 + $1.byteCount }) <= 128 * 1024 * 1024
    }
}

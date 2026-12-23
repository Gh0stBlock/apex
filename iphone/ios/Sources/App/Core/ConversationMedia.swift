// Read-only media descriptors issued by the Mac for one conversation item, never filesystem paths.
import Foundation

struct ConversationMedia: Codable, Hashable, Identifiable, Sendable {
    enum Kind: String, Codable, Sendable { case image, video, audio, document }
    var id: String
    var name: String
    var kind: Kind
    var mediaType: String
    var size: Int
    var width: Int?
    var height: Int?
    var available: Bool
    var reason: String?

    var fileExtension: String? { Self.extensions[mediaType] }
    var isValid: Bool {
        Data(base64URL: id)?.count == 16 && !name.isEmpty && name.count <= 180 && !name.contains("/")
            && !name.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
            && size > 0 && fileExtension != nil
            && (width.map { $0 > 0 && $0 <= 16_000 } ?? true)
            && (height.map { $0 > 0 && $0 <= 16_000 } ?? true)
            && (kind != .image || width == nil || height == nil || width! * height! <= 32_000_000)
            && (!available || size <= maximumBytes)
            && Self.kind(for: mediaType) == kind
    }
    var maximumBytes: Int { (kind == .image ? 32 : kind == .document ? 50 : 512) * 1024 * 1024 }
    var aspect: CGFloat { CGFloat(width ?? 16) / CGFloat(max(1, height ?? 9)) }
    var byteLabel: String { ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file) }

    static func kind(for type: String) -> Kind {
        if type == "image/svg+xml" || type.hasPrefix("image/") { return .image }
        if type.hasPrefix("video/") { return .video }
        if type.hasPrefix("audio/") { return .audio }
        return .document
    }
    private static let extensions: [String: String] = [
        "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/svg+xml": "svg",
        "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
        "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/wav": "wav", "audio/ogg": "ogg",
        "application/pdf": "pdf", "text/plain": "txt", "text/markdown": "md", "text/csv": "csv", "application/rtf": "rtf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx"
    ]
}

struct ConversationMediaManifest: Codable, Sendable {
    var items: [ConversationMedia]
    var isValid: Bool { items.count <= 8 && Set(items.map(\.id)).count == items.count && items.allSatisfy(\.isValid) }
}

struct RemoteCapabilities: Codable, Sendable {
    var conversationMedia: Bool?
    var fundingApprovals: Bool? = nil
    var accountRouting: Bool? = nil
    var organize: Bool? = nil
    var conversationManage: Bool? = nil
    var folderPins: Bool? = nil
    var manageFolders: Bool? = nil
    var deleteConversation: Bool? = nil
    var deltaBootstrap: Bool? = nil
    var conditionalConv: Bool? = nil
    var draftDelta: Bool? = nil
    var fundingEvents: Bool? = nil
    var aiSearch: Bool? = nil
    var textSearch: Bool? = nil
    var agentChat: Bool? = nil
}

enum MediaTransfer {
    static let chunkBytes = 1024 * 1024
    static func acceptsChunk(_ ref: ConversationMedia, offset: Int, count: Int, offsetHeader: String?, sizeHeader: String?, typeHeader: String?) -> Bool {
        ref.isValid && ref.available && offset >= 0 && offset < ref.size
            && Int(offsetHeader ?? "") == offset && Int(sizeHeader ?? "") == ref.size
            && typeHeader == ref.mediaType && count == min(chunkBytes, ref.size - offset)
    }
}

enum MediaHints {
    /// This is only a UI hint. Only the Mac's actual item can authorize a file.
    static func containsReference(_ text: String) -> Bool {
        var fence: Character?
        let visible = text.components(separatedBy: .newlines).filter { line in
            let value = line.trimmingCharacters(in: .whitespaces)
            if value.hasPrefix("```") || value.hasPrefix("~~~") {
                if fence == nil { fence = value.first } else if fence == value.first { fence = nil }
                return false
            }
            return fence == nil && !value.hasPrefix("<img ") && !value.hasPrefix("<video ")
        }.joined(separator: "\n").replacingOccurrences(of: #"https?://[^\s)\]<>`\"']+"#, with: "", options: [.regularExpression, .caseInsensitive])
        guard visible.contains("[") || visible.contains("`") || visible.contains("/") else { return false }
        return visible.range(of: #"\.(png|jpe?g|gif|webp|avif|svg|mp4|m4v|mov|webm|mp3|m4a|aac|wav|ogg|pdf|docx|xlsx|pptx|txt|md|csv|rtf)([\s)\]<>`\"'#?]|$)"#, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

enum ConversationMediaError: LocalizedError {
    case unavailable, changed, tooLarge, invalidDownload
    var errorDescription: String? {
        switch self {
        case .unavailable: return L("Média indisponible sur le Mac. Réessaie après reconnexion.", "Media unavailable on the Mac. Try again after reconnecting.")
        case .changed: return L("Le fichier a changé sur le Mac. Actualise la conversation et réessaie.", "The file changed on the Mac. Refresh the conversation and try again.")
        case .tooLarge: return L("Ce fichier dépasse la taille prise en charge sur l’iPhone.", "This file exceeds the size supported on the iPhone.")
        case .invalidDownload: return L("Le téléchargement est incomplet. Réessaie.", "The download is incomplete. Try again.")
        }
    }
}

import Foundation

// A result belongs to one audio request, not to a global "last request failed" flag.
enum TranscriptionResult: Equatable, Sendable {
    case text(String)
    case empty
    case failed
    case cancelled
}

/// The iPhone hears a dictation at once; the Mac, whose engine knows the user's words, hears it better.
enum DictationRefinement {
    /// How long the Mac may take. The phone's own text waits on screen and can be used at any moment.
    static func budget(seconds: Double) -> Double { min(25, 4 + 0.12 * max(0, seconds)) }

    /// The Mac's text, unless it lost part of what the phone heard.
    static func best(local: String, mac: String?) -> String {
        func size(_ text: String) -> Int { text.unicodeScalars.reduce(0) { $0 + (CharacterSet.alphanumerics.contains($1) ? 1 : 0) } }
        guard let mac = mac?.trimmingCharacters(in: .whitespacesAndNewlines), size(mac) > 0, size(mac) * 5 >= size(local) * 3 else { return local }
        return mac
    }
}

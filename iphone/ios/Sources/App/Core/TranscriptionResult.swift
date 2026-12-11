// A result belongs to one audio request, not to a global "last request failed" flag.
enum TranscriptionResult: Equatable, Sendable {
    case text(String)
    case empty
    case failed
    case cancelled
}

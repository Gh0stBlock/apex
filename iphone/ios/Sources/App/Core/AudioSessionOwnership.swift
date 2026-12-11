// AVAudioSession is app-wide. Only its current owner may deactivate it after an async handoff.
import Foundation

@MainActor enum AudioSessionOwnership {
    private static var current: UUID?
    static func claim(_ owner: UUID) { current = owner }
    @discardableResult static func release(_ owner: UUID) -> Bool {
        guard current == owner else { return false }
        current = nil
        return true
    }
}

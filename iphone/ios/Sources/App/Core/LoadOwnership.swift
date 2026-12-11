// Fresh identities cannot be reused by clearing/reconnecting and restarting an integer counter.
import Foundation

struct LoadOwnership {
    private var tokens: [String: UUID] = [:]
    mutating func begin(_ id: String) -> UUID {
        let token = UUID()
        tokens[id] = token
        return token
    }
    func token(_ id: String) -> UUID? { tokens[id] }
    func owns(_ id: String, _ token: UUID) -> Bool { tokens[id] == token }
    mutating func finish(_ id: String, _ token: UUID) {
        if owns(id, token) { tokens.removeValue(forKey: id) }
    }
    mutating func invalidateAll() { tokens.removeAll() }
}

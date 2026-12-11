// The fifteen-minute app-switch policy. Bound to this boot AND this pairing, never the wall clock.
import Foundation

struct ResumeTicket: Codable {
    static let maximumAway: UInt64 = 15 * 60 * 1_000_000_000
    var awayAt: UInt64
    var boot: Int
    var deviceId: String
    var pin: String
    var readOnly: Bool
    var leaseId: String?
    var openedAt: UInt64?
    var usedAt: UInt64?

    func permitsResume(now: UInt64, boot: Int, pairing: PairingInfo) -> Bool {
        self.boot > 0 && self.boot == boot && deviceId == pairing.deviceId && pin == pairing.pin
            && now >= awayAt && now - awayAt < Self.maximumAway
    }

    static func leaseIsFresh(now: UInt64, opened: UInt64, used: UInt64) -> Bool {
        now >= opened && now >= used && used >= opened
            && now - used < 59 * 60 * 1_000_000_000
            && now - opened < (12 * 3600 - 120) * 1_000_000_000
    }
}

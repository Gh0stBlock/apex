// Decrypts an Apex notification (SECURITY.md section 11): sets `threadIdentifier` (a tap opens that
// conversation), and the title and excerpt only when the user turned previews on in the app. Any failure
// (key unavailable before the first unlock, tampering, expiry, repeat, storage error) keeps the
// generic text.

import CryptoKit
import Foundation
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
    private var handler: ((UNNotificationContent) -> Void)?
    private var content: UNNotificationContent?
    private let completionLock = NSLock()

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        let best = (request.content.mutableCopy() as? UNMutableNotificationContent) ?? UNMutableNotificationContent()
        completionLock.lock()
        handler = contentHandler
        content = request.content
        completionLock.unlock()
        defer { finish(with: best) }
        // Decrypted whenever possible so a tap opens the right conversation (`threadIdentifier` is
        // never displayed). The title and excerpt replace the generic text only with previews on.
        let previews = Self.sharedItem("previews") == Data([1])
        let info = request.content.userInfo
        guard info["v"] as? Int == 1, let keyId = info["k"] as? String, let e = info["e"] as? String,
              let sealed = Self.b64url(e), sealed.count > 28,
              let stored = Self.sharedItem("push_key"), stored.count == 48, Self.b64urlString(stored.suffix(16)) == keyId,
              let deviceId = Self.sharedItem("device_id").flatMap({ String(data: $0, encoding: .utf8) })
        else { return }
        do {
            let box = try AES.GCM.SealedBox(combined: sealed)
            let aad = Data("APEX-PUSH-1\n\(deviceId)\n\(keyId)".utf8)
            let plain = try AES.GCM.open(box, using: SymmetricKey(data: stored.prefix(32)), authenticating: aad)
            guard let obj = try JSONSerialization.jsonObject(with: plain) as? [String: Any],
                  let mid = obj["mid"] as? String, let exp = obj["exp"] as? Double, exp > Date().timeIntervalSince1970,
                  Self.firstTime(mid, expires: exp)
            else { return }
            if previews, let t = obj["title"] as? String { best.title = t }
            if previews, let b = obj["excerpt"] as? String { best.body = b }
            if let c = obj["cid"] as? String { best.threadIdentifier = c }
        } catch {
            return
        }
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    /// Completion and the system deadline may race. A handler is consumed exactly once.
    private func finish(with decrypted: UNNotificationContent? = nil) {
        completionLock.lock()
        let callback = handler
        // The deadline uses the immutable generic original, never a partially edited preview.
        let result = decrypted ?? content
        handler = nil
        content = nil
        completionLock.unlock()
        if let callback, let result { callback(result) }
    }

    private static func sharedItem(_ account: String) -> Data? {
        let prefix = (Bundle.main.object(forInfoDictionaryKey: "ApexKeychainPrefix") as? String) ?? ""
        let base = (Bundle.main.object(forInfoDictionaryKey: "ApexKeychainBase") as? String) ?? "com.apex.mobile"
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: base,
            kSecAttrAccount as String: account,
            kSecAttrAccessGroup as String: prefix + base + ".shared",
            kSecUseDataProtectionKeychain as String: true,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    /// Every message id is remembered until it expires; a repeat, or any storage failure, keeps the
    /// generic text (fail closed).
    private static let seenLock = NSLock()

    /// One check at a time: a lock in this process and an exclusive file lock across processes, so two
    /// pushes handled together can never both pass or drop each other's id.
    private static func firstTime(_ mid: String, expires: Double) -> Bool {
        seenLock.lock()
        defer { seenLock.unlock() }
        let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        guard (try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)) != nil else { return false }
        let fd = open(dir.appendingPathComponent("apex-seen.lock").path, O_CREAT | O_RDWR, 0o600)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        guard flock(fd, LOCK_EX) == 0 else { return false }
        defer { flock(fd, LOCK_UN) }
        return firstTimeLocked(mid, expires: expires, url: dir.appendingPathComponent("apex-seen.json"))
    }

    private static func firstTimeLocked(_ mid: String, expires: Double, url: URL) -> Bool {
        let now = Date().timeIntervalSince1970
        var seen: [String: Double] = [:]
        if FileManager.default.fileExists(atPath: url.path) {
            guard let data = try? Data(contentsOf: url), let decoded = try? JSONDecoder().decode([String: Double].self, from: data) else { return false }
            seen = decoded.filter { $0.value > now }
        }
        if seen[mid] != nil { return false }
        seen[mid] = expires
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(seen).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return true
        } catch {
            return false
        }
    }

    private static func b64url(_ s: String) -> Data? {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        return Data(base64Encoded: b)
    }

    private static func b64urlString(_ d: Data) -> String {
        d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
}

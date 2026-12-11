// Keychain storage (SECURITY.md section 10). Every query names its access group: the app's private
// group for keys and pairing, a group shared with the notification extension for the push key only.

import Foundation
import Security

enum Keychain {
    /// `$(AppIdentifierPrefix)` from Info.plist, e.g. "TEAMID0000.".
    static let prefix = (Bundle.main.object(forInfoDictionaryKey: "ApexKeychainPrefix") as? String) ?? ""
    /// "com.apex.mobile" for the app; the test variant has its own, so nothing is ever shared.
    static let base = (Bundle.main.object(forInfoDictionaryKey: "ApexKeychainBase") as? String) ?? "com.apex.mobile"
    static let privateGroup = prefix + base
    static let sharedGroup = prefix + base + ".shared"
    private static let service = resolvedService(base: base, bundleId: Bundle.main.bundleIdentifier, isShared: Distribution.isShared)

    /// Resolves `kSecAttrAccessGroup` for a query. Non-shared builds always name their explicit
    /// access group (isolating private keys from `ApexNotif`). Shared builds (`ApexShare`, which
    /// have no app extension) keep the explicit group when signed with matching Info.plist metadata,
    /// and fall back to the app's own default private Keychain group (`nil`) when an unsigned `.ipa`
    /// is re-signed by AltStore, SideStore, or Sideloadly.
    static func resolvedAccessGroup(prefix: String, base: String, bundleId: String?, isShared: Bool, group: String) -> String? {
        guard isShared else { return group }
        if !prefix.isEmpty && (bundleId == nil || bundleId == base) { return group }
        return nil
    }

    static func resolvedService(base: String, bundleId: String?, isShared: Bool) -> String {
        guard isShared, let bundleId, !bundleId.isEmpty else { return base }
        return bundleId
    }

    enum Accessibility {
        case passcodeThisDeviceOnly
        case afterFirstUnlockThisDeviceOnly

        var value: CFString {
            switch self {
            case .passcodeThisDeviceOnly: return kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly
            case .afterFirstUnlockThisDeviceOnly: return kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            }
        }
    }

    private static func base(_ account: String, group: String) -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecUseDataProtectionKeychain as String: true
        ]
        #if !targetEnvironment(simulator)
        if let accessGroup = resolvedAccessGroup(prefix: prefix, base: base, bundleId: Bundle.main.bundleIdentifier, isShared: Distribution.isShared, group: group) {
            q[kSecAttrAccessGroup as String] = accessGroup
        }
        #endif
        return q
    }

    @discardableResult
    static func set(_ data: Data, account: String, group: String = privateGroup, accessibility: Accessibility = .passcodeThisDeviceOnly) -> Bool {
        let query = base(account, group: group)
        let values: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: accessibility.value]
        let updated = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if updated == errSecSuccess { return true }
        guard updated == errSecItemNotFound else { return false } // Preserve an existing item on failure.
        var q = query
        for (key, value) in values { q[key] = value }
        let added = SecItemAdd(q as CFDictionary, nil)
        if added == errSecDuplicateItem { return SecItemUpdate(query as CFDictionary, values as CFDictionary) == errSecSuccess }
        return added == errSecSuccess
    }

    enum ReadResult {
        case found(Data)
        case missing
        /// Locked phone or other failure: never treated as "missing" (the pairing must not be wiped).
        case unavailable
    }

    static func get(_ account: String, group: String = privateGroup) -> ReadResult {
        var q = base(account, group: group)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        let status = SecItemCopyMatching(q as CFDictionary, &out)
        if status == errSecSuccess, let d = out as? Data { return .found(d) }
        if status == errSecItemNotFound { return .missing }
        return .unavailable
    }

    /// True when the item is gone (deleted or never there).
    @discardableResult
    static func delete(_ account: String, group: String = privateGroup) -> Bool {
        let status = SecItemDelete(base(account, group: group) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }

    /// True only when every item is gone.
    @discardableResult
    static func wipeAll() -> Bool {
        var ok = true
        for a in ["pairing", "k_use", "k_sens", "session"] where !delete(a) { ok = false }
        for a in ["push_key", "device_id", "previews"] where !delete(a, group: sharedGroup) { ok = false }
        return ok
    }
}

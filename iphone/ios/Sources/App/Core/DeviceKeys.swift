// The device's two keys (SECURITY.md section 4), in the Secure Enclave, never exportable:
// K_use signs every request; K_sens (Face ID, current enrollment only) opens command leases and
// signs sensitive requests. Each sensitive use gets a fresh, single-use authentication context.
// Only the separate "Apex Test" variant (APEX_TEST_KEYS: its own bundle id and Keychain group,
// development server only) uses software keys. The real app never contains that code; without a
// Secure Enclave (e.g. a simulator) it cannot pair at all.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

enum KeyError: LocalizedError {
    case unavailable, cancelled, failed, invalidated, inactive

    var errorDescription: String? {
        switch self {
        case .unavailable: return L("Clés de l’iPhone indisponibles.", "iPhone keys unavailable.")
        case .cancelled: return L("Face ID annulé.", "Face ID cancelled.")
        case .failed: return L("Face ID a échoué.", "Face ID failed.")
        case .invalidated: return L("Face ID a changé sur cet iPhone : appaire-le à nouveau (Réglages > Désappairer cet iPhone, puis un nouveau QR code).", "Face ID changed on this iPhone: pair it again (Settings > Unpair this iPhone, then a new QR code).")
        case .inactive: return L("Apex n’est pas revenu au premier plan après Face ID. Réessaie.", "Apex did not return to the foreground after Face ID. Try again.")
        }
    }
}

/// A single-use authorization for one sensitive signature.
final class SensitiveAuthorization: @unchecked Sendable {
    fileprivate let context: LAContext
    fileprivate var used = false
    init(context: LAContext) { self.context = context }
    func invalidate() { context.invalidate() }
}

final class DeviceKeys: @unchecked Sendable {
    #if APEX_TEST_KEYS
    static let isTestMode = true
    private let use: P256.Signing.PrivateKey
    private let sens: P256.Signing.PrivateKey
    #else
    static let isTestMode = false
    private let use: SecureEnclave.P256.Signing.PrivateKey
    private let sensData: Data
    private let sensAccess: SecAccessControl
    #endif

    let useSPKI: Data
    let sensSPKI: Data

    private static func accessControl(sensitive: Bool) throws -> SecAccessControl {
        var err: Unmanaged<CFError>?
        let flags: SecAccessControlCreateFlags = sensitive ? [.privateKeyUsage, .biometryCurrentSet] : [.privateKeyUsage]
        guard let ac = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly, flags, &err) else { throw KeyError.unavailable }
        return ac
    }

    #if APEX_TEST_KEYS
    private init(use: P256.Signing.PrivateKey, sens: P256.Signing.PrivateKey) {
        self.use = use
        self.sens = sens
        useSPKI = use.publicKey.derRepresentation
        sensSPKI = sens.publicKey.derRepresentation
    }

    static func create() throws -> DeviceKeys {
        let k = DeviceKeys(use: P256.Signing.PrivateKey(), sens: P256.Signing.PrivateKey())
        guard Keychain.set(k.use.rawRepresentation, account: "k_use"), Keychain.set(k.sens.rawRepresentation, account: "k_sens") else { throw KeyError.unavailable }
        return k
    }

    static func load() -> Result<DeviceKeys?, KeyError> {
        switch (Keychain.get("k_use"), Keychain.get("k_sens")) {
        case let (.found(u), .found(s)):
            guard let use = try? P256.Signing.PrivateKey(rawRepresentation: u), let sens = try? P256.Signing.PrivateKey(rawRepresentation: s) else { return .failure(.unavailable) }
            return .success(DeviceKeys(use: use, sens: sens))
        case (.missing, _), (_, .missing): return .success(nil)
        default: return .failure(.unavailable)
        }
    }

    func authorizeSensitive(reason: String) async throws -> SensitiveAuthorization {
        SensitiveAuthorization(context: LAContext())
    }

    func signSensitive(_ data: Data, with auth: SensitiveAuthorization) throws -> Data {
        guard !auth.used else { throw KeyError.failed }
        auth.used = true
        return try sens.signature(for: data).derRepresentation
    }
    #else
    private init(use: SecureEnclave.P256.Signing.PrivateKey, sensData: Data, sensPublic: P256.Signing.PublicKey, sensAccess: SecAccessControl) {
        self.use = use
        self.sensData = sensData
        self.sensAccess = sensAccess
        useSPKI = use.publicKey.derRepresentation
        sensSPKI = sensPublic.derRepresentation
    }

    /// Creates both keys. Creating K_sens asks for Face ID once (proof that it works).
    static func create() throws -> DeviceKeys {
        guard SecureEnclave.isAvailable else { throw KeyError.unavailable }
        let use = try SecureEnclave.P256.Signing.PrivateKey(accessControl: accessControl(sensitive: false))
        let sensAccess = try accessControl(sensitive: true)
        let sens = try SecureEnclave.P256.Signing.PrivateKey(accessControl: sensAccess)
        guard Keychain.set(use.dataRepresentation, account: "k_use"), Keychain.set(sens.dataRepresentation, account: "k_sens") else { throw KeyError.unavailable }
        return DeviceKeys(use: use, sensData: sens.dataRepresentation, sensPublic: sens.publicKey, sensAccess: sensAccess)
    }

    static func load() -> Result<DeviceKeys?, KeyError> {
        switch (Keychain.get("k_use"), Keychain.get("k_sens")) {
        case let (.found(u), .found(s)):
            guard let use = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: u),
                  let sensPublic = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: s, authenticationContext: LAContext()).publicKey,
                  let ac = try? accessControl(sensitive: true)
            // A key blob that cannot be rebuilt right now is "unavailable", never "missing": the
            // pairing is only wiped when the items are definitely absent.
            else { return .failure(.unavailable) }
            return .success(DeviceKeys(use: use, sensData: s, sensPublic: sensPublic, sensAccess: ac))
        case (.missing, _), (_, .missing): return .success(nil)
        default: return .failure(.unavailable)
        }
    }

    /// Face ID first, on a fresh context that allows no reuse; the caller then timestamps and signs once.
    func authorizeSensitive(reason: String) async throws -> SensitiveAuthorization {
        let ctx = LAContext()
        ctx.touchIDAuthenticationAllowableReuseDuration = 0
        ctx.localizedFallbackTitle = ""
        do {
            try await withTaskCancellationHandler {
                try Task.checkCancellation()
                try await ctx.evaluateAccessControl(sensAccess, operation: .useKeySign, localizedReason: reason)
                try Task.checkCancellation()
            } onCancel: { ctx.invalidate() }
        } catch is CancellationError {
            ctx.invalidate()
            throw KeyError.cancelled
        } catch let e as LAError where e.code == .userCancel || e.code == .appCancel || e.code == .systemCancel {
            ctx.invalidate()
            throw KeyError.cancelled
        } catch {
            ctx.invalidate()
            throw KeyError.failed
        }
        return SensitiveAuthorization(context: ctx)
    }

    func signSensitive(_ data: Data, with auth: SensitiveAuthorization) throws -> Data {
        guard !auth.used else { throw KeyError.failed }
        auth.used = true
        defer { auth.invalidate() }
        // This context was already authorized. Signing may never open another biometric sheet,
        // including if the phone locked between authorization and consuming the key signature.
        auth.context.interactionNotAllowed = true
        // Face ID passed but the key refuses to sign: its biometric set changed (re-enrollment).
        do {
            let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: sensData, authenticationContext: auth.context)
            return try key.signature(for: data).derRepresentation
        } catch {
            throw KeyError.invalidated
        }
    }
    #endif

    func signUse(_ data: Data) throws -> Data {
        try use.signature(for: data).derRepresentation
    }
}

// Wire format shared with the Mac (SECURITY.md sections 5 and 6): encodings, request targets and
// the exact strings that signatures cover. Mirrors `iphone/mac/src/protocol.ts`.

import CryptoKit
import Foundation
import Security

extension Data {
    init?(base64URL text: String) {
        guard !text.isEmpty, text.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }) else { return nil }
        var b = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        guard let d = Data(base64Encoded: b), d.base64URL == text else { return nil }
        self = d
    }

    var base64URL: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)

    var hex: String {
        var out = [UInt8](repeating: 0, count: count * 2)
        var i = 0
        for b in self {
            out[i] = Self.hexDigits[Int(b >> 4)]
            out[i + 1] = Self.hexDigits[Int(b & 0x0F)]
            i += 2
        }
        return String(decoding: out, as: UTF8.self)
    }

    var sha256: Data { Data(SHA256.hash(data: self)) }

    static func random(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        let status = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        precondition(status == errSecSuccess, "random bytes unavailable")
        return Data(bytes)
    }
}

enum Wire {
    static let version = 1

    /// Characters left as they are in a query value; everything else is percent-encoded (RFC 3986).
    private static let queryAllowed: CharacterSet = {
        var s = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        s.insert(charactersIn: "/:@")
        return s
    }()
    private static let segmentAllowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    /// The one serializer of request targets: `/v1/` + encoded segments + `?k=v&…` in the given order.
    static func target(_ segments: [String], query: [(String, String)] = []) -> String {
        var t = "/v1/" + segments.map { $0.addingPercentEncoding(withAllowedCharacters: segmentAllowed) ?? "" }.joined(separator: "/")
        if !query.isEmpty {
            t += "?" + query.map { "\($0.0)=\($0.1.addingPercentEncoding(withAllowedCharacters: queryAllowed) ?? "")" }.joined(separator: "&")
        }
        return t
    }

    struct Fields {
        var pin: String
        var epoch: String
        var deviceId: String
        var method: String
        var target: String
        var bodySHA256: String
        var time: String
        var nonce: String
    }

    static func signedString(_ prefix: String, _ f: Fields) -> Data {
        Data([prefix, f.pin, f.epoch, f.deviceId, f.method, f.target, f.bodySHA256, f.time, f.nonce].joined(separator: "\n").utf8)
    }

    static func pairMacString(_ body: Data) -> Data {
        Data("APEX-PAIR-1\n\(body.sha256.hex)".utf8)
    }

    /// The 6-digit code compared on both screens (section 5, step 7).
    static func shortAuthString(psk: Data, pin: String, pid: String, bodyHash: String, nMac: String) -> String {
        let mac = HMAC<SHA256>.authenticationCode(for: Data([ "APEX-SAS-1", pin, pid, bodyHash, nMac ].joined(separator: "\n").utf8), using: SymmetricKey(data: psk))
        // Big-endian integer of the 32 bytes, modulo 10^6, computed by long division.
        var rest: UInt64 = 0
        for byte in Data(mac) { rest = (rest * 256 + UInt64(byte)) % 1_000_000 }
        return String(format: "%06llu", rest)
    }

    /// DER header of a P-256 SubjectPublicKeyInfo; the 65-byte X9.63 point follows.
    static let p256SPKIHeader = Data([0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00])
}

/// The pairing QR code: `apex-pair:1?d=<host>&p=<port>&k=<pin>&i=<pid>&s=<psk>`.
struct PairingCode: Equatable {
    var host: String
    var port: Int
    var pin: String
    var pid: String
    var psk: Data

    /// The ATS exception and the trust of the app are limited to the build's tailnet domain
    /// (the user's exact tailnet; a shared build's recipient tailnet, see Distribution).
    static var tailnetSuffix: String { Distribution.tailnetSuffix }

    /// Apex listens on 47390; the test variant only talks to the development server (47391).
    #if APEX_TEST_KEYS
    static let allowedPort = 47391
    #else
    static let allowedPort = 47390
    #endif

    init?(_ text: String, tailnetSuffix: String = PairingCode.tailnetSuffix) {
        guard text.utf8.count <= 512, text.hasPrefix("apex-pair:1?") else { return nil }
        var fields: [String: String] = [:]
        for pair in text.dropFirst("apex-pair:1?".count).split(separator: "&", omittingEmptySubsequences: false) {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard kv.count == 2, fields[String(kv[0])] == nil else { return nil }
            fields[String(kv[0])] = String(kv[1])
        }
        guard Set(fields.keys) == ["d", "p", "k", "i", "s"],
              let host = fields["d"], host.hasSuffix(tailnetSuffix), host.count > tailnetSuffix.count, host.count < 200,
              host.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "." || $0 == "-" }),
              let portText = fields["p"], let port = Int(portText), port == PairingCode.allowedPort,
              let pin = fields["k"], Data(base64URL: pin)?.count == 32,
              let pid = fields["i"], Data(base64URL: pid)?.count == 16,
              let pskText = fields["s"], let psk = Data(base64URL: pskText), psk.count == 32
        else { return nil }
        self.host = host
        self.port = port
        self.pin = pin
        self.pid = pid
        self.psk = psk
    }
}

// Build-variant policy. The default Apex target supports APNs notifications and optional tailnet
// pinning via Info.plist (`ApexTailnetSuffix`). The shared build (`APEX_SHARED_BUILD`, target
// ApexShare) disables push notifications and uses generic language defaults before first pairing.
import Foundation

enum Distribution {
    #if APEX_SHARED_BUILD
    static let isShared = true
    #else
    static let isShared = false
    #endif

    /// The MagicDNS suffix a pairing QR code must name. Reads `ApexTailnetSuffix` from Info.plist
    /// (for example `.tail1a2b3c.ts.net` to pin a single tailnet, or `.ts.net` for any Tailscale
    /// host). The Mac's key pin in the QR code and the compared six-digit code remain the trust root.
    static let tailnetSuffix: String = {
        if let configured = validSuffix(Bundle.main.object(forInfoDictionaryKey: "ApexTailnetSuffix") as? String) {
            return configured
        }
        #if APEX_SHARED_BUILD
        return ".ts.net"
        #else
        return ".tail0example.ts.net"
        #endif
    }()

    /// `.ts.net` or `.<tailnet>.ts.net`, lowercase DNS labels only.
    static func validSuffix(_ value: String?) -> String? {
        guard let value = value?.lowercased(), value.hasPrefix("."), value.hasSuffix(".ts.net"), value.utf8.count <= 120 else { return nil }
        let labels = value.dropFirst().split(separator: ".", omittingEmptySubsequences: false)
        let valid = labels.allSatisfy { label in
            !label.isEmpty && label.utf8.count <= 63 && label.first != "-" && label.last != "-"
                && label.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
        }
        return valid ? value : nil
    }

    /// Notifications need an APNs key configured on the Mac: a shared build neither asks for the
    /// permission nor registers a device token.
    static let notifications = !isShared

    /// Words the on-device recognizer should expect.
    static let dictationVocabulary = ["Apex", "Claude", "Codex", "ChatGPT", "Antigravity", "Gemini", "GitHub",
                                      "commit", "push", "merge", "pull request", "deploy", "build", "Tailscale",
                                      "iPhone", "Mac", "Xcode", "Face ID", "TypeScript", "SwiftUI"]
}

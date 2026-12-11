// LocalAuthentication temporarily makes the app inactive. That is not the same as backgrounding.
// Only consuming an already approved sensitive authorization may occur during that transition;
// dispatch waits until the app is active again.
import CoreGraphics
import Foundation

enum AppVisibility: Equatable { case active, inactive, background }

enum AuthorizationGate {
    static func permitsSigning(visibility: AppVisibility, protectedData: Bool, unlocked: Bool,
                               sameOwner: Bool, cancelled: Bool, authenticatedSignature: Bool) -> Bool {
        protectedData && unlocked && sameOwner && !cancelled
            && (visibility == .active || (authenticatedSignature && visibility == .inactive))
    }

    static func permitsDispatch(visibility: AppVisibility, protectedData: Bool, unlocked: Bool,
                                sameOwner: Bool, cancelled: Bool) -> Bool {
        permitsSigning(visibility: visibility, protectedData: protectedData, unlocked: unlocked,
                       sameOwner: sameOwner, cancelled: cancelled, authenticatedSignature: false)
    }
}

/// Shared pixel-locked layout for LockView, PrivacyShield and TakeoffOverlay, so the jet stays
/// anchored at the exact same point from lock screen through the Face ID privacy cover into takeoff.
enum LockGeometry {
    static let jetSize = CGSize(width: 110, height: 120)
    static let titleGap: CGFloat = 18

    /// Center of the jet inside a safe-area box of `usableSize` (SwiftUI GeometryReader inside the
    /// safe area, or UIKit window bounds inset by `safeAreaInsets`).
    static func jetCenter(in usableSize: CGSize) -> CGPoint {
        let h = max(0, usableSize.height)
        let lift = min(84, h * 0.16)
        let minY = jetSize.height / 2 + 12
        let y = max(minY, h / 2 - lift)
        return CGPoint(x: max(0, usableSize.width) / 2, y: y)
    }

    /// Same jet center expressed in full-window coordinates (origin 0,0) given window bounds and safe insets.
    static func jetCenter(inWindow size: CGSize, safeTop: CGFloat, safeBottom: CGFloat,
                          safeLeft: CGFloat = 0, safeRight: CGFloat = 0) -> CGPoint {
        let usable = CGSize(width: max(0, size.width - safeLeft - safeRight),
                            height: max(0, size.height - safeTop - safeBottom))
        let local = jetCenter(in: usable)
        return CGPoint(x: safeLeft + local.x, y: safeTop + local.y)
    }

    static func actionsGap(for usableHeight: CGFloat) -> CGFloat {
        usableHeight < 420 ? 14 : 24
    }
}

/// Pure launch readiness for the post-Face-ID takeoff animation.
enum TakeoffGate {
    static func canLaunch(launched: Bool, hasWindow: Bool, bounds: CGSize,
                          visibility: AppVisibility, privacyCovered: Bool) -> Bool {
        !launched && hasWindow && bounds.width > 0 && bounds.height > 0
            && visibility == .active && !privacyCovered
    }
}

struct RequestGate: Sendable {
    var signing: @MainActor @Sendable (_ authenticatedSignature: Bool) throws -> Void
    var dispatch: @MainActor @Sendable () async throws -> Void
}

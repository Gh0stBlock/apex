// A drawer owns only an intentional edge pan, never a scroll or a segmented-control drag.
// Once rejected, a gesture stays rejected until the finger lifts or the gesture is cancelled.

import Foundation

struct DrawerPan: Equatable {
    enum Intent: String, Equatable { case pending, rejected, opening, closing }
    private(set) var intent: Intent = .pending
    private(set) var translation: Double = 0

    var tracking: Bool { intent == .opening || intent == .closing }

    mutating func update(open: Bool, startX: Double, dx: Double, dy: Double, width: Double) {
        if intent == .pending {
            guard hypot(dx, dy) >= 18 else { return }
            guard width > 0, abs(dx) > abs(dy) * 1.8 else { intent = .rejected; return }
            if !open, startX <= 28, dx > 0 { intent = .opening }
            else if open, startX >= width, dx < 0 { intent = .closing }
            else { intent = .rejected }
        }
        switch intent {
        case .opening: translation = max(0, dx)
        case .closing: translation = min(0, dx)
        default: break
        }
    }

    func visibleWidth(open: Bool, width: Double) -> Double {
        let width = max(0, width)
        let delta = (open && intent == .closing) || (!open && intent == .opening) ? translation : 0
        return min(width, max(0, (open ? width : 0) + delta))
    }

    func settledOpen(open: Bool, width: Double, predictedDX: Double) -> Bool {
        guard width > 0 else { return open }
        if open, intent == .closing { return predictedDX >= -width / 3 }
        if !open, intent == .opening { return predictedDX > width / 3 }
        return open
    }
}

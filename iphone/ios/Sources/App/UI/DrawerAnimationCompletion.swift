// Observe this panel's numeric translation only. A broad animation completion can be delayed by
// unrelated conversation/loading animations or lost when an opening is rapidly retargeted.
import SwiftUI

struct DrawerAnimationCompletion: AnimatableModifier {
    var animatableData: CGFloat {
        didSet {
            guard abs(animatableData - target) < 0.001 else { return }
            let callback = complete
            DispatchQueue.main.async(execute: callback)
        }
    }
    private let target: CGFloat
    private let complete: () -> Void

    init(value: CGFloat, complete: @escaping () -> Void) {
        animatableData = value
        target = value
        self.complete = complete
    }

    func body(content: Content) -> some View { content }
}

// Opening intent is separate from visible/input-ready presentation. A stale completion cannot
// enable a closing drawer, and keyboard dismissal must finish before opening begins.

struct DrawerPresentation: Equatable {
    enum Phase: String, Equatable { case closed, waitingForKeyboard, opening, open, closing }
    private(set) var phase: Phase = .closed
    private(set) var generation = 0
    private(set) var targetOpen = false

    var acceptsInput: Bool { phase == .open }

    mutating func request(open: Bool, keyboardVisible: Bool) -> Int? {
        generation += 1
        targetOpen = open
        phase = keyboardVisible ? .waitingForKeyboard : (open ? .opening : .closing)
        return phase == .waitingForKeyboard ? nil : generation
    }

    mutating func keyboardHidden() -> Int? {
        guard phase == .waitingForKeyboard else { return nil }
        phase = targetOpen ? .opening : .closing
        return generation
    }

    @discardableResult mutating func complete(_ token: Int) -> Bool {
        guard token == generation, phase == .opening || phase == .closing else { return false }
        phase = targetOpen ? .open : .closed
        return true
    }

    mutating func cancel() {
        generation += 1
        targetOpen = false
        phase = .closed
    }
}

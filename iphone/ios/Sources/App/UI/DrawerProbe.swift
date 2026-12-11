// Geometry-only hooks for the isolated simulator probe. Production builds return the view itself.
import SwiftUI

#if APEX_UI_LAYOUT_PROBE
import UIKit

private struct DrawerProbeMarker: UIViewRepresentable {
    let id: String
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.accessibilityIdentifier = id
        // Visible for geometry captures; invisible in the English demo captures (APEX_PROBE_CONTENT=en).
        view.backgroundColor = ProcessInfo.processInfo.environment["APEX_PROBE_CONTENT"] == "en" ? .clear : .magenta
        view.isUserInteractionEnabled = false
        return view
    }
    func updateUIView(_ uiView: UIView, context: Context) { uiView.accessibilityIdentifier = id }
}
#endif

extension View {
    func drawerProbeState(_ state: DrawerPresentation, pan: DrawerPan) -> some View {
        #if APEX_UI_LAYOUT_PROBE
        self.drawerProbe("drawer.state.\(state.phase.rawValue).pan.\(pan.intent.rawValue)")
        #else
        self
        #endif
    }

    func drawerProbe(_ id: String) -> some View {
        #if APEX_UI_LAYOUT_PROBE
        self.background(alignment: .topLeading) { DrawerProbeMarker(id: id).frame(width: 3, height: 3).allowsHitTesting(false) }
        #else
        self
        #endif
    }
}

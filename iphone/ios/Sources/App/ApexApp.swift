// Entry point: lock screen (fail closed), privacy cover installed synchronously when the app stops
// being active, push registration, lifecycle.

import SwiftUI
import UIKit
import UserNotifications

#if !APEX_UI_LAYOUT_PROBE
@main
struct ApexApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var store = AppStore()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .tint(Theme.accent)
                .onAppear {
                    delegate.store = store
                    store.launch()
                    PrivacyShield.install {
                        store.didBecomeActive()
                        return store.phase == .ready && store.locked
                    }
                }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in store.didEnterBackground() }
                .onReceive(NotificationCenter.default.publisher(for: UIApplication.protectedDataWillBecomeUnavailableNotification)) { _ in store.deviceLocked() }
        }
    }
}
#endif

struct RootView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        ZStack {
            switch store.phase {
            case .loading: LaunchRecoveryView()
            case .unpaired: PairingView()
            case .ready: if store.locked { LockView() } else { MainView() }
            }
            if store.takeoff {
                let id = store.takeoffID
                TakeoffOverlay(flightID: id) { store.finishTakeoff(id: id) }.id(id)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .overlay(alignment: .top) { ToastView() }
        .transaction(value: store.locked) { $0.animation = nil } // locking never animates the content away
        // Links from model output open only as https, or jump to an existing local conversation.
        .environment(\.openURL, OpenURLAction { url in
            if let id = ConversationLinks.id(from: url) {
                if store.summary(id) != nil {
                    Haptics.selection()
                    store.select(id)
                } else {
                    store.show(L("Conversation introuvable sur cet iPhone.", "Conversation not found on this iPhone."), error: true)
                }
                return .handled
            }
            return url.scheme?.lowercased() == "https" ? .systemAction : .discarded
        })
        .environment(\.locale, Language.locale)
        .preferredColorScheme(store.preferredColorScheme)
        .onAppear { PrivacyShield.setAppearance(store.preferredColorScheme) }
        .onChange(of: store.preferredColorScheme) { _, scheme in PrivacyShield.setAppearance(scheme) }
    }
}

private struct LaunchRecoveryView: View {
    @Environment(AppStore.self) private var store
    @State private var confirmReset = false

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
                Image(systemName: "lock.shield").font(.largeTitle).foregroundStyle(Theme.accent)
                Text("Apex").font(.system(.largeTitle, design: .serif)).foregroundStyle(Theme.text)
                if let failure = store.launchFailure {
                    Text(failure).multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                    Button { store.launch() } label: { Text(L("Réessayer", "Retry")).frame(minWidth: 160, minHeight: 44) }
                        .buttonStyle(.borderedProminent).tint(Theme.accent).accessibilityIdentifier("launch.retry")
                    Button(role: .destructive) { confirmReset = true } label: { Text(L("Appairer à nouveau", "Pair again")).frame(minWidth: 160, minHeight: 44) }
                        .accessibilityIdentifier("launch.repair")
                } else {
                    ProgressView()
                    Text(L("Déverrouille l’iPhone pour charger les clés d’Apex.", "Unlock the iPhone to load Apex's keys."))
                        .multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                }
            }
            .frame(maxWidth: 340).padding(28).frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .accessibilityIdentifier("launch.recovery")
        .confirmationDialog(L("Appairer cet iPhone à nouveau ?", "Pair this iPhone again?"), isPresented: $confirmReset, titleVisibility: .visible) {
            Button(L("Effacer l’appairage et le cache", "Erase pairing and cache"), role: .destructive) { store.unpair() }
            Button(L("Annuler", "Cancel"), role: .cancel) {}
        } message: {
            Text(L("Les clés et le cache locaux seront effacés. Il faudra scanner un nouveau QR code sur le Mac.",
                   "Local keys and cache will be erased. You will need to scan a new QR code on the Mac."))
        }
    }
}

struct LockView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        GeometryReader { geo in
            let center = LockGeometry.jetCenter(in: geo.size)
            VStack(spacing: 0) {
                Image("Jet").resizable().scaledToFit().frame(width: LockGeometry.jetSize.width, height: LockGeometry.jetSize.height)
                Text("Apex").font(.system(.largeTitle, design: .serif)).foregroundStyle(Theme.text).padding(.top, LockGeometry.titleGap)
                VStack(spacing: 16) {
                    Button { store.unlock() } label: {
                        Label(L("Déverrouiller", "Unlock"), systemImage: "faceid").frame(maxWidth: 240).padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent).tint(Theme.accent).controlSize(.large)
                    Button(L("Lire avec le code", "Read with the passcode")) { Task { await store.unlockWithPasscode() } }
                        .font(.footnote).foregroundStyle(Theme.muted)
                }
                .padding(.top, LockGeometry.actionsGap(for: geo.size.height))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .padding(.top, max(0, center.y - LockGeometry.jetSize.height / 2))
        }
        .background(Theme.bg.ignoresSafeArea())
        .onAppear { store.autoUnlock() }
    }
}

// MARK: Core Animation helpers & shared lock anchor layout

private func withoutActions(_ body: () -> Void) { CATransaction.begin(); CATransaction.setDisableActions(true); body(); CATransaction.commit() }

private func caBasic(_ keyPath: String, from: Any, to: Any, duration: CFTimeInterval, begin: CFTimeInterval = 0, ease: CAMediaTimingFunction, fillMode: CAMediaTimingFillMode? = nil) -> CABasicAnimation {
    let a = CABasicAnimation(keyPath: keyPath)
    a.fromValue = from; a.toValue = to; a.beginTime = begin; a.duration = duration; a.timingFunction = ease
    if let fillMode { a.fillMode = fillMode }
    return a
}

private func caKeyframe(_ keyPath: String, values: [Any], times: [NSNumber], eases: [CAMediaTimingFunction], duration: CFTimeInterval) -> CAKeyframeAnimation {
    let a = CAKeyframeAnimation(keyPath: keyPath)
    a.values = values; a.keyTimes = times; a.timingFunctions = eases; a.duration = duration
    return a
}

private func caGroup(_ animations: [CAAnimation], begin: CFTimeInterval, duration: CFTimeInterval) -> CAAnimationGroup {
    let g = CAAnimationGroup(); g.animations = animations; g.beginTime = begin; g.duration = duration; return g
}

private func lockJetCenter(in view: UIView) -> CGPoint {
    let insets = view.safeAreaInsets == .zero ? (view.window?.safeAreaInsets ?? .zero) : view.safeAreaInsets
    return LockGeometry.jetCenter(inWindow: view.bounds.size, safeTop: insets.top, safeBottom: insets.bottom, safeLeft: insets.left, safeRight: insets.right)
}

private func layoutApexTitle(_ label: UILabel, under jetBottomY: CGFloat, centerX: CGFloat) {
    label.font = PrivacyCoverView.titleFont()
    label.sizeToFit()
    label.frame = CGRect(x: centerX - label.bounds.width / 2, y: jetBottomY + LockGeometry.titleGap, width: label.bounds.width, height: label.bounds.height)
}

/// Unlocking: Core Animation jet takeoff on GPU render server; Reduce Motion fades cleanly.
struct TakeoffOverlay: View {
    let flightID: UInt64
    let done: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        TakeoffCanvas(flightID: flightID, reduceMotion: reduceMotion, colorScheme: colorScheme, done: done)
            .ignoresSafeArea().allowsHitTesting(false).accessibilityHidden(true)
    }
}

private struct TakeoffCanvas: UIViewRepresentable {
    let flightID: UInt64; let reduceMotion: Bool; let colorScheme: ColorScheme; let done: () -> Void
    func makeUIView(context: Context) -> TakeoffCanvasView { TakeoffCanvasView(reduceMotion: reduceMotion, colorScheme: colorScheme, done: done) }
    func updateUIView(_ view: TakeoffCanvasView, context: Context) { view.reduceMotion = reduceMotion; view.applyColorScheme(colorScheme) }
}

private final class DisplayLinkProxy: NSObject {
    let handler: @MainActor () -> Void
    init(_ handler: @escaping @MainActor () -> Void) { self.handler = handler }
    @objc func tick() { MainActor.assumeIsolated { handler() } }
}

private final class TakeoffCanvasView: UIView {
    var reduceMotion: Bool
    private var darkMode: Bool
    private let done: () -> Void
    private let backdropLayer = CALayer(), titleLabel = UILabel(), jetContainer = CALayer()
    private let contrailLayer = CAGradientLayer(), afterburnerLayer = CAGradientLayer(), jetLayer = CALayer()
    private var launched = false
    private var displayLink: CADisplayLink?
    private var completionWork: DispatchWorkItem?
    private var observers: [NSObjectProtocol] = []

    init(reduceMotion: Bool, colorScheme: ColorScheme, done: @escaping () -> Void) {
        self.reduceMotion = reduceMotion; self.darkMode = (colorScheme == .dark); self.done = done
        super.init(frame: .zero)
        isUserInteractionEnabled = false; clipsToBounds = true; backgroundColor = .clear
        layer.addSublayer(backdropLayer)

        titleLabel.text = "Apex"; titleLabel.font = PrivacyCoverView.titleFont()
        titleLabel.adjustsFontForContentSizeCategory = true; titleLabel.textAlignment = .center
        addSubview(titleLabel)

        let w = LockGeometry.jetSize.width, h = LockGeometry.jetSize.height
        jetContainer.bounds = CGRect(origin: .zero, size: LockGeometry.jetSize)

        contrailLayer.type = .axial; contrailLayer.anchorPoint = CGPoint(x: 0.5, y: 0.0)
        contrailLayer.bounds = CGRect(x: 0, y: 0, width: 10, height: 240)
        contrailLayer.position = CGPoint(x: w / 2, y: h - 8); contrailLayer.cornerRadius = 5
        contrailLayer.startPoint = CGPoint(x: 0.5, y: 0.0); contrailLayer.endPoint = CGPoint(x: 0.5, y: 1.0)
        contrailLayer.colors = [UIColor(hex: 0xFFB07A).withAlphaComponent(0.75).cgColor, UIColor(hex: 0xD97757).withAlphaComponent(0.42).cgColor, UIColor(hex: 0xD97757).withAlphaComponent(0).cgColor]
        contrailLayer.locations = [0.0, 0.35, 1.0]; contrailLayer.opacity = 0
        jetContainer.addSublayer(contrailLayer)

        afterburnerLayer.type = .radial; afterburnerLayer.bounds = CGRect(x: 0, y: 0, width: 38, height: 38)
        afterburnerLayer.position = CGPoint(x: w / 2, y: h - 6)
        afterburnerLayer.startPoint = CGPoint(x: 0.5, y: 0.5); afterburnerLayer.endPoint = CGPoint(x: 1.0, y: 1.0)
        afterburnerLayer.colors = [UIColor(hex: 0xFFB07A).withAlphaComponent(0.95).cgColor, UIColor(hex: 0xD97757).withAlphaComponent(0.55).cgColor, UIColor(hex: 0xD97757).withAlphaComponent(0).cgColor]
        afterburnerLayer.locations = [0.0, 0.45, 1.0]; afterburnerLayer.opacity = 0
        jetContainer.addSublayer(afterburnerLayer)

        if let img = UIImage(named: "Jet") { jetLayer.contents = img.cgImage; jetLayer.contentsScale = img.scale }
        jetLayer.contentsGravity = .resizeAspect; jetLayer.bounds = CGRect(origin: .zero, size: LockGeometry.jetSize)
        jetLayer.position = CGPoint(x: w / 2, y: h / 2)
        jetContainer.addSublayer(jetLayer)
        layer.addSublayer(jetContainer)
        applyColors()

        for name in [PrivacyShield.uncovered, UIApplication.didBecomeActiveNotification] {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.tryScheduleLaunch() }
            })
        }
    }

    required init?(coder: NSCoder) { fatalError() }
    deinit { displayLink?.invalidate(); completionWork?.cancel(); observers.forEach(NotificationCenter.default.removeObserver) }

    func applyColorScheme(_ scheme: ColorScheme) {
        let dark = (scheme == .dark); guard dark != darkMode else { return }
        darkMode = dark; applyColors()
    }

    private func applyColors() {
        withoutActions { backdropLayer.backgroundColor = (darkMode ? UIColor(hex: 0x262624) : UIColor(hex: 0xFAF9F5)).cgColor }
        titleLabel.textColor = darkMode ? UIColor(hex: 0xECEBE6) : UIColor(hex: 0x1F1E1D)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        guard newWindow == nil else { return }
        displayLink?.invalidate(); displayLink = nil; completionWork?.cancel(); completionWork = nil
        [layer, backdropLayer, titleLabel.layer, jetContainer, afterburnerLayer, contrailLayer].forEach { $0.removeAllAnimations() }
    }

    override func didMoveToWindow() { super.didMoveToWindow(); if window != nil { setNeedsLayout(); tryScheduleLaunch() } }
    override func safeAreaInsetsDidChange() { super.safeAreaInsetsDidChange(); if !launched { setNeedsLayout() } }

    override func layoutSubviews() {
        super.layoutSubviews()
        withoutActions {
            backdropLayer.frame = bounds
            if !launched {
                let center = lockJetCenter(in: self)
                jetContainer.position = center
                layoutApexTitle(titleLabel, under: center.y + LockGeometry.jetSize.height / 2, centerX: center.x)
            }
        }
        tryScheduleLaunch()
    }

    private var readyToLaunch: Bool {
        TakeoffGate.canLaunch(launched: launched, hasWindow: window != nil, bounds: bounds.size,
                              visibility: UIApplication.shared.appVisibility, privacyCovered: PrivacyShield.covered)
    }

    private func tryScheduleLaunch() {
        guard !launched, displayLink == nil, readyToLaunch else { return }
        let link = CADisplayLink(target: DisplayLinkProxy { [weak self] in self?.onNextFrame() }, selector: #selector(DisplayLinkProxy.tick))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func onNextFrame() {
        displayLink?.invalidate(); displayLink = nil
        guard readyToLaunch else { return }
        startFlight()
    }

    private func startFlight() {
        launched = true; Haptics.light()
        let easeOut = CAMediaTimingFunction(controlPoints: 0.23, 1.0, 0.32, 1.0)
        if reduceMotion || UIAccessibility.isReduceMotionEnabled {
            let dur: CFTimeInterval = 0.22
            withoutActions { layer.opacity = 0 }
            layer.add(caBasic("opacity", from: 1.0, to: 0.0, duration: dur, ease: easeOut), forKey: "apex.takeoff.reduceMotion")
            scheduleDone(after: dur + 0.03)
            return
        }
        let t0 = layer.convertTime(CACurrentMediaTime(), from: nil)
        let total: CFTimeInterval = 0.74, preloadDur: CFTimeInterval = 0.09, climbDur = total - preloadDur
        let preloadEase = CAMediaTimingFunction(controlPoints: 0.25, 0.1, 0.25, 1.0)
        let climbEase = CAMediaTimingFunction(controlPoints: 0.28, 0.04, 0.56, 1.0)
        let bankEase = CAMediaTimingFunction(controlPoints: 0.4, 0.0, 0.6, 1.0)
        let linear = CAMediaTimingFunction(name: .linear)

        let bgFade = caBasic("opacity", from: 1.0, to: 0.0, duration: 0.24, begin: t0 + 0.02, ease: easeOut, fillMode: .backwards)
        let titleGroup = caGroup([
            caBasic("opacity", from: 1.0, to: 0.0, duration: 0.18, ease: easeOut),
            caBasic("transform.translation.y", from: 0.0, to: 8.0, duration: 0.18, ease: easeOut)
        ], begin: t0, duration: 0.18)

        let start = jetContainer.position, preload = CGPoint(x: start.x - 1, y: start.y + 7)
        let dx = bounds.width * 0.56 + 75, dy = bounds.height * 0.78 + 95
        let end = CGPoint(x: start.x + dx, y: start.y - dy), control = CGPoint(x: start.x + dx * 0.10, y: start.y - dy * 0.48)
        let climbPath = CGMutablePath(); climbPath.move(to: preload); climbPath.addQuadCurve(to: end, control: control)
        let climbMove = CAKeyframeAnimation(keyPath: "position")
        climbMove.path = climbPath; climbMove.beginTime = preloadDur; climbMove.duration = climbDur; climbMove.timingFunction = climbEase; climbMove.fillMode = .forwards

        let jetGroup = caGroup([
            caBasic("position", from: NSValue(cgPoint: start), to: NSValue(cgPoint: preload), duration: preloadDur, ease: preloadEase),
            climbMove,
            caKeyframe("transform.rotation.z", values: [0.0, -3.5 * .pi / 180, 12.0 * .pi / 180, 32.0 * .pi / 180], times: [0, 0.12, 0.42, 1], eases: [preloadEase, easeOut, bankEase], duration: total),
            caKeyframe("transform.scale", values: [1.0, 0.96, 1.04, 0.54], times: [0, 0.12, 0.34, 1], eases: [preloadEase, easeOut, climbEase], duration: total),
            caKeyframe("opacity", values: [1.0, 1.0, 0.0], times: [0, 0.76, 1], eases: [linear, easeOut], duration: total)
        ], begin: t0, duration: total)

        let glowGroup = caGroup([
            caKeyframe("opacity", values: [0.0, 0.95, 0.75, 0.0, 0.0], times: [0, 0.13, 0.62, 0.95, 1], eases: [easeOut, linear, easeOut, linear], duration: total),
            caKeyframe("transform.scale", values: [0.55, 1.25, 1.0, 0.7, 0.7], times: [0, 0.14, 0.62, 0.95, 1], eases: [easeOut, linear, easeOut, linear], duration: total)
        ], begin: t0, duration: total)

        let trailGroup = caGroup([
            caKeyframe("transform.scale.y", values: [0.04, 0.04, 0.48, 1.05, 1.25], times: [0, 0.05, 0.22, 0.62, 1], eases: [linear, easeOut, easeOut, linear], duration: total),
            caKeyframe("opacity", values: [0.0, 0.0, 0.88, 0.58, 0.0, 0.0], times: [0, 0.04, 0.20, 0.62, 0.96, 1], eases: [linear, easeOut, linear, easeOut, linear], duration: total)
        ], begin: t0, duration: total)

        withoutActions {
            backdropLayer.opacity = 0; titleLabel.layer.opacity = 0; jetContainer.position = end
            jetContainer.opacity = 0; afterburnerLayer.opacity = 0; contrailLayer.opacity = 0
        }
        backdropLayer.add(bgFade, forKey: "apex.takeoff.bg")
        titleLabel.layer.add(titleGroup, forKey: "apex.takeoff.title")
        jetContainer.add(jetGroup, forKey: "apex.takeoff.jet")
        afterburnerLayer.add(glowGroup, forKey: "apex.takeoff.glow")
        contrailLayer.add(trailGroup, forKey: "apex.takeoff.trail")
        scheduleDone(after: total + 0.04)
    }

    private func scheduleDone(after delay: CFTimeInterval) {
        completionWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.done() }
        completionWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
}

/// Short messages at the top (errors in red); they leave by themselves after a few seconds, or on tap.
struct ToastView: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        ZStack {
            if let t = store.toast {
                HStack(spacing: 8) {
                    Image(systemName: t.isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
                        .foregroundStyle(t.isError ? Theme.danger : Theme.ok)
                    Text(t.text).font(.footnote).foregroundStyle(Theme.text).multilineTextAlignment(.leading)
                }
                .padding(.horizontal, 14).padding(.vertical, 10)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().stroke(Theme.border))
                .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
                .padding(.horizontal, 16).padding(.top, 6)
                .transition(.move(edge: .top).combined(with: .opacity))
                .onTapGesture { withAnimation(.snappy(duration: 0.2)) { store.toast = nil } }
                .task(id: t.id) {
                    try? await Task.sleep(nanoseconds: t.isError ? 4_500_000_000 : 2_500_000_000)
                    if store.toast?.id == t.id { withAnimation(.snappy(duration: 0.25)) { store.toast = nil } }
                }
                .accessibilityAddTraits(.isStaticText)
            }
        }
        .animation(.snappy(duration: 0.25), value: store.toast)
    }
}

/// Opaque privacy cover matching LockView's exact Jet + "Apex" anchor.
private final class PrivacyCoverView: UIView {
    private let jetView = UIImageView(image: UIImage(named: "Jet"))
    private let titleLabel = UILabel()

    override init(frame: CGRect) {
        super.init(frame: frame)
        autoresizingMask = [.flexibleWidth, .flexibleHeight]
        backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: 0x262624) : UIColor(hex: 0xFAF9F5) }
        jetView.contentMode = .scaleAspectFit; addSubview(jetView)
        titleLabel.text = "Apex"; titleLabel.font = Self.titleFont(); titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.textColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: 0xECEBE6) : UIColor(hex: 0x1F1E1D) }
        titleLabel.textAlignment = .center; addSubview(titleLabel)
    }

    required init?(coder: NSCoder) { fatalError() }

    static func titleFont() -> UIFont {
        let base = UIFont.preferredFont(forTextStyle: .largeTitle)
        return base.fontDescriptor.withDesign(.serif).map { UIFont(descriptor: $0, size: base.pointSize) } ?? base
    }

    override func safeAreaInsetsDidChange() { super.safeAreaInsetsDidChange(); setNeedsLayout() }

    override func layoutSubviews() {
        super.layoutSubviews()
        let center = lockJetCenter(in: self), sz = LockGeometry.jetSize
        jetView.frame = CGRect(x: center.x - sz.width / 2, y: center.y - sz.height / 2, width: sz.width, height: sz.height)
        layoutApexTitle(titleLabel, under: jetView.frame.maxY, centerX: center.x)
    }
}

/// Opaque cover installed synchronously when resigning active so app switcher snapshots never leak content.
enum PrivacyShield {
    private static let tag = 0xA9E7
    private static var installed = false
    @MainActor private(set) static var covered = false
    static let uncovered = Notification.Name("ApexPrivacyUncovered")

    @MainActor private static var interfaceStyle: UIUserInterfaceStyle = {
        switch UserDefaults.standard.string(forKey: "apex.appearance") {
        case "light": .light
        case "dark": .dark
        default: .unspecified
        }
    }()

    @MainActor static func setAppearance(_ scheme: ColorScheme?) {
        let style: UIUserInterfaceStyle = scheme == .light ? .light : scheme == .dark ? .dark : .unspecified
        interfaceStyle = style
        for w in UIApplication.activeWindows { w.viewWithTag(tag)?.overrideUserInterfaceStyle = style }
    }

    static func install(becameActive: @escaping @MainActor () -> Bool) {
        guard !installed else { return }
        installed = true
        let nc = NotificationCenter.default
        nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { _ in MainActor.assumeIsolated { cover() } }
        nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated {
                if becameActive() { dismissPresented() }
                DispatchQueue.main.async { uncover() }
            }
        }
    }

    @MainActor static func dismissPresented() {
        for w in UIApplication.activeWindows where w.rootViewController?.presentedViewController != nil {
            w.rootViewController?.dismiss(animated: false)
        }
    }

    @MainActor static func cover() {
        covered = true
        for w in UIApplication.activeWindows {
            if let existing = w.viewWithTag(tag) { existing.overrideUserInterfaceStyle = interfaceStyle; continue }
            let v = PrivacyCoverView(frame: w.bounds)
            v.tag = tag; v.overrideUserInterfaceStyle = interfaceStyle
            w.addSubview(v); v.layoutIfNeeded()
        }
    }

    @MainActor static func uncover() {
        guard UIApplication.shared.applicationState == .active else { return }
        for w in UIApplication.activeWindows { w.viewWithTag(tag)?.removeFromSuperview() }
        covered = false
        NotificationCenter.default.post(name: uncovered, object: nil)
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    weak var store: AppStore?

    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask { MediaRotation.orientations }

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self; return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in await self.store?.registerPush(token: deviceToken) }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [] }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let thread = response.notification.request.content.threadIdentifier
        guard !thread.isEmpty else { return }
        await MainActor.run { self.store?.open(fromNotification: thread) }
    }
}

enum PushRegistration {
    @MainActor static func request() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
        return granted
    }
}

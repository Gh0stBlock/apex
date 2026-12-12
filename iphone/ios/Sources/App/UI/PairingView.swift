// Pairing: scan the QR shown in Apex (Settings > Modules > iPhone Companion), create keys (Face ID),
// compare the 6-digit code on both screens, then wait for approval on the Mac.

import AVFoundation
import SwiftUI

struct PairingView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openURL) private var openURL
    @State private var scanning = false
    @State private var pendingScannedQR: String?
    @State private var step: Step = .welcome
    @State private var error: String?
    @State private var pairingTask: Task<Void, Never>?
    @State private var pausedByBackground = false

    enum Step: Equatable { case welcome, working(String), code(String, Date), done }

    var body: some View {
        ScrollView {
            VStack(spacing: 22) {
                Image(systemName: "laptopcomputer.and.iphone")
                    .font(.system(size: 52, weight: .light))
                    .foregroundStyle(Theme.accent)
                switch step {
                case .welcome:
                    VStack(spacing: 8) {
                        Text(L("Apex sur iPhone", "Apex on iPhone"))
                            .font(.system(.largeTitle, design: .serif))
                            .foregroundStyle(Theme.text)
                        Text(L("Suis et poursuis tes conversations Apex depuis ton iPhone.", "Follow and continue your Apex conversations from your iPhone."))
                            .font(.subheadline)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Theme.muted)
                    }
                    VStack(alignment: .leading, spacing: 14) {
                        OnboardingStepRow(
                            number: 1,
                            title: L("Active Tailscale", "Turn on Tailscale"),
                            detail: L("Même compte Tailscale actif sur ton Mac et cet iPhone.", "Same Tailscale account active on your Mac and this iPhone."),
                            linkTitle: L("Installer Tailscale", "Get Tailscale"),
                            linkAction: { if let u = URL(string: "https://tailscale.com/download/ios") { openURL(u) } }
                        )
                        OnboardingStepRow(
                            number: 2,
                            title: L("Affiche le QR code sur le Mac", "Show the QR code on your Mac"),
                            detail: L("Apex > Réglages > Modules > Accès iPhone (Tailscale) > Connecter un iPhone.", "Apex > Settings > Modules > iPhone Companion (Tailscale) > Connect an iPhone.")
                        )
                        OnboardingStepRow(
                            number: 3,
                            title: L("Scanne et compare le code", "Scan and match the code"),
                            detail: L("Confirme le code à 6 chiffres dans Apex sur le Mac.", "Confirm the 6-digit code in Apex on your Mac.")
                        )
                    }
                    .padding(16)
                    .frame(maxWidth: 360, alignment: .leading)
                    .cardSurface()

                    Button { error = nil; scanning = true } label: {
                        Label(L("Scanner le QR code", "Scan the QR code"), systemImage: "qrcode.viewfinder")
                            .frame(maxWidth: 280).padding(.vertical, 6)
                    }
                    .buttonStyle(.borderedProminent).tint(Theme.accent).controlSize(.large)
                    .accessibilityIdentifier("pairing.scan")
                case .working(let text):
                    ProgressView()
                    Text(text).multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                    Button(L("Annuler", "Cancel"), role: .cancel) { cancelPairing() }
                        .buttonStyle(.bordered).padding(.top, 4)
                        .accessibilityIdentifier("pairing.cancel")
                case .code(let code, let deadline):
                    Text(L("Compare ce code avec celui du Mac", "Compare this code with the Mac’s"))
                        .font(.headline).foregroundStyle(Theme.text).multilineTextAlignment(.center)
                    Text("\(code.prefix(3)) \(code.suffix(3))")
                        .font(.system(size: 46, weight: .semibold, design: .monospaced))
                        .foregroundStyle(Theme.text)
                        .accessibilityLabel("Code \(code.map(String.init).joined(separator: " "))")
                    Text(L("S’il est identique, clique Autoriser dans Apex sur le Mac. Sinon, refuse.", "If it matches, click Allow in Apex on the Mac. Otherwise, refuse."))
                        .multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        let left = max(0, Int(deadline.timeIntervalSince(ctx.date).rounded(.up)))
                        HStack(spacing: 8) {
                            ProgressView().controlSize(.small)
                            Text(String(format: "%d:%02d", left / 60, left % 60))
                                .font(.footnote.monospacedDigit()).foregroundStyle(Theme.faint)
                        }
                    }
                    .padding(.top, 4)
                    Button(L("Annuler", "Cancel"), role: .cancel) { cancelPairing() }
                        .buttonStyle(.bordered).padding(.top, 6)
                        .accessibilityIdentifier("pairing.cancel")
                case .done:
                    Image(systemName: "checkmark.circle.fill").font(.title).foregroundStyle(Theme.accent)
                    Text(L("Connecté", "Connected")).font(.title2).foregroundStyle(Theme.text)
                }
                if let error {
                    Text(error)
                        .font(.footnote)
                        .foregroundStyle(Theme.danger)
                        .multilineTextAlignment(.center)
                        .frame(maxWidth: 340)
                }
                Text(L("Liaison chiffrée de bout en bout par Tailscale et TLS épinglé. Les clés de cet iPhone ne quittent pas sa puce sécurisée.", "End-to-end encrypted link over Tailscale and pinned TLS. This iPhone’s keys never leave its secure chip."))
                    .font(.caption).multilineTextAlignment(.center).foregroundStyle(Theme.faint)
                    .frame(maxWidth: 340).padding(.top, 8)
            }
            .padding(28)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .fullScreenCover(isPresented: $scanning, onDismiss: {
            if let qr = pendingScannedQR {
                pendingScannedQR = nil
                start(qr)
            }
        }) {
            ScannerScreen(onCode: { pendingScannedQR = $0; scanning = false }, onCancel: { scanning = false }).ignoresSafeArea()
        }
        .onAppear {
            #if DEBUG
            if let url = ProcessInfo.processInfo.environment["APEX_PAIR_URL"] ?? UserDefaults.standard.string(forKey: "apexPairURL") { start(url) }
            #endif
        }
        .onDisappear { pairingTask?.cancel() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            if pairingTask != nil {
                pausedByBackground = true
                pairingTask?.cancel()
            }
        }
    }

    private func cancelPairing() {
        pausedByBackground = false
        pairingTask?.cancel()
    }

    private func start(_ text: String) {
        guard pairingTask == nil else { return }
        guard let code = PairingCode(text) else {
            error = L("Ce QR code n’est pas celui d’Apex, ou le Mac n’est pas dans ton réseau Tailscale.", "This is not Apex’s QR code, or the Mac is not on your Tailscale network.")
            return
        }
        pausedByBackground = false
        step = .working(L("Création des clés et connexion au Mac…", "Creating keys and connecting to the Mac…"))
        error = nil
        pairingTask = Task {
            defer { pairingTask = nil }
            var progress: AppStore.PairingProgress?
            do {
                let p = try await store.beginPairing(code)
                let deadline = Date().addingTimeInterval(150)
                progress = p; step = .code(p.code, deadline)
                while Date() < deadline {
                    try await Task.sleep(nanoseconds: 1_500_000_000)
                    do {
                        if try await p.poll() != nil { step = .done; Haptics.success(); return }
                    } catch ApexError.offline { continue }
                    catch ApexError.server(let status, _) where status == 429 || status >= 500 { continue }
                }
                throw ApexError.server(408, "timeout")
            } catch {
                progress?.close()
                guard store.phase == .unpaired else { return }
                step = .welcome
                if !Keychain.wipeAll() { UserDefaults.standard.set(true, forKey: "apex.pendingUnpairWipe") }
                switch error {
                case is CancellationError:
                    self.error = pausedByBackground
                        ? L("Appairage mis en pause en arrière-plan. Scanne le QR code pour reprendre.", "Pairing paused in the background. Scan the QR code to resume.")
                        : nil
                case ApexError.server(_, "refused"): self.error = L("Appairage refusé sur le Mac.", "Pairing refused on the Mac.")
                case ApexError.server(_, "timeout"): self.error = L("Pas de réponse du Mac. Recommence depuis Apex.", "No answer from the Mac. Start again from Apex.")
                case ApexError.offline: self.error = L("Mac injoignable. Vérifie que Tailscale est actif sur ton Mac et cet iPhone, et que le QR code est encore affiché.", "Mac unreachable. Make sure Tailscale is active on your Mac and this iPhone, and the QR code is still shown.")
                case KeyError.cancelled: self.error = L("Face ID est nécessaire pour appairer.", "Face ID is needed to pair.")
                default: self.error = L("L’appairage a échoué. Génère un nouveau QR code dans Apex.", "Pairing failed. Make a new QR code in Apex.")
                }
                pausedByBackground = false
                if self.error != nil { Haptics.error() }
            }
        }
    }
}

private struct OnboardingStepRow: View {
    let number: Int
    let title: String
    let detail: String
    var linkTitle: String? = nil
    var linkAction: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Text("\(number)")
                .font(.caption.weight(.bold).monospacedDigit())
                .foregroundStyle(.white)
                .frame(width: 22, height: 22)
                .background(Theme.accent, in: Circle())
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Text(detail).font(.caption).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
                if let linkTitle, let linkAction {
                    Button(action: linkAction) {
                        HStack(spacing: 4) {
                            Text(linkTitle)
                            Image(systemName: "arrow.up.right").font(.caption2.weight(.semibold))
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 2)
                }
            }
        }
    }
}

struct ScannerScreen: UIViewControllerRepresentable {
    let onCode: (String) -> Void; let onCancel: () -> Void
    func makeUIViewController(context: Context) -> ScannerViewController {
        let vc = ScannerViewController(); vc.onCode = onCode; vc.onCancel = onCancel; return vc
    }
    func updateUIViewController(_ vc: ScannerViewController, context: Context) {}
    static func dismantleUIViewController(_ vc: ScannerViewController, coordinator: ()) { vc.stopCapture() }
}

final class ScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCode: ((String) -> Void)?; var onCancel: (() -> Void)?
    private let session = AVCaptureSession(), sessionQueue = DispatchQueue(label: "com.apex.mobile.scanner"), hint = UILabel()
    private let settingsButton = UIButton(type: .system)
    private var preview: AVCaptureVideoPreviewLayer?; private var done = false; private var visible = false; private var configured = false
    private var observers: [NSObjectProtocol] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let guide = UIView()
        guide.layer.borderColor = UIColor.white.cgColor; guide.layer.borderWidth = 3; guide.layer.cornerRadius = 24
        hint.text = L("Vise le QR code affiché par Apex sur le Mac", "Point at the QR code shown by Apex on the Mac")
        hint.textColor = .white; hint.font = .systemFont(ofSize: 16, weight: .medium); hint.textAlignment = .center; hint.numberOfLines = 0
        settingsButton.setTitle(L("Ouvrir les Réglages", "Open Settings"), for: .normal)
        settingsButton.titleLabel?.font = .systemFont(ofSize: 16, weight: .semibold)
        settingsButton.tintColor = .white
        settingsButton.backgroundColor = UIColor(red: 0.85, green: 0.47, blue: 0.34, alpha: 1)
        settingsButton.layer.cornerRadius = 12
        settingsButton.contentEdgeInsets = UIEdgeInsets(top: 10, left: 18, bottom: 10, right: 18)
        settingsButton.isHidden = true
        settingsButton.addAction(UIAction { _ in
            if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
        }, for: .touchUpInside)
        let close = UIButton(type: .system)
        close.setTitle(L("Annuler", "Cancel"), for: .normal); close.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold); close.tintColor = .white
        close.addAction(UIAction { [weak self] _ in self?.stopCapture(); self?.onCancel?() }, for: .touchUpInside)
        for v in [guide, hint, settingsButton, close] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        NSLayoutConstraint.activate([
            guide.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            guide.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -30),
            guide.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: 0.72),
            guide.heightAnchor.constraint(equalTo: guide.widthAnchor),
            hint.topAnchor.constraint(equalTo: guide.bottomAnchor, constant: 24),
            hint.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 30),
            hint.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -30),
            settingsButton.topAnchor.constraint(equalTo: hint.bottomAnchor, constant: 16),
            settingsButton.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            settingsButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            close.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -24),
            close.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
            close.widthAnchor.constraint(greaterThanOrEqualToConstant: 88),
            close.centerXAnchor.constraint(equalTo: view.centerXAnchor)
        ])
        let nc = NotificationCenter.default
        observers = [
            nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.pauseCapture() } },
            nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.startIfVisible() } }
        ]
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated); visible = true
        AVCaptureDevice.requestAccess(for: .video) { [weak self] ok in
            DispatchQueue.main.async {
                guard let self, self.visible, !self.done else { return }
                ok ? self.startIfVisible() : self.denied()
            }
        }
    }

    private func startIfVisible() {
        guard visible, !done, UIApplication.shared.applicationState == .active, AVCaptureDevice.authorizationStatus(for: .video) == .authorized else { return }
        settingsButton.isHidden = true
        hint.text = L("Vise le QR code affiché par Apex sur le Mac", "Point at the QR code shown by Apex on the Mac")
        if !configured {
            guard let dev = AVCaptureDevice.default(for: .video), let input = try? AVCaptureDeviceInput(device: dev), session.canAddInput(input) else { return denied() }
            session.addInput(input)
            let out = AVCaptureMetadataOutput()
            guard session.canAddOutput(out) else { return denied() }
            session.addOutput(out); out.setMetadataObjectsDelegate(self, queue: .main); out.metadataObjectTypes = [.qr]
            let pl = AVCaptureVideoPreviewLayer(session: session)
            pl.videoGravity = .resizeAspectFill; pl.frame = view.bounds; view.layer.insertSublayer(pl, at: 0)
            preview = pl; configured = true
        }
        let s = session
        sessionQueue.async { if !s.isRunning { s.startRunning() } }
    }

    private func pauseCapture() { let s = session; sessionQueue.async { if s.isRunning { s.stopRunning() } } }
    func stopCapture() { visible = false; pauseCapture() }
    deinit { observers.forEach(NotificationCenter.default.removeObserver) }
    private func denied() {
        hint.text = L("Apex n’a pas accès à l’appareil photo.\nAutorise-le dans Réglages > Apex > Appareil photo.", "Apex needs camera access to scan the QR code.\nAllow it in Settings > Apex > Camera.")
        settingsButton.isHidden = false
    }
    override func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); preview?.frame = view.bounds }
    override func viewWillDisappear(_ animated: Bool) { super.viewWillDisappear(animated); stopCapture() }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        let code = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue
        MainActor.assumeIsolated { self.handle(code) }
    }

    private func handle(_ code: String?) {
        guard visible, !done, UIApplication.shared.applicationState == .active, let code else { return }
        guard PairingCode(code) != nil else {
            hint.text = L("Ce n’est pas le QR code d’Apex.\nSur le Mac : Apex > Réglages > Modules > Accès iPhone.", "This is not Apex’s QR code.\nOn the Mac: Apex > Settings > Modules > iPhone Companion."); return
        }
        done = true; stopCapture(); Haptics.success(); onCode?(code)
    }
}

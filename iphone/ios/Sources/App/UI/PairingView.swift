// Pairing: scan the QR shown in Apex (Réglages > iPhone), create the keys (Face ID), compare the
// 6-digit code on both screens, then wait for approval on the Mac.

import AVFoundation
import SwiftUI

struct PairingView: View {
    @Environment(AppStore.self) private var store
    @State private var scanning = false
    @State private var step: Step = .welcome
    @State private var error: String?
    @State private var pairingTask: Task<Void, Never>?

    enum Step: Equatable { case welcome, working(String), code(String), done }

    var body: some View {
        VStack(spacing: 22) {
            Spacer()
            Image(systemName: "laptopcomputer.and.iphone").font(.system(size: 54, weight: .light)).foregroundStyle(Theme.accent)
            switch step {
            case .welcome:
                Text(L("Apex sur iPhone", "Apex on iPhone")).font(.system(.largeTitle, design: .serif)).foregroundStyle(Theme.text)
                Text(L("Sur le Mac : Apex > Réglages > iPhone > Connecter un iPhone. Puis scanne le QR code affiché.", "On the Mac: Apex > Settings > iPhone > Connect an iPhone. Then scan the QR code shown."))
                    .multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                Button { error = nil; scanning = true } label: {
                    Label(L("Scanner le QR code", "Scan the QR code"), systemImage: "qrcode.viewfinder").frame(maxWidth: 280).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent).tint(Theme.accent).controlSize(.large)
            case .working(let text):
                ProgressView()
                Text(text).foregroundStyle(Theme.muted)
            case .code(let code):
                Text(L("Compare ce code avec celui du Mac", "Compare this code with the Mac’s")).font(.headline).foregroundStyle(Theme.text)
                Text("\(code.prefix(3)) \(code.suffix(3))").font(.system(size: 46, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.text)
                    .accessibilityLabel("Code \(code.map(String.init).joined(separator: " "))")
                Text(L("S’il est identique, clique Autoriser dans Apex sur le Mac. Sinon, refuse.", "If it matches, click Allow in Apex on the Mac. Otherwise, refuse.")).multilineTextAlignment(.center).foregroundStyle(Theme.muted)
                ProgressView().padding(.top, 6)
            case .done:
                Text(L("Connecté", "Connected")).font(.title2).foregroundStyle(Theme.text)
            }
            if let error { Text(error).font(.footnote).foregroundStyle(Theme.danger).multilineTextAlignment(.center) }
            Spacer()
            Text(L("Liaison chiffrée de bout en bout par Tailscale et TLS épinglé. Les clés de cet iPhone ne quittent pas sa puce sécurisée.", "End-to-end encrypted link over Tailscale and pinned TLS. This iPhone’s keys never leave its secure chip."))
                .font(.caption).multilineTextAlignment(.center).foregroundStyle(Theme.faint)
        }
        .padding(28).frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.bg.ignoresSafeArea())
        .fullScreenCover(isPresented: $scanning) {
            ScannerScreen(onCode: { scanning = false; start($0) }, onCancel: { scanning = false }).ignoresSafeArea()
        }
        .onAppear {
            #if DEBUG
            if let url = ProcessInfo.processInfo.environment["APEX_PAIR_URL"] ?? UserDefaults.standard.string(forKey: "apexPairURL") { start(url) }
            #endif
        }
        .onDisappear { pairingTask?.cancel() }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in pairingTask?.cancel() }
    }

    private func start(_ text: String) {
        guard pairingTask == nil else { return }
        guard let code = PairingCode(text) else {
            error = L("Ce QR code n’est pas celui d’Apex, ou le Mac n’est pas dans ton réseau Tailscale.", "This is not Apex’s QR code, or the Mac is not on your Tailscale network.")
            return
        }
        step = .working(L("Création des clés et connexion au Mac…", "Creating keys and connecting to the Mac…"))
        error = nil
        pairingTask = Task {
            defer { pairingTask = nil }
            var progress: AppStore.PairingProgress?
            do {
                let p = try await store.beginPairing(code)
                progress = p; step = .code(p.code)
                let deadline = Date().addingTimeInterval(150)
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
                case is CancellationError: self.error = nil
                case ApexError.server(_, "refused"): self.error = L("Appairage refusé sur le Mac.", "Pairing refused on the Mac.")
                case ApexError.server(_, "timeout"): self.error = L("Pas de réponse du Mac. Recommence depuis Apex.", "No answer from the Mac. Start again from Apex.")
                case ApexError.offline: self.error = L("Mac injoignable. Tailscale doit être actif sur cet iPhone, et le QR code encore affiché.", "Mac unreachable. Tailscale must be on on this iPhone, and the QR code still shown.")
                case KeyError.cancelled: self.error = L("Face ID est nécessaire pour appairer.", "Face ID is needed to pair.")
                default: self.error = L("L’appairage a échoué. Génère un nouveau QR code dans Apex.", "Pairing failed. Make a new QR code in Apex.")
                }
                Haptics.error()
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
    private var preview: AVCaptureVideoPreviewLayer?; private var done = false; private var visible = false; private var configured = false
    private var observers: [NSObjectProtocol] = []

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let guide = UIView()
        guide.layer.borderColor = UIColor.white.cgColor; guide.layer.borderWidth = 3; guide.layer.cornerRadius = 24
        hint.text = L("Vise le QR code affiché par Apex sur le Mac", "Point at the QR code shown by Apex on the Mac")
        hint.textColor = .white; hint.font = .systemFont(ofSize: 16, weight: .medium); hint.textAlignment = .center; hint.numberOfLines = 0
        let close = UIButton(type: .system)
        close.setTitle(L("Annuler", "Cancel"), for: .normal); close.titleLabel?.font = .systemFont(ofSize: 17, weight: .semibold); close.tintColor = .white
        close.addAction(UIAction { [weak self] _ in self?.stopCapture(); self?.onCancel?() }, for: .touchUpInside)
        for v in [guide, hint, close] { v.translatesAutoresizingMaskIntoConstraints = false; view.addSubview(v) }
        NSLayoutConstraint.activate([
            guide.centerXAnchor.constraint(equalTo: view.centerXAnchor),
            guide.centerYAnchor.constraint(equalTo: view.centerYAnchor, constant: -30),
            guide.widthAnchor.constraint(equalTo: view.widthAnchor, multiplier: 0.72),
            guide.heightAnchor.constraint(equalTo: guide.widthAnchor),
            hint.topAnchor.constraint(equalTo: guide.bottomAnchor, constant: 28),
            hint.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 30),
            hint.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -30),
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
    private func denied() { hint.text = L("Apex n’a pas accès à l’appareil photo.\nRéglages > Apex > Appareil photo.", "Apex has no access to the camera.\nSettings > Apex > Camera.") }
    override func viewDidLayoutSubviews() { super.viewDidLayoutSubviews(); preview?.frame = view.bounds }
    override func viewWillDisappear(_ animated: Bool) { super.viewWillDisappear(animated); stopCapture() }

    nonisolated func metadataOutput(_ output: AVCaptureMetadataOutput, didOutput objects: [AVMetadataObject], from connection: AVCaptureConnection) {
        let code = (objects.first as? AVMetadataMachineReadableCodeObject)?.stringValue
        MainActor.assumeIsolated { self.handle(code) }
    }

    private func handle(_ code: String?) {
        guard visible, !done, UIApplication.shared.applicationState == .active, let code else { return }
        guard PairingCode(code) != nil else {
            hint.text = L("Ce n’est pas le QR code d’Apex.\nSur le Mac : Apex > Réglages > iPhone.", "This is not Apex’s QR code.\nOn the Mac: Apex > Settings > iPhone."); return
        }
        done = true; stopCapture(); Haptics.success(); onCode?(code)
    }
}

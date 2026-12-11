// Simulator-only rendering probe. Uses synthetic metadata, no launch/pairing, no credentials,
// no microphone, no network client. Captures only this isolated test window, never a real phone.

import SwiftUI
import UIKit
import PhotosUI

@main @MainActor
struct ApexLayoutProbe: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var store = LayoutProbe.makeStore()
    private let dark = LayoutProbe.env("APEX_PROBE_STYLE") == "dark"

    var body: some Scene {
        WindowGroup {
            RootView().environment(store).tint(Theme.accent)
                .preferredColorScheme(dark ? .dark : .light)
                .dynamicTypeSize(LayoutProbe.env("APEX_PROBE_TEXT_SIZE") == "large" ? .xxxLarge : .large)
                .task { await LayoutProbe.run(store: store, style: dark ? "dark" : "light") }
        }
    }
}

@MainActor enum LayoutProbe {
    private static var keyboardFrame = CGRect.zero
    static func env(_ key: String) -> String? { ProcessInfo.processInfo.environment[key] }

    static func probeDir() -> URL {
        let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0].appendingPathComponent("LayoutProbe")
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    static func writeJSON(_ value: Any, to name: String) {
        if let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]) {
            try? data.write(to: probeDir().appendingPathComponent(name))
        }
    }

    static func rect(_ r: CGRect) -> [Double] { [r.origin.x, r.origin.y, r.width, r.height].map(Double.init) }

    static func recordGesture(_ stage: String, value: DragGesture.Value, intent: DrawerPan.Intent) {
        let url = probeDir().appendingPathComponent("gestures.log")
        let line = "\(stage) \(intent.rawValue) start=\(value.startLocation.x),\(value.startLocation.y) delta=\(value.translation.width),\(value.translation.height) predicted=\(value.predictedEndTranslation.width)\n"
        if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
        if let file = try? FileHandle(forWritingTo: url) { _ = try? file.seekToEnd(); try? file.write(contentsOf: Data(line.utf8)); try? file.close() }
    }

    static func makeStore() -> AppStore {
        if env("APEX_PROBE_RESET_UI") == "1" {
            for key in ["apex.organizerExpansion", "apex.collapsedCategories", "apex.usageDetailed"] { UserDefaults.standard.removeObject(forKey: key) }
            Language.choice = env("APEX_PROBE_LANGUAGE") ?? "fr"
        }
        let store = AppStore()
        store.phase = .ready; store.locked = false; store.online = true
        store.accounts = [Account(id: "demo", provider: "claude", label: "Compte démo", letter: "D", color: "#D97757", loggedIn: true,
            models: [ModelOption(value: "demo", label: "Démo")], usage: Usage(status: "allowed",
            fiveHour: UsageWindow(utilization: 0.32, resetsAt: Date().timeIntervalSince1970 + 3600),
            sevenDay: UsageWindow(utilization: 0.61, resetsAt: Date().timeIntervalSince1970 + 86400), updatedAt: 0), needsAttention: false)]
        for i in 1..<min(4, max(1, Int(env("APEX_PROBE_ACCOUNTS") ?? "1") ?? 1)) {
            var account = store.accounts[0]
            account.id = "demo-account-\(i)"; account.label = "Compte démo \(i + 1)"; account.letter = String(i + 1)
            store.accounts.append(account)
        }
        store.prefs = Prefs(defaultModel: "demo", defaultEffort: "high", defaultMode: "plan", language: "fr", recentFolders: [],
            collapsedCategories: ["dev": false, "marketing": false, "operation": false, "productivite": false, "autre": false], expandedOrganizers: ["parent"])
        store.projects = [Project(id: "demo-project", name: "Projet de démonstration", folder: "~/code/demo")]
        store.wallet = WalletInfo(address: "0x000000000000000000000000000000000000dEaD")
        let titles = ["Coordination de la navigation mobile", "Corriger le cadrage sous la Dynamic Island", "Rendre le menu de gauche plus lisible",
            "Préparer le prochain point d’équipe", "Organiser les notes de recherche", "Une autre conversation de démonstration"]
        for i in titles.indices {
            store.sessions.append(Summary(id: i == 0 ? "parent" : "demo-\(i)", provider: "claude", title: titles[i], folder: "~/code/demo", accountId: "demo", model: "demo",
                effort: "high", permissionMode: "plan", pinned: false, archived: false, category: i < 3 ? "dev" : Categories.all[i - 2].id,
                lastActivityAt: Date().timeIntervalSince1970 * 1000 - Double(i) * 60000, status: i == 1 ? "running" : "idle", heldElsewhere: false,
                projectId: i < 3 ? "demo-project" : nil, unread: i == 2, coordinatorId: i == 1 || i == 2 ? "parent" : nil))
        }
        store.selected = "parent"
        let model = ConversationModel(id: "parent")
        model.loaded = true
        model.items = [ChatItem(id: "u", kind: "user", text: "Vérifie le menu et le cadrage de cette vue de test."),
                       ChatItem(id: "a", kind: "text", text: "Cette conversation contient uniquement des données fictives pour vérifier la mise en page.", phase: "final")]
        model.revision = 1
        store.convs["parent"] = model
        if env("APEX_PROBE_TAB") == "projects" { store.drawerTab = "projects" }
        if env("APEX_PROBE_ARCHIVED") == "1" { store.showArchived = true; for i in store.sessions.indices { store.sessions[i].archived = true } }
        if env("APEX_PROBE_MODE") == "interactive" { store.sessions[1].status = "idle" }
        let scenario = env("APEX_PROBE_SCENARIO") ?? ""
        if scenario == "key-recovery" {
            store.phase = .loading; store.locked = true
            store.launchFailure = L("Impossible de charger les clés de cet iPhone.", "Could not load this iPhone's keys.")
            return store
        }
        if !scenario.isEmpty {
            store.accounts[0].models = [ModelOption(value: "demo", label: "Modèle de démonstration avec un nom très long", efforts: ["high", "max"], defaultEffort: "high"),
                ModelOption(value: "compact", label: "Compact", efforts: ["low", "medium"], defaultEffort: "medium")]
            store.accounts.append(Account(id: "codex", provider: "codex", label: "Codex démo", letter: "X", color: "#10A37F", loggedIn: true,
                models: [ModelOption(value: "gpt-demo", label: "GPT démo", efforts: ["low", "medium"], defaultEffort: "medium")], defaultModel: "gpt-demo", defaultEffort: "medium", needsAttention: false))
            var disconnected = store.accounts[0]; disconnected.id = "disconnected"; disconnected.label = "Compte déconnecté"; disconnected.loggedIn = false
            store.accounts.append(disconnected)
            store.prefs?.recentFolders = ["~/code/demo"]
            store.resetDraftDefaults()
        }
        switch scenario {
        case "draft": store.select(nil)
        case "photos", "attachments":
            store.select(nil)
            let image = syntheticImage()
            let draft = store.composerDraft(nil)
            draft.images = [image.jpegData(compressionQuality: 0.8)!.base64EncodedString()]; draft.thumbs = [image]; draft.text = "Photo de test conservée"
            if scenario == "photos" { draft.importPhotos([PhotosPickerItem(itemIdentifier: "apex-synthetic-missing-photo")]) }
        case "pending":
            store.select(nil)
            let image = syntheticImage().jpegData(compressionQuality: 0.8)!.base64EncodedString()
            let body = try! JSONSerialization.data(withJSONObject: ["images": [["base64": image]]])
            store.pendingStart = Outgoing(id: "synthetic-pending", text: "Brouillon récupéré de test", images: 1, state: .unknown,
                prepared: PreparedMutation(method: "start", target: "/v1/call/start", body: body, operationId: "synthetic-pending", epoch: "synthetic"))
        case "history-error": model.items = []; model.loaded = false; model.loadFailed = true; model.revision += 1
        case "offline": store.online = false; store.connecting = false
        case "transcribing": store.composerDraft("parent").dictation.state = .transcribing
        case "activity": store.sessions[1].status = "waiting"
        case "unpaired": store.phase = .unpaired
        case "custom-folder":
            // A folder created on the Mac, holding one synthetic conversation (built-in category kept).
            let folder = "folder:0c1f6a52-6c8e-4b8e-9a3c-2f4d5e6a7b8c"
            store.prefs?.customFolders = [CustomFolder(id: folder, name: "Dossier du Mac")]
            store.prefs?.collapsedCategories?[folder] = false
            if let i = store.sessions.firstIndex(where: { $0.id == "demo-4" }) { store.sessions[i].folderId = folder }
        case _ where scenario.hasPrefix("media"): store.phase = .loading
        default: break
        }
        if env("APEX_PROBE_CONTENT") == "en" { englishDemo(store) }
        if env("APEX_PROBE_DRAWER") == "1" { store.drawerOpen = true }
        return store
    }

    /// APEX_PROBE_CONTENT=en: neutral English synthetic content for review/demo captures (no personal
    /// names, folders or projects). Default probe content and checks are unchanged.
    static func englishDemo(_ store: AppStore) {
        Language.choice = "en"
        let modelNames = ["demo": "Opus", "compact": "Sonnet", "gpt-demo": "GPT"]
        for i in store.accounts.indices {
            let id = store.accounts[i].id
            store.accounts[i].label = id == "codex" ? "Codex" : id == "disconnected" ? "Claude (signed out)" : i == 0 ? "Claude" : "Claude \(i + 1)"
            store.accounts[i].letter = id == "codex" ? "X" : "C"
            for m in store.accounts[i].models.indices { store.accounts[i].models[m].label = modelNames[store.accounts[i].models[m].value] ?? "Model" }
        }
        store.prefs?.language = "en"
        store.prefs?.systemFolders = [SystemFolder(id: "dev", name: "Development"), SystemFolder(id: "marketing", name: "Design"),
            SystemFolder(id: "operation", name: "Operations"), SystemFolder(id: "productivite", name: "Research"), SystemFolder(id: "autre", name: "Other")]
        if store.prefs?.recentFolders.isEmpty == false { store.prefs?.recentFolders = ["~/code/weather-app"] }
        store.projects = [Project(id: "demo-project", name: "Weather app", folder: "~/code/weather-app")]
        let titles = ["Add dark mode to Settings", "Fix the layout under the Dynamic Island", "Write tests for the sync engine",
            "Draft the release notes", "Summarize the research notes", "Refactor the API client"]
        for i in store.sessions.indices where i < titles.count {
            store.sessions[i].title = titles[i]; store.sessions[i].folder = "~/code/weather-app"
        }
        if let i = store.sessions.firstIndex(where: { $0.id == "parent" }), store.sessions[i].status == "idle" { store.sessions[i].status = "waiting" }
        if let model = store.convs["parent"], model.loadFailed == false {
            model.items = [
                ChatItem(id: "u", kind: "user", text: "Add a dark mode option to the Settings screen and remember the choice."),
                ChatItem(id: "t1", kind: "tool", name: "Read", input: .object(["file_path": .string("Sources/Settings/SettingsView.swift")]), result: "142 lines", done: true),
                ChatItem(id: "t2", kind: "tool", name: "Edit", input: .object(["file_path": .string("Sources/Settings/SettingsView.swift")]), result: "Updated", done: true),
                ChatItem(id: "a", kind: "text", text: "I added an **Appearance** section with Light, Dark and System options, saved in `UserDefaults`. Next I want to run the settings tests to check nothing else changed.", phase: "final")
            ]
            model.approvals = [Approval(approvalId: "demo-approval", provider: "claude", toolName: "Bash", description: "Run the settings tests",
                inputPreview: "swift test --filter SettingsTests", sensitive: false)]
            store.probeApprovalDetails["demo-approval"] = (ApprovalDetail(approvalId: "demo-approval", conversationId: "parent", provider: "claude",
                toolName: "Bash", description: "Run the settings tests", input: .object(["command": .string("swift test --filter SettingsTests")]),
                sensitive: false), "synthetic-digest")
            model.revision += 1
        }
        store.wallet = nil
        if store.newDraft.folder != nil { store.newDraft.folder = "~/code/weather-app" }
        if let text = env("APEX_PROBE_DRAFT_TEXT") { store.composerDraft(store.selected).text = text }
    }

    static func syntheticImage() -> UIImage {
        let format = UIGraphicsImageRendererFormat(); format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: 96, height: 64), format: format).image { context in
            UIColor.systemTeal.setFill(); context.fill(CGRect(x: 0, y: 0, width: 96, height: 64))
        }
    }

    static func runtimeChecks(_ store: AppStore) async {
        var checks: [[String: Any]] = [], limits: [String] = []
        func check(_ value: Bool, _ name: String) { checks.append(["name": name, "passed": value]) }
        func awaitPhotos(_ draft: ComposerDraft) async {
            for _ in 0..<100 where draft.photoImporting { try? await Task.sleep(for: .milliseconds(100)) }
        }
        check(store.client == nil && Bundle.main.bundleIdentifier == "com.apex.mobile.layoutprobe", "checks run only in the isolated client-free simulator app")
        store.resetDraftDefaults()
        let draft = store.composerDraft(nil)
        draft.text = "Synthetic retained draft"; store.setDraftAccount("codex"); store.newDraft.folder = "~/chosen"
        store.select("parent"); store.select(nil)
        check(store.newDraft.accountId == "codex" && store.newDraft.model == "gpt-demo" && store.newDraft.effort == "medium" && store.newDraft.folder == "~/chosen" && draft.text == "Synthetic retained draft", "returning to a nonempty new draft preserves account/model/effort/folder/text")
        draft.text = ""; draft.dictation.state = .transcribing
        store.select("parent"); store.select(nil)
        check(store.newDraft.accountId == "codex" && draft.dictation.state == .transcribing, "an unfinished transcription preserves new-draft choices even before text arrives")
        draft.dictation.state = .idle; draft.text = "Synthetic retained draft"
        store.setDraftAccount("demo"); store.newDraft.effort = "max"; store.setDraftModel("compact")
        check(store.newDraft.model == "compact" && store.newDraft.effort == "medium", "changing model replaces an incompatible effort in the actual store")

        if store.setRichPreviews(true) {
            check(store.richPreviews, "a saved notification preview preference reads back from the isolated Keychain")
            check(store.setRichPreviews(false) && !store.richPreviews, "an existing Keychain preference updates without delete/recreate")
        } else {
            let status = SecItemCopyMatching([kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: Keychain.base, kSecAttrAccount as String: "previews", kSecUseDataProtectionKeychain as String: true] as CFDictionary, nil)
            check(status == errSecMissingEntitlement && !store.richPreviews, "an unsigned simulator's Keychain denial fails closed without claiming a saved preference")
            limits.append("Keychain success/update not validated by this unsigned probe; read status \(status). Signed-device confirmation is required.")
        }
        check(await store.sendDiagnostics(["synthetic check"]) == false, "diagnostics cannot report success without a client")
        do { _ = try await store.folders("~"); check(false, "folder failures remain errors") }
        catch { check(error as? ApexError == .unpaired, "folder failures remain errors instead of an empty directory") }

        do {
            let image = syntheticImage(), encoded = image.jpegData(compressionQuality: 0.8)!.base64EncodedString()
            let selection = ComposerDraft.PhotoSelection { try await Task.sleep(for: .milliseconds(80)); return image.jpegData(compressionQuality: 0.8) }
            draft.images = [encoded]; draft.thumbs = [image]
            draft.importPhotoBatch([selection]); store.select("parent"); await awaitPhotos(draft)
            check(!draft.photoImporting && draft.photoImportError == nil && draft.images.count == 2 && draft.thumbs.count == 2, "JPEG transfer/downsampling/encoding appends without losing an existing attachment after navigation")
            check(store.composerDraft("parent").images.isEmpty, "an import cannot attach its images to the newly selected conversation")
            draft.importPhotoBatch([selection, selection, selection, selection]); await awaitPhotos(draft)
            check(draft.images.count == 4 && draft.thumbs.count == 4, "successful asynchronous imports stop at the four-photo capacity")
            draft.images = Array(repeating: encoded, count: 4); draft.thumbs = Array(repeating: image, count: 4)
            let missing = PhotosPickerItem(itemIdentifier: "apex-synthetic-nonexistent")
            draft.importPhotos([missing])
            check(!draft.photoImporting && draft.images.count == 4, "a full draft does not start an over-capacity import")
            draft.removePhoto(0)
            check(draft.images.count == 3 && draft.thumbs.count == 3, "removing a photo keeps attachment bytes and thumbnails aligned")
            draft.importPhotos([missing]); await awaitPhotos(draft)
            check(draft.photoImportError != nil && !draft.photoImporting && draft.images.count == 3, "a failed transfer is explicit and preserves existing photos")
            draft.retryPhotos(); draft.cancelPhotoImport(); try? await Task.sleep(for: .milliseconds(150))
            check(!draft.photoImporting && draft.photoImportError == nil && draft.images.count == 3, "cancellation owns late photo completions and preserves completed attachments")

            draft.importPhotoBatch([ComposerDraft.PhotoSelection {
                // An uncooperative provider may finish after cancellation. Its bytes must be ignored.
                try? await Task.sleep(for: .milliseconds(120)); return image.jpegData(compressionQuality: 0.8)
            }])
            await Task.yield(); draft.cancelPhotoImport(); try? await Task.sleep(for: .milliseconds(200))
            check(draft.images.count == 3 && draft.thumbs.count == 3 && !draft.photoImporting, "a cancelled valid transfer cannot append late bytes or thumbnails")
        }

        let dictation = draft.dictation
        dictation.state = .recording // No recorder or microphone is created by this synthetic state.
        let finish = Task { await dictation.finish() }
        await Task.yield(); dictation.cancel(); _ = await finish.value
        check(dictation.state == .idle, "cancelling scheduled finalization cannot reactivate an idle dictation")

        store.unpair()
        check(store.phase == .unpaired && store.locked && store.accounts.isEmpty && store.sessions.isEmpty && store.prefs == nil && store.newDraft == NewDraft() && store.pendingStart == nil && !store.connecting, "unpair clears account/folder/default/navigation and connection state in the actual store")
        let failures = checks.filter { !($0["passed"] as! Bool) }.count
        writeJSON(["checks": checks, "passed": checks.count - failures, "failed": failures, "limits": limits], to: "runtime-checks.json")
        print("Runtime checks: \(checks.count - failures) passed, \(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func run(store: AppStore, style: String) async {
        let scenario = env("APEX_PROBE_SCENARIO") ?? ""
        if scenario.hasPrefix("media") {
            do {
                let checks = try await MediaFixtures.prepare(store, scenario: scenario)
                let passed = checks.filter { $0["passed"] as? Bool == true }.count
                writeJSON(["checks": checks, "passed": passed, "failed": checks.filter { $0["passed"] as? Bool == false }.count], to: "media-checks.json")
            } catch { print("Media fixtures failed: \(error)"); exit(1) }
        }
        let mode = env("APEX_PROBE_MODE")
        if mode == "checks" { await runtimeChecks(store); return }
        if mode == "interactive" || mode == "hold" { return }
        let style = style + (store.accounts.count > 1 ? "-accounts\(store.accounts.count)" : "") + (env("APEX_PROBE_REDUCE_MOTION") == "1" ? "-reduced" : "")
            + (store.drawerTab == "projects" ? "-projects" : "") + (store.showArchived ? "-archived" : "")
        if mode == "screen" {
            try? await Task.sleep(for: .seconds(1.5))
            capture("screen-\(scenario.isEmpty ? "conversation" : scenario)-\(style)")
            exit(0)
        }
        if mode == "transition" {
            try? await Task.sleep(for: .seconds(1.5))
            await TransitionRecorder.record("opening-\(style)", store: store) { store.drawerOpen = true }
            await TransitionRecorder.record("closing-\(style)", store: store) { store.drawerOpen = false }
            await TransitionRecorder.record("interrupted-\(style)", store: store) {
                store.drawerOpen = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.07) { store.drawerOpen = false }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { store.drawerOpen = true }
            }
            store.drawerOpen = false
            try? await Task.sleep(for: .seconds(0.4))
            await TransitionRecorder.record("live-update-\(style)", store: store) {
                store.drawerOpen = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.07) {
                    store.sessions[1].status = "waiting"
                    store.sessions[2].title = "Titre de test mis à jour pendant le mouvement"
                }
            }
            exit(0)
        }
        let keyboardObserver = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { note in
            MainActor.assumeIsolated { keyboardFrame = (note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect) ?? .zero }
        }
        defer { NotificationCenter.default.removeObserver(keyboardObserver) }
        func step(_ seconds: Double, _ name: String) async { try? await Task.sleep(for: .seconds(seconds)); capture("\(name)-\(style)") }
        await step(1.5, "closed")
        store.drawerOpen = true; await step(0.7, "drawer")
        store.sessions[1].status = "idle"; await step(0.3, "drawer-idle")
        store.toggleCategory("dev"); await step(0.4, "folded")
        store.toggleCategory("dev"); store.drawerTab = "projects"; await step(0.4, "projects")
        store.drawerOpen = false; try? await Task.sleep(for: .seconds(0.4))
        if let window = window(), let text = descendants(window).first(where: {
            ($0 is UITextField || $0 is UITextView) && !$0.isHidden && $0.canBecomeFirstResponder && window.bounds.contains($0.convert(CGPoint(x: $0.bounds.midX, y: $0.bounds.midY), to: window))
        }) {
            text.becomeFirstResponder(); await step(0.8, "keyboard")
        }
        exit(0)
    }

    static func window() -> UIWindow? {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows).first { $0.isKeyWindow }
    }

    static func descendants(_ view: UIView) -> [UIView] { [view] + view.subviews.flatMap(descendants) }

    static func capture(_ name: String, afterUpdates: Bool = true, writeGeometry: Bool = true) {
        guard let window = window() else { return }
        do {
            let format = UIGraphicsImageRendererFormat(); format.scale = 1; format.preferredRange = .standard
            let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: afterUpdates)
            }
            try image.pngData()?.write(to: probeDir().appendingPathComponent(name + ".png"))
            guard writeGeometry else { return }
            let views = descendants(window).prefix(1200).map { view -> [String: Any] in
                var row: [String: Any] = ["class": String(describing: type(of: view)), "frame": rect(view.convert(view.bounds, to: window)), "hidden": view.isHidden, "clips": view.clipsToBounds, "firstResponder": view.isFirstResponder]
                if let id = view.accessibilityIdentifier, !id.isEmpty { row["id"] = id }
                return row
            }
            let safe = window.safeAreaInsets
            writeJSON(["window": rect(window.bounds), "safeArea": [safe.top, safe.left, safe.bottom, safe.right], "keyboardFrame": rect(keyboardFrame), "views": Array(views)], to: name + ".json")
        } catch { print("LayoutProbe \(name): \(error)") }
    }
}

@MainActor final class TransitionRecorder: NSObject {
    private var link: CADisplayLink?
    private var started: CFTimeInterval = 0
    private var frames: [[String: Any]] = []
    private var completion: CheckedContinuation<Void, Never>?
    private let name: String
    private let store: AppStore

    private init(name: String, store: AppStore) { self.name = name; self.store = store }

    static func record(_ name: String, store: AppStore, change: () -> Void) async {
        let recorder = TransitionRecorder(name: name, store: store)
        await withCheckedContinuation { continuation in
            recorder.completion = continuation; recorder.started = CACurrentMediaTime()
            let link = CADisplayLink(target: recorder, selector: #selector(tick))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
            recorder.link = link; link.add(to: .main, forMode: .common); change()
        }
    }

    @objc private func tick() {
        let elapsed = CACurrentMediaTime() - started
        guard let window = LayoutProbe.window() else { return }
        var markers: [String: [Double]] = [:]
        if let root = window.layer.presentation() {
            for view in LayoutProbe.descendants(window) {
                guard let id = view.accessibilityIdentifier, id.hasPrefix("drawer."), let layer = view.layer.presentation() else { continue }
                markers[id] = LayoutProbe.rect(layer.convert(layer.bounds, to: root))
            }
        }
        frames.append(["elapsed": elapsed, "open": store.drawerOpen, "markers": markers])
        LayoutProbe.capture("\(name)-\(String(format: "%02d", frames.count))", afterUpdates: false, writeGeometry: false)
        if elapsed >= 0.5 {
            link?.invalidate(); link = nil
            LayoutProbe.writeJSON(frames, to: name + "-frames.json")
            completion?.resume(); completion = nil
        }
    }
}

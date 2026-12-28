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
        case "refining":
            let dictation = store.composerDraft("parent").dictation
            dictation.liveText = "Merge la poule request sur versailles et relance le bilde."; dictation.refining = true; dictation.state = .transcribing
        case "activity": store.sessions[1].status = "waiting"
        case "unpaired": store.phase = .unpaired
        case "custom-folder":
            // A folder created on the Mac, holding one synthetic conversation (built-in category kept).
            let folder = "folder:0c1f6a52-6c8e-4b8e-9a3c-2f4d5e6a7b8c"
            store.prefs?.customFolders = [CustomFolder(id: folder, name: "Dossier du Mac")]
            store.prefs?.collapsedCategories?[folder] = false
            if let i = store.sessions.firstIndex(where: { $0.id == "demo-4" }) { store.sessions[i].folderId = folder }
        case "long-history":
            // A long synthetic conversation, opened from another one (see APEX_PROBE_MODE=open).
            model.items = longHistory(turns: Int(env("APEX_PROBE_TURNS") ?? "30") ?? 30); model.revision += 1
            if env("APEX_PROBE_LATE_ITEMS") == "1" { model.items = []; model.loaded = false; model.revision += 1 }
            store.selected = "demo-3"
        case "send":
            // A long conversation on screen, whose composer really sends (see simulateSend).
            model.items = longHistory(turns: Int(env("APEX_PROBE_TURNS") ?? "14") ?? 14); model.revision += 1
        case "groups": nestedGroups(store)
        case "traffic":
            let longPrompt = (1...12).map { "Ligne \($0) d’un long message collé par l’utilisateur." }.joined(separator: "\n")
            model.items = [
                ChatItem(id: "u-long", kind: "user", text: longPrompt),
                ChatItem(id: "a-long", kind: "text", text: "Bien reçu. Voir aussi [la conversation cible](apex://conversation/demo-1).", phase: "final"),
                ChatItem(id: "t-1", kind: "user", text: "[Message from Apex conversation: Worker Alpha]\nSource: apex://conversation/demo-1\n\nBuild green across 12 checks."),
                ChatItem(id: "t-1-tool", kind: "tool", name: "Bash", input: .object(["command": .string("swift test")]), result: "ok", isError: false, done: true),
                ChatItem(id: "t-2", kind: "user", text: "[Message from Apex conversation: Worker Beta]\nSource: apex://conversation/demo-2\n\nLint failed on 1 file."),
                ChatItem(id: "t-2-tool", kind: "tool", name: "Bash", input: .object(["command": .string("eslint")]), result: "err", isError: true, done: true),
                ChatItem(id: "t-3", kind: "user", text: "[Routine Apex : Veille]\nPrévue le 26/12/2026.\n\nAucune anomalie détectée."),
                ChatItem(id: "t-attn", kind: "user", text: "[Message from Apex conversation: Release Bot]\nSource: apex://conversation/demo-1\n\n[ATTENTION] Validation requise avant publication.")
            ]
            model.revision += 1
        case "automatic":
            // One conversation as Apex really fills it: three messages of the user's, the rest written by programs.
            let resume = "Continue the unfinished task in this conversation from its latest interruption, using this conversation history. First check the current state of any commands, files, remote jobs and external actions already started. Reuse their existing results or identifiers; do not repeat completed actions."
            func tools(_ id: String, _ count: Int) -> [ChatItem] {
                (1...count).map { ChatItem(id: "tool-\(id)-\($0)", kind: "tool", name: "Bash", input: .object(["command": .string("swift test")]), result: "ok", isError: false, done: true) }
            }
            model.items = [ChatItem(id: "u-1", kind: "user", text: "Le panier se vide quand on change de page, tu peux corriger ?")] + tools("a", 3) + [
                ChatItem(id: "w-1", kind: "notice", text: "Erreur réseau ou API, nouvel essai : 529 Overloaded", tone: "warn"),
                ChatItem(id: "a-1", kind: "text", text: "Corrigé. Le panier attend maintenant la fin de l’enregistrement.", phase: "final"),
                ChatItem(id: "u-2", kind: "user", text: resume)] + tools("b", 2) + [
                ChatItem(id: "a-2", kind: "text", text: "Rien ne restait en cours : la correction est complète et testée.", phase: "final"),
                ChatItem(id: "u-3", kind: "user", text: "Super. Tu peux aussi vérifier le paiement ?")] + tools("c", 4) + [
                ChatItem(id: "a-3", kind: "text", text: "Le paiement est bon sur les trois parcours.", phase: "final"),
                ChatItem(id: "u-4", kind: "user", text: "[Scheduled quota resume]\nSource: apex://conversation/lead\n\n" + resume)] + tools("d", 1) + [
                ChatItem(id: "u-5", kind: "user", text: "[Routine Apex : Tri du matin]\nPrévue le 27/12/2026 08:00.\n\nTrie les nouvelles alertes.")] + tools("e", 2) + [
                ChatItem(id: "a-5", kind: "text", text: "Deux alertes triées, aucune ne demande ton attention.\n\nROUTINE OK 4fa21c", phase: "final"),
                ChatItem(id: "u-6", kind: "user", text: "Oui, désactive le bouton pendant l’envoi.")] + tools("f", 5) + [
                ChatItem(id: "a-6", kind: "text", text: "C’est fait : le bouton se désactive dès le premier clic.", phase: "final")]
            model.revision += 1
        case "rich-layout":
            model.items = [
                ChatItem(id: "u-rich", kind: "user", text: "Affiche le tableau de bord complet avec grille et métriques."),
                ChatItem(id: "a-rich", kind: "text", text: """
                ### Synthèse produit

                | Module | État | Latence |
                | :--- | :---: | ---: |
                | Bridge Mac | OK | 18 ms |
                | Rendu iOS | OK | 12 ms |

                > [!NOTE]
                > Tous les indicateurs sont dans les seuils prévus.

                - [x] Trafic inter-conversations discret
                - [x] Lecture vidéo plein écran

                <details><summary>Détails techniques</summary>

                Bloc repliable vérifié.

                </details>

                ````apex-view
                <style>.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.card{padding:12px;border:1px solid var(--border);border-radius:10px;background:var(--surface)}.k{font-size:11px;color:var(--muted)}.v{font-size:20px;font-weight:700;color:var(--accent)}</style>
                <div class="grid"><div class="card"><div class="k">Tests</div><div class="v">100%</div></div><div class="card"><div class="k">Latence</div><div class="v">18 ms</div></div></div>
                ````
                """, phase: "final")
            ]
            model.revision += 1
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

    /// Groups inside a group, as with an organizer whose workers organize their own: two top-level
    /// organizers, one holding a nested organizer, all with several conversations.
    static func nestedGroups(_ store: AppStore) {
        let now = Date().timeIntervalSince1970 * 1000
        func add(_ id: String, _ title: String, under organizer: String?, status: String = "idle", age: Double) {
            store.sessions.append(Summary(id: id, provider: "claude", title: title, folder: "~/code/demo", accountId: "demo", model: "demo",
                effort: "high", permissionMode: "plan", pinned: false, archived: false, category: "dev",
                lastActivityAt: now - age * 60000, status: status, heldElsewhere: false, projectId: nil, unread: false, coordinatorId: organizer, createdAt: now - 1_000_000 + age))
        }
        store.sessions.removeAll()
        add("org-a", "Orchestrateur A", under: nil, age: 1)
        add("a-1", "A, tâche une", under: "org-a", status: "running", age: 2)
        add("a-sub", "A, sous-orchestrateur", under: "org-a", age: 3)
        for i in 1...4 { add("a-sub-\(i)", "A, sous-tâche \(i)", under: "a-sub", status: i == 1 ? "running" : "idle", age: 3 + Double(i)) }
        add("a-2", "A, tâche deux", under: "org-a", age: 9)
        add("org-b", "Orchestrateur B", under: nil, age: 10)
        for i in 1...3 { add("b-\(i)", "B, tâche \(i)", under: "org-b", status: i == 1 ? "running" : "idle", age: 10 + Double(i)) }
        for i in 1...6 { add("solo-\(i)", "Conversation seule \(i)", under: nil, age: 20 + Double(i)) }
        store.prefs?.expandedOrganizers = []
        for id in ["b-3", "solo-4"] { if let i = store.sessions.firstIndex(where: { $0.id == id }) { store.sessions[i].pinnedInFolder = true } }
        store.selected = env("APEX_PROBE_OPEN") ?? "a-sub-2"
        guard env("APEX_PROBE_LIVE") == "1" else { return }
        // Working conversations report activity several times a second, as on a busy Mac.
        Task { @MainActor in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250)); tick += 1
                let id = ["a-1", "b-1", "a-sub-1"][tick % 3]
                if let i = store.sessions.firstIndex(where: { $0.id == id }) { store.sessions[i].lastActivityAt = Date().timeIntervalSince1970 * 1000 }
                store.sessions.sort { $0.lastActivityAt > $1.lastActivityAt }
            }
        }
    }

    /// Plays the Mac's side of a send: the message appears as sending, comes back as a history item,
    /// the turn works (steps, streamed progress), then folds into a short final answer.
    static func simulateSend(_ store: AppStore, _ id: String, text: String) async {
        let m = store.conv(id), op = UUID().uuidString, n = m.items.count
        m.enqueue(Outgoing(id: op, text: text, images: 0, state: .sending, prepared: nil))
        Task { @MainActor in
            func pause(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }
            @MainActor func setStatus(_ s: String) { m.status = s; if let i = store.sessions.firstIndex(where: { $0.id == id }) { store.sessions[i].status = s } }
            await pause(250); m.apply([ChatItem(id: "su\(n)", kind: "user", text: text)]); setStatus("running")
            await pause(120); m.acknowledge(op)
            for k in 1...6 {
                await pause(200)
                m.apply([ChatItem(id: "st\(n)-\(k)", kind: "tool", name: "Read", input: .object(["file_path": .string("Sources/F\(k).swift")]), result: "ok", done: true)])
                m.apply([ChatItem(id: "sp\(n)-\(k)", kind: "text", text: String(repeating: "Étape \(k) : je lis le fichier et je vérifie le rendu. ", count: 5))])
            }
            var draft = ""
            for k in 1...8 { await pause(180); draft += "Paragraphe \(k) de la réponse en cours d’écriture, avec assez de texte pour passer à la ligne.\n\n"; m.draft = draft }
            await pause(200)
            m.apply([ChatItem(id: "sa\(n)", kind: "text", text: env("APEX_PROBE_LONG_ANSWER") == "1" ? draft + "FIN-ENVOI" : "Réponse finale courte.\n\nFIN-ENVOI", phase: "final")])
            m.draft = nil; setStatus("idle")
        }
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
        if let name = env("APEX_PROBE_RECORD") { ScrollRecorder.shared.start(store, name: name) }
        if mode == "interactive" || mode == "hold" { return }
        let style = style + (store.accounts.count > 1 ? "-accounts\(store.accounts.count)" : "") + (env("APEX_PROBE_REDUCE_MOTION") == "1" ? "-reduced" : "")
            + (store.drawerTab == "projects" ? "-projects" : "") + (store.showArchived ? "-archived" : "")
        if mode == "open" {
            // Opening a long conversation: frames right after the switch, then once settled.
            try? await Task.sleep(for: .seconds(1.2))
            store.select(env("APEX_PROBE_OPEN") ?? "parent")
            if let model = store.convs["parent"] {
                if env("APEX_PROBE_LATE_ITEMS") == "1" {
                    // The first page arriving from the Mac after the conversation is already on screen.
                    try? await Task.sleep(for: .milliseconds(600))
                    model.items = longHistory(turns: Int(env("APEX_PROBE_TURNS") ?? "30") ?? 30); model.loaded = true; model.revision += 1
                }
                if env("APEX_PROBE_FOLD") == "1" {
                    // A long working turn whose progress notes fold into "Process" when it finishes.
                    try? await Task.sleep(for: .seconds(1.2))
                    model.status = "running"
                    if let i = store.sessions.firstIndex(where: { $0.id == "parent" }) { store.sessions[i].status = "running" }
                    model.items.append(ChatItem(id: "fold-u", kind: "user", text: "Dernière question : refais tout le module."))
                    for k in 1...8 {
                        model.items.append(ChatItem(id: "fold-t\(k)", kind: "tool", name: "Edit", input: .object(["file_path": .string("Sources/Fold/F\(k).swift")]), result: "ok", done: true))
                        model.items.append(ChatItem(id: "fold-p\(k)", kind: "text", text: String(repeating: "Étape \(k) : je modifie le fichier et je vérifie le rendu. ", count: 6)))
                    }
                    model.revision += 1
                    try? await Task.sleep(for: .seconds(1.2))
                    model.items.append(ChatItem(id: "fold-final", kind: "text", text: "Réponse finale courte.\n\nFIN-APRES-REPLI", phase: "final"))
                    model.status = "idle"
                    if let i = store.sessions.firstIndex(where: { $0.id == "parent" }) { store.sessions[i].status = "idle" }
                    model.revision += 1
                }
            }
            for (delay, name) in [(0.15, "a"), (0.35, "b"), (0.8, "c"), (2.0, "d")] {
                try? await Task.sleep(for: .seconds(delay))
                capture("open-\(name)-\(style)", writeGeometry: name == "d")
                if let window = window() {
                    let scrolls = descendants(window).compactMap { $0 as? UIScrollView }.filter { $0.frame.width > 300 && $0.frame.height > 300 }
                    var metrics: [[String: Any]] = []
                    for sv in scrolls {
                        let visible = CGRect(x: 0, y: sv.contentOffset.y, width: sv.bounds.width, height: sv.bounds.height)
                        let leaves = descendants(sv).filter { $0 !== sv && $0.subviews.isEmpty && !$0.isHidden && $0.alpha > 0.01 && $0.bounds.height > 2
                            && !String(describing: type(of: $0)).contains("ScrollIndicator") }
                        let rects = leaves.map { $0.convert($0.bounds, to: sv) }
                        let layers = (sv.subviews.first?.layer.sublayers ?? []).map { $0.frame }
                        metrics.append(["offset": Double(sv.contentOffset.y), "contentHeight": Double(sv.contentSize.height), "frameHeight": Double(sv.frame.height),
                                        "insetTop": Double(sv.adjustedContentInset.top), "insetBottom": Double(sv.adjustedContentInset.bottom),
                                        "leafCount": rects.count, "visibleLeaves": rects.filter { $0.intersects(visible) }.count,
                                        "leafMinY": Double(rects.map(\.minY).min() ?? -1), "leafMaxY": Double(rects.map(\.maxY).max() ?? -1),
                                        "layerCount": layers.count, "layerMaxY": Double(layers.map(\.maxY).max() ?? -1),
                                        "visibleLayers": layers.filter { $0.intersects(visible) }.count])
                    }
                    let m = store.convs["parent"]
                    let modelState: [String: Any] = ["status": m?.status ?? "-", "items": m?.items.count ?? -1, "lastItem": m?.items.last?.id ?? "-",
                                                     "turns": m?.turns.count ?? -1, "lastTurnActive": m?.turns.last?.active ?? false,
                                                     "lastTurnMessages": m?.turns.last?.messages.map(\.id) ?? [], "selected": store.selected ?? "-"]
                    writeJSON(["scrolls": metrics, "model": modelState], to: "open-\(name)-\(style)-scroll.json")
                }
            }
            if env("APEX_PROBE_POKE") == "1", let model = store.convs["parent"] {
                // Diagnostic: a later unrelated revision bump, then a small manual scroll.
                model.revision += 1
                try? await Task.sleep(for: .seconds(1.0))
                capture("open-e-\(style)", writeGeometry: false)
                if let window = window(), let sv = descendants(window).compactMap({ $0 as? UIScrollView }).first(where: { $0.frame.width > 300 && $0.frame.height > 300 }) {
                    sv.setContentOffset(CGPoint(x: 0, y: sv.contentOffset.y - 300), animated: false)
                    try? await Task.sleep(for: .seconds(0.6))
                    capture("open-f-\(style)", writeGeometry: false)
                    sv.setContentOffset(CGPoint(x: 0, y: max(0, sv.contentSize.height - sv.bounds.height + sv.adjustedContentInset.bottom)), animated: false)
                    try? await Task.sleep(for: .seconds(0.6))
                    capture("open-g-\(style)", writeGeometry: false)
                }
            }
            if env("APEX_PROBE_HOLD") == "1" { return }
            exit(0)
        }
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

    /// Synthetic long history: each turn has a prompt, tool steps, a progress note and a final answer
    /// with Markdown (list, code, table). The very last answer ends with a recognisable marker.
    static func longHistory(turns: Int) -> [ChatItem] {
        var items: [ChatItem] = []
        for t in 1...max(1, turns) {
            items.append(ChatItem(id: "u\(t)", kind: "user", text: "Question \(t) : vérifie le module \(t) et dis-moi ce qui change pour la mise en page."))
            for k in 1...5 {
                items.append(ChatItem(id: "t\(t)-\(k)", kind: "tool", name: k % 2 == 0 ? "Edit" : "Read",
                    input: .object(["file_path": .string("Sources/Module\(t)/File\(k).swift")]), result: "\(40 + k) lines", done: true))
            }
            items.append(ChatItem(id: "p\(t)", kind: "text", text: "Je relis les fichiers du module \(t) avant de répondre.", phase: "progress"))
            let marker = t == turns ? "\n\nFIN-DERNIERE-REPONSE" : ""
            items.append(ChatItem(id: "a\(t)", kind: "text", text: """
            ### Module \(t)

            Voici ce qui change, en détail :

            - Le premier point concerne l'alignement des colonnes et des marges.
            - Le deuxième point concerne la hauteur des lignes sur petit écran.
            - Le troisième point concerne la couleur des séparateurs en mode sombre.

            ```swift
            let spacing: CGFloat = \(t)
            let rows = (0..<12).map { Row(index: $0) }
            ```

            | Élément | Avant | Après |
            | --- | --- | --- |
            | Marge | 12 | 16 |
            | Ligne | 44 | 48 |
            """ + marker, phase: "final"))
        }
        return items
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

/// Samples what the reader really sees in the conversation: how much of the viewport's bottom is empty.
@MainActor final class ScrollRecorder: NSObject {
    static let shared = ScrollRecorder()
    private var link: CADisplayLink?, started: CFTimeInterval = 0, rows: [[String: Any]] = [], store: AppStore?, lastWrite: CFTimeInterval = 0, name = ""

    func start(_ store: AppStore, name: String) {
        self.store = store; self.name = name; started = CACurrentMediaTime()
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 10, maximum: 15, preferred: 12)
        link.add(to: .main, forMode: .common); self.link = link
    }

    @objc private func tick() {
        guard let window = LayoutProbe.window(), let store, let id = store.selected,
              let sv = LayoutProbe.descendants(window).compactMap({ $0 as? UIScrollView }).first(where: { $0.frame.width > 300 && $0.frame.height > 200 && !($0 is UICollectionView) }) else { return }
        let ink = Self.ink(sv), m = store.convs[id]
        rows.append(["t": ((CACurrentMediaTime() - started) * 100).rounded() / 100, "offset": Double(sv.contentOffset.y).rounded(), "content": Double(sv.contentSize.height).rounded(),
                     "view": Double(sv.bounds.height).rounded(), "past": Double(sv.contentOffset.y + sv.bounds.height - sv.adjustedContentInset.bottom - sv.contentSize.height).rounded(),
                     "emptyBottom": ink.emptyBottom, "blank": ink.blank, "touching": sv.isTracking || sv.isDecelerating, "outgoing": m?.outgoing.count ?? 0, "status": m?.status ?? "-", "follows": m?.followsLatest ?? false])
        let now = CACurrentMediaTime()
        if now - lastWrite > 0.4 { lastWrite = now; LayoutProbe.writeJSON(rows, to: "rec-\(name).json") }
    }

    /// Points without any drawing at the bottom of the scroll view, from its pixels.
    private static func ink(_ sv: UIScrollView) -> (emptyBottom: Double, blank: Bool) {
        let scale: CGFloat = 0.25, w = Int(sv.bounds.width * scale), h = Int(sv.bounds.height * scale)
        guard w > 8, h > 8, let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(),
                                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return (0, false) }
        ctx.setFillColor(UIColor.white.cgColor); ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
        ctx.translateBy(x: 0, y: CGFloat(h)); ctx.scaleBy(x: scale, y: -scale)
        UIGraphicsPushContext(ctx)
        sv.drawHierarchy(in: CGRect(origin: .zero, size: sv.bounds.size), afterScreenUpdates: false)
        UIGraphicsPopContext()
        guard let data = ctx.data else { return (0, false) }
        let px = data.bindMemory(to: UInt8.self, capacity: w * h * 4)
        // Leave out the scroll indicator on the right edge.
        let usable = w - 6
        var last = -1
        for y in 0..<h {
            let base = y * w * 4
            var ink = 0
            for x in 0..<usable where abs(Int(px[base + x * 4]) - Int(px[base])) + abs(Int(px[base + x * 4 + 1]) - Int(px[base + 1])) + abs(Int(px[base + x * 4 + 2]) - Int(px[base + 2])) > 60 { ink += 1 }
            if ink >= 1 { last = y }
        }
        return (Double(h - 1 - last) / Double(scale), last < 0)
    }
}

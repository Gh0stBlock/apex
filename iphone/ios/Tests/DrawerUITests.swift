// Real simulator interactions against synthetic content only. Never targets the production app.
import XCTest

@MainActor final class DrawerUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
        app = XCUIApplication(bundleIdentifier: "com.apex.mobile.layoutprobe")
        app.launchEnvironment["APEX_PROBE_MODE"] = "interactive"
        app.launchEnvironment["APEX_PROBE_RESET_UI"] = "1"
        app.launchEnvironment["APEX_PROBE_STYLE"] = "light"
        app.launch()
    }

    override func tearDown() { app.terminate(); app = nil; super.tearDown() }

    private func waitFor(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        let exists = element.waitForExistence(timeout: 4)
        if !exists { screenshot("missing") }
        XCTAssertTrue(exists, "Expected element: \(element)\n\(app.debugDescription)", file: file, line: line)
    }

    private func waitForPhase(_ phase: String) {
        waitFor(app.otherElements.matching(NSPredicate(format: "identifier BEGINSWITH %@", "drawer.state.\(phase).pan.")).firstMatch)
    }

    private func button(prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix)).firstMatch
    }

    private func any(prefix: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", prefix)).firstMatch
    }

    private func tap(_ element: XCUIElement) {
        waitFor(element)
        XCTAssertTrue(app.frame.contains(CGPoint(x: element.frame.midX, y: element.frame.midY)))
        // Hit-test the actual settled pixels. SwiftUI's offset-backed AX hittable result is not a
        // reliable proxy; every tap below must still produce a verified navigation/state change.
        element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private func tapButton(_ id: String) { tap(app.buttons[id]) }

    private func open() {
        waitForPhase("closed"); tapButton("drawer.open"); waitForPhase("open"); waitFor(app.buttons["drawer.close"])
    }

    private func closeDrawer() { tapButton("drawer.close"); waitForPhase("closed") }

    private func launch(_ scenario: String, extraEnv: [String: String] = [:]) {
        app.terminate()
        if !scenario.isEmpty { app.launchEnvironment["APEX_PROBE_SCENARIO"] = scenario }
        for (k, v) in extraEnv { app.launchEnvironment[k] = v }
        app.launch()
    }

    private func reveal(_ element: XCUIElement) {
        for _ in 0..<5 {
            if element.exists && element.isHittable && app.frame.contains(element.frame) { return }
            app.swipeUp()
        }
        waitFor(element)
    }

    private func screenshot(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func expectLandscape(_ landscape: Bool, file: StaticString = #filePath, line: UInt = #line) {
        let matches = NSPredicate { [self] _, _ in
            let size = app.windows.firstMatch.frame.size
            return size.width > 0 && size.height > 0 && (landscape ? size.width > size.height : size.height > size.width)
        }
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: matches, object: nil)], timeout: 5), .completed, file: file, line: line)
    }

    private func rotate(_ orientation: UIDeviceOrientation, landscape: Bool, file: StaticString = #filePath, line: UInt = #line) {
        XCUIDevice.shared.orientation = orientation
        expectLandscape(landscape, file: file, line: line)
    }

    func testComposerTargetsFitWithALongModelName() {
        launch("draft")
        var previous = CGRect.zero
        for id in ["composer.photos.add", "composer.config", "composer.dictate", "composer.send"] {
            let button = app.buttons[id]
            waitFor(button)
            let frame = button.frame
            XCTAssertGreaterThanOrEqual(frame.width, 44, id)
            XCTAssertGreaterThanOrEqual(frame.height, 44, id)
            XCTAssertTrue(app.frame.contains(frame), id)
            XCTAssertGreaterThanOrEqual(frame.minX, previous.maxX, id)
            previous = frame
        }
        screenshot("long-model-touch-targets")
    }

    func testPersistentKeyFailureShowsNonDestructiveRecovery() {
        launch("key-recovery")
        waitFor(app.buttons["launch.retry"])
        XCTAssertGreaterThanOrEqual(app.buttons["launch.retry"].frame.height, 44)
        XCTAssertGreaterThanOrEqual(app.buttons["launch.repair"].frame.height, 44)
        tapButton("launch.repair")
        let erase = app.buttons["Effacer l’appairage et le cache"]
        waitFor(erase)
        if app.buttons["Annuler"].exists { tapButton("Annuler") }
        else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)).tap() } // Native popovers omit Cancel; tapping outside dismisses without selecting Erase.
        XCTAssertTrue(erase.waitForNonExistence(timeout: 3))
        waitFor(app.buttons["launch.retry"])
        waitFor(app.buttons["launch.repair"])
    }

    func testNewDraftChoicesAndTextSurviveConversationNavigation() {
        launch("draft")
        tapButton("composer.config"); tapButton("config.account.codex"); tapButton("config.done")
        let input = app.textFields["composer.input"]
        tap(input); input.typeText("Brouillon de test conservé")
        open(); tapButton("conversation.parent"); waitForPhase("closed"); tapButton("conversation.new")
        XCTAssertEqual(input.value as? String, "Brouillon de test conservé")
        XCTAssertTrue((app.buttons["composer.config"].value as? String ?? "").contains("GPT démo"))
        screenshot("draft-after-navigation")
    }

    func testModelChangeSelectsCompatibleEffort() {
        launch("draft")
        tapButton("composer.config")
        let compact = app.buttons["config.model.compact"]
        reveal(compact); tap(compact); tapButton("config.done")
        let value = app.buttons["composer.config"].value as? String ?? ""
        XCTAssertTrue(value.contains("Compact") && value.contains("Moyen"), value)
        screenshot("compact-composer")
    }

    func testFolderFailureIsExplicitAndRetryable() {
        launch("draft")
        tapButton("new.folder"); tapButton("new.folder.browse")
        waitFor(app.staticTexts["Impossible de lire les dossiers du Mac."])
        tapButton("Réessayer")
        waitFor(app.staticTexts["Impossible de lire les dossiers du Mac."])
        XCTAssertFalse(app.staticTexts["Aucun sous-dossier."].exists)
        screenshot("folder-error")
        tapButton("folders.cancel")
        waitFor(app.buttons["composer.config"])
    }

    func testPhotoFailureBlocksSendUntilResolvedAndKeepsExistingPhoto() {
        launch("photos")
        waitFor(app.buttons["composer.photos.dismiss"])
        XCTAssertGreaterThanOrEqual(app.buttons["composer.photos.dismiss"].frame.height, 44)
        XCTAssertGreaterThanOrEqual(app.buttons["composer.photos.retry"].frame.height, 44)
        XCTAssertFalse(app.buttons["composer.send"].isEnabled)
        XCTAssertTrue(app.buttons["composer.photo.remove.0"].exists)
        screenshot("photo-import-error")
        tapButton("composer.photos.dismiss")
        XCTAssertTrue(app.buttons["composer.send"].isEnabled)
        tapButton("composer.photo.remove.0")
        XCTAssertFalse(app.buttons["composer.photo.remove.0"].exists)
    }

    func testUncertainStartReturnsTheTextAndPhoto() {
        launch("pending")
        tapButton("pending.start.abandon")
        XCTAssertEqual(app.textFields["composer.input"].value as? String, "Brouillon récupéré de test")
        waitFor(app.buttons["composer.photo.remove.0"])
        XCTAssertFalse(app.buttons["pending.start.abandon"].exists)
        screenshot("restored-uncertain-start")
    }

    func testConfigurationFailureAppearsInsideItsSheet() {
        launch("offline")
        tapButton("composer.config")
        let compact = app.buttons["config.model.compact"]
        reveal(compact); tap(compact)
        waitFor(app.staticTexts["Cet iPhone n’est plus autorisé sur le Mac. Appaire-le à nouveau."])
        screenshot("config-error")
        tapButton("config.done")
    }

    func testTranscriptionCanBeCancelledWithoutLeavingAStuckComposer() {
        launch("transcribing")
        tapButton("dictation.cancel")
        waitFor(app.textFields["composer.input"])
        waitFor(app.buttons["composer.dictate"])
        XCTAssertFalse(app.buttons["dictation.cancel"].exists)
    }

    func testSettingsLanguageKeepsTheDraftAndDiagnosticsReportFailure() {
        launch("draft")
        let input = app.textFields["composer.input"]
        tap(input); input.typeText("Texte local conservé")
        open(); tapButton("drawer.settings"); tapButton("settings.language"); tapButton("English"); tapButton("settings.done"); closeDrawer()
        XCTAssertEqual(input.value as? String, "Texte local conservé")
        open(); tapButton("drawer.settings")
        let diagnostics = app.buttons["settings.diagnostics"]
        reveal(diagnostics); tap(diagnostics)
        waitFor(app.staticTexts["settings.diagnostics.status"])
        XCTAssertEqual(app.staticTexts["settings.diagnostics.status"].label, "Could not send. Check the Mac connection.")
        screenshot("settings-diagnostic-failure")
    }

    func testActivitySelectionDismissesTheSheetAndDrawer() {
        launch("activity")
        open(); tapButton("drawer.activity")
        let presentedList = app.collectionViews.element(boundBy: app.collectionViews.count - 1)
        tap(presentedList.buttons["conversation.demo-1"])
        waitForPhase("closed")
        XCTAssertEqual(app.staticTexts["conversation.title"].label, "Corriger le cadrage sous la Dynamic Island")
    }

    func testUnavailableHistoryHasAnExplicitRetry() {
        launch("history-error")
        waitFor(app.staticTexts["Historique indisponible pour le moment."])
        tapButton("Réessayer")
        waitFor(app.staticTexts["Historique indisponible pour le moment."])
        screenshot("history-error")
    }

    func testInlineImageCanOpenAndCloseFullscreen() {
        defer { XCUIDevice.shared.orientation = .portrait }
        launch("media-image")
        let image = button(prefix: "media.image.")
        waitFor(image); screenshot("inline-generated-image"); tap(image)
        let close = app.buttons["Fermer"]
        waitFor(close); screenshot("generated-image-fullscreen")
        rotate(.landscapeLeft, landscape: true)
        rotate(.portrait, landscape: false)
        rotate(.landscapeRight, landscape: true)
        tap(close); expectLandscape(false); waitFor(image)
    }

    func testGeneratedImageOpensNativeShareSheet() {
        launch("media-image")
        tap(button(prefix: "media.image."))
        let share = app.buttons["image.share"]
        waitFor(share)
        XCTAssertGreaterThanOrEqual(share.frame.width, 44)
        XCTAssertGreaterThanOrEqual(share.frame.height, 44)
        tap(share)
        // A real UIActivityViewController receives the synthetic original JPEG from the media cache.
        waitFor(app.otherElements["ActivityListView"])
    }

    func testGeneratedVideoUsesTheInlineNativePlayer() {
        defer { XCUIDevice.shared.orientation = .portrait }
        launch("media-video")
        tap(button(prefix: "media.open."))
        let player = any(prefix: "media.player.")
        waitFor(player); screenshot("inline-native-video-player")
        let fullscreen = button(prefix: "media.fullscreen.")
        waitFor(fullscreen); tap(fullscreen)
        let close = app.buttons["media.fullscreen.close"]
        waitFor(close)
        rotate(.landscapeRight, landscape: true); waitFor(close)
        screenshot("fullscreen-native-video-player")
        tap(close)
        waitFor(player)
        rotate(.portrait, landscape: false); waitFor(player)
    }

    func testGeneratedAudioUsesTheInlineNativePlayer() {
        launch("media-audio")
        XCTAssertFalse(button(prefix: "media.saveVideo.").exists)
        tap(button(prefix: "media.open."))
        waitFor(any(prefix: "media.player."))
        screenshot("inline-native-audio-player")
    }

    func testSaveGeneratedVideoToPhotos() {
        launch("media-video")
        let save = button(prefix: "media.saveVideo.")
        reveal(save); tap(save)
        let prompt = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.firstMatch
        if prompt.waitForExistence(timeout: 3) {
            let allow = prompt.buttons.matching(NSPredicate(format: "label MATCHES[c] %@", "Allow.*|Autoriser.*|OK")).firstMatch
            XCTAssertTrue(allow.exists); allow.tap()
        }
        let saved = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@ AND enabled == false", "Enregistrée dans Photos"), object: save)
        XCTAssertEqual(XCTWaiter.wait(for: [saved], timeout: 10), .completed)
    }

    func testGeneratedDocumentOpensNativePreview() {
        defer { XCUIDevice.shared.orientation = .portrait }
        launch("media-document")
        tap(button(prefix: "media.open."))
        let close = app.buttons["QLOverlayDoneButtonAccessibilityIdentifier"]
        waitFor(close)
        waitFor(app.textViews.matching(NSPredicate(format: "label CONTAINS 'Synthetic document preview'")).firstMatch)
        screenshot("native-generated-document-preview")
        rotate(.landscapeLeft, landscape: true)
        tap(close); expectLandscape(false)
        waitFor(button(prefix: "media.open."))
    }

    func testOldMacShowsAnExplicitMediaUpdateHint() {
        launch("media-oldmac")
        waitFor(app.staticTexts["media.requires-mac-update"])
        XCTAssertFalse(button(prefix: "media.open.").exists)
    }

    func testRealPhotoPickerAppendsAndRetainsAttachmentsAcrossNavigation() throws {
        guard ProcessInfo.processInfo.environment["APEX_TEST_SYSTEM_PHOTOS_PICKER"] == "1" else {
            throw XCTSkip("System PhotosUI is stuck loading or AX-inaccessible on this simulator runtime. Opt in on a working runtime with APEX_TEST_SYSTEM_PHOTOS_PICKER=1; native import/decoding/ownership is checked separately.")
        }
        launch("attachments")
        tapButton("composer.photos.add")
        let target = app!
        let hasGrid = { (c: XCUIElement) in c.frame.minX >= 0 && c.frame.width > 100 && c.cells.count > 0 && c.isHittable }
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in target.collectionViews.allElementsBoundByIndex.contains(where: hasGrid) }, object: nil)
        XCTAssertEqual(XCTWaiter.wait(for: [ready], timeout: 30), .completed, target.debugDescription)
        screenshot("synthetic-photo-picker")
        let grid = target.collectionViews.allElementsBoundByIndex.last(where: hasGrid)!
        tap(grid.cells.allElementsBoundByIndex.first { target.frame.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }!)
        tap(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Ajouter' OR label BEGINSWITH 'Add'")).allElementsBoundByIndex.last!)
        waitFor(app.buttons["composer.photo.remove.1"])
        XCTAssertFalse(app.buttons["composer.photos.dismiss"].exists)
        open(); tapButton("conversation.parent"); waitForPhase("closed"); tapButton("conversation.new")
        waitFor(app.buttons["composer.photo.remove.1"])
        screenshot("real-photos-retained")
    }

    func testButtonOpenCloseAndConversationSelection() {
        open(); tapButton("conversation.demo-1"); waitForPhase("closed")
        XCTAssertEqual(app.staticTexts["conversation.title"].label, "Corriger le cadrage sous la Dynamic Island")
        open(); closeDrawer()
    }

    func testEdgeSwipeAndListScrollDoNotCompete() {
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.72, dy: 0.5)))
        waitForPhase("open")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.7))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.38)))
        waitForPhase("open")
        closeDrawer()
    }

    func testSavedFoldStaysClosedAfterSelectingItsChild() {
        open(); tapButton("conversation.demo-1"); waitForPhase("closed")
        open(); tapButton("group.toggle.parent")
        XCTAssertFalse(app.buttons["conversation.demo-1"].exists)
        closeDrawer(); open()
        XCTAssertFalse(app.buttons["conversation.demo-1"].exists)
        XCTAssertTrue(app.buttons["group.toggle.parent"].exists)
    }

    /// Every group folds and unfolds, whatever is open inside it: a nested group, the open conversation, both.
    func testNestedGroupsFoldAndUnfold() {
        launch("groups")
        open()
        // The open conversation sits two groups down: both opened by themselves.
        waitFor(app.buttons["conversation.a-sub-2"])
        tapButton("group.toggle.a-sub")
        XCTAssertTrue(app.buttons["conversation.a-sub-2"].waitForNonExistence(timeout: 2), "nested group stays open")
        tapButton("group.toggle.a-sub"); waitFor(app.buttons["conversation.a-sub-2"])
        tapButton("group.toggle.org-a")
        XCTAssertTrue(app.buttons["conversation.a-sub"].waitForNonExistence(timeout: 2), "outer group stays open while a nested one is open")
        tapButton("group.toggle.org-b"); waitFor(app.buttons["conversation.b-2"])
        tapButton("group.toggle.org-b")
        XCTAssertTrue(app.buttons["conversation.b-2"].waitForNonExistence(timeout: 2), "a second open group stays open")
        tapButton("group.toggle.org-a"); waitFor(app.buttons["conversation.a-sub-2"])
        screenshot("nested-groups")
    }

    func testFolderPinsComeFirst() {
        launch("groups", extraEnv: ["APEX_PROBE_OPEN": "solo-1"])
        open()
        waitFor(app.buttons["conversation.solo-4"])
        XCTAssertLessThan(app.buttons["conversation.solo-4"].frame.minY, app.buttons["conversation.org-a"].frame.minY, "pinned in its folder, listed first")
        tapButton("group.toggle.org-b"); waitFor(app.buttons["conversation.b-3"])
        XCTAssertLessThan(app.buttons["conversation.b-3"].frame.minY, app.buttons["conversation.b-1"].frame.minY, "pinned in its group, listed first")
        screenshot("folder-pins")
    }

    func testGroupsFoldWhileTheirConversationsWork() {
        launch("groups", extraEnv: ["APEX_PROBE_LIVE": "1"])
        open()
        waitFor(app.buttons["conversation.a-sub-2"])
        for _ in 0..<4 {
            let toggle = app.buttons["group.toggle.org-a"], before = toggle.value as? String
            tap(toggle)
            let changed = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in (toggle.value as? String) != before }, object: nil)
            XCTAssertEqual(XCTWaiter.wait(for: [changed], timeout: 2), .completed, "a working group ignored the tap")
        }
    }

    func testGroupsAndFoldersFoldDuringASearch() {
        launch("groups")
        open()
        let field = app.textFields["drawer.search"]
        tap(field); field.typeText("tâche")
        waitFor(app.buttons["conversation.a-1"])
        tapButton("group.toggle.org-a")
        XCTAssertTrue(app.buttons["conversation.a-1"].waitForNonExistence(timeout: 2), "a group cannot be folded in search results")
        tapButton("group.toggle.org-a"); waitFor(app.buttons["conversation.a-1"])
    }

    /// Sends from the real composer with the keyboard up, then checks the recorded frames: the end of the
    /// conversation never leaves an empty screen behind (see ScrollRecorder).
    private func sendAndSettle(_ name: String = #function, scrollUpFirst: Bool, dismissKeyboard: Bool, env: [String: String] = [:]) {
        launch("send", extraEnv: ["APEX_PROBE_RECORD": String(name.prefix { $0 != "(" })].merging(env) { _, new in new })
        let input = app.textFields["composer.input"]
        waitFor(input)
        sleep(1)
        if scrollUpFirst { app.scrollViews.firstMatch.swipeDown(); app.scrollViews.firstMatch.swipeDown(); sleep(1) }
        tap(input); input.typeText("Nouveau message envoyé depuis le test")
        tapButton("composer.send")
        usleep(600_000)
        if dismissKeyboard {
            let from = app.scrollViews.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            from.press(forDuration: 0.02, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)), withVelocity: .fast, thenHoldForDuration: 0)
        }
        sleep(6)
        screenshot("after-send")
    }

    func testSendWithKeyboardUp() { sendAndSettle(scrollUpFirst: false, dismissKeyboard: false) }
    func testSendAfterReadingHigherUp() { sendAndSettle(scrollUpFirst: true, dismissKeyboard: false) }
    func testSendThenDismissKeyboard() { sendAndSettle(scrollUpFirst: false, dismissKeyboard: true) }

    func testMacCustomFolderListsItsConversationAndStartsInIt() {
        launch("custom-folder")
        open()
        let newInFolder = app.buttons["Nouvelle conversation dans Dossier du Mac"]
        let row = app.buttons["conversation.demo-4"]
        reveal(newInFolder); reveal(row)
        // Listed under the custom folder (after its heading), not under its automatic category.
        XCTAssertGreaterThan(row.frame.minY, newInFolder.frame.minY)
        screenshot("custom-folder-drawer")
        tap(newInFolder); waitForPhase("closed")
        waitFor(app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Dossier du Mac")).firstMatch)
        screenshot("custom-folder-new-conversation")
    }

    func testAccountsCollapseToOneRowAndExpandAgain() {
        launch("", extraEnv: ["APEX_PROBE_ACCOUNTS": "4"])
        open()
        let toggle = app.buttons["drawer.accounts.toggle"]
        waitFor(toggle)
        XCTAssertGreaterThanOrEqual(toggle.frame.height, 44)
        XCTAssertFalse(app.scrollViews["drawer.accounts.list"].exists)
        tap(toggle)
        waitFor(app.scrollViews["drawer.accounts.list"])
        waitFor(app.staticTexts["Compte démo"])
        tap(toggle)
        XCTAssertTrue(app.scrollViews["drawer.accounts.list"].waitForNonExistence(timeout: 3))
        closeDrawer(); open()
        XCTAssertFalse(app.scrollViews["drawer.accounts.list"].exists)
    }

    func testOpeningFromFocusedComposerDoesNotStall() {
        let composer = app.textFields["composer.input"]
        waitFor(composer); tap(composer); composer.typeText("Texte de test local")
        open()
        XCTAssertFalse(app.keyboards.firstMatch.exists)
        closeDrawer()
    }

    func testQuietTrafficRunFoldsAndUnfoldsAndAttentionStaysVisible() {
        launch("traffic")
        let runButton = button(prefix: "traffic.run.")
        waitFor(runButton)
        // Members of a folded run stay hidden until the run is unfolded.
        XCTAssertFalse(app.buttons["traffic.line.t-1"].exists)
        // [ATTENTION] stays open and visible immediately.
        waitFor(app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Validation requise")).firstMatch)
        screenshot("traffic-folded")
        tap(runButton)
        waitFor(app.buttons["traffic.line.t-1"])
        waitFor(app.buttons["traffic.line.t-2"])
        screenshot("traffic-unfolded")
        // Tapping Open on an inter-conversation message jumps directly to that conversation.
        let openSource = app.buttons["traffic.open.t-attn"]
        waitFor(openSource); tap(openSource)
        XCTAssertEqual(app.staticTexts["conversation.title"].label, "Corriger le cadrage sous la Dynamic Island")
    }

    func testRichLayoutTableCalloutAndExpandableApexView() {
        defer { XCUIDevice.shared.orientation = .portrait }
        launch("rich-layout")
        waitFor(app.staticTexts["Bridge Mac"])
        waitFor(app.staticTexts["Note"])
        let expand = app.buttons["apex.view.expand"]
        reveal(expand); waitFor(expand)
        screenshot("rich-layout-inline")
        tap(expand)
        let close = app.buttons["apex.view.close"]
        waitFor(close)
        rotate(.landscapeRight, landscape: true); waitFor(close)
        screenshot("rich-layout-fullscreen")
        tap(close); expectLandscape(false)
        waitFor(expand)
    }
}

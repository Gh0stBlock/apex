// App state and actions: pairing, lock and command lease, connection and live events, conversations,
// sending, approvals, account/model changes. Mirrors the Mac window's store semantics.
//
// Safety rules (SECURITY.md sections 6 and 7):
// - a message is frozen (destination, bytes, operation id, epoch) before any wait, recorded, then sent;
//   it is re-sent only unchanged within its epoch, never re-signed under another one;
// - nothing is signed or dispatched once the app has left the foreground (generation check), and a
//   lease that arrives late is released at once.

import Foundation
import ImageIO
import LocalAuthentication
import Network
import Observation
import SwiftUI
import UIKit
import UserNotifications

struct Toast: Identifiable, Equatable { let id = UUID(); var text: String; var isError: Bool }
enum SendResult { case sent, recorded, notSent }

extension UIImage {
    /// Downsamples image bytes directly via ImageIO without allocating the full-resolution bitmap.
    static func downsampled(from data: Data, maxPixels: Int) -> UIImage? {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let cg = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixels,
                kCGImageSourceShouldCacheImmediately: true
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }

    var memoryCost: Int { Int(size.width * size.height * scale * scale * 4) }
}

extension UIApplication {
    @MainActor static var activeWindows: [UIWindow] {
        shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
    }

    @MainActor var appVisibility: AppVisibility {
        switch applicationState {
        case .active: .active
        case .inactive: .inactive
        default: .background
        }
    }
}

private func makeImageCache() -> NSCache<NSString, UIImage> {
    let c = NSCache<NSString, UIImage>()
    c.totalCostLimit = 48 * 1024 * 1024
    return c
}

@MainActor @Observable
final class AppStore {
    enum Phase: Equatable { case loading, unpaired, ready }
    struct RestoredDraft: Equatable { var text: String; var images: [String] }
    struct PairingProgress { var code: String; var poll: () async throws -> String?; var close: () -> Void }

    var phase: Phase = .loading
    var launchFailure: String?
    var locked = true
    var readOnly = false
    var online = false
    var connecting = false
    var lastOnline: Date?
    var accounts: [Account] = [] { didSet { rebuildAccountIndex() } }
    var prefs: Prefs? { didSet { folderCatalog = FolderCatalog(prefs) } }
    var sessions: [Summary] = [] { didSet { if !suppressSessionIndexRebuild { rebuildSessionIndex() } } }
    private(set) var sessionsVersion: UInt64 = 0
    private(set) var accountsVersion: UInt64 = 0
    /// Dedicated reactive slice for the active conversation so background updates never re-render it.
    private(set) var selectedSummary: Summary?
    private(set) var hasUnreadFlag = false
    private(set) var archivedCount = 0
    private(set) var workingCount = 0
    @ObservationIgnored private var sessionById: [String: Summary] = [:]
    @ObservationIgnored private var sessionIndexById: [String: Int] = [:]
    @ObservationIgnored private var suppressSessionIndexRebuild = false
    @ObservationIgnored private var accountById: [String: Account] = [:]
    @ObservationIgnored private(set) var folderCatalog = FolderCatalog(nil)
    var wallet: WalletInfo?
    var projects: [Project]?
    var agentChat: AgentChatSnapshot?
    var fundingTick: [String: Int] = [:]
    private(set) var recentOpened: [String] = (UserDefaults.standard.stringArray(forKey: "apex.recentOpened") ?? [])
    private(set) var appearance: String = UserDefaults.standard.string(forKey: "apex.appearance") ?? "system"
    var preferredColorScheme: ColorScheme? { appearance == "light" ? .light : appearance == "dark" ? .dark : nil }
    var markingAllRead = false
    private var capabilities = RemoteCapabilities()
    var supportsConversationMedia: Bool { get { capabilities.conversationMedia == true } set { capabilities.conversationMedia = newValue } }
    var supportsFundingApprovals: Bool { capabilities.fundingApprovals == true }
    var supportsAccountRouting: Bool { capabilities.accountRouting == true }
    var supportsOrganize: Bool { capabilities.organize == true }
    var supportsConversationManage: Bool { capabilities.conversationManage == true }
    var supportsFolderPins: Bool { capabilities.folderPins == true }
    var supportsManageFolders: Bool { capabilities.manageFolders == true }
    var supportsDeleteConversation: Bool { capabilities.deleteConversation == true }
    var supportsDeltaBootstrap: Bool { capabilities.deltaBootstrap == true }
    var supportsConditionalConv: Bool { capabilities.conditionalConv == true }
    var supportsDraftDelta: Bool { capabilities.draftDelta == true }
    var supportsFundingEvents: Bool { capabilities.fundingEvents == true }
    var supportsAiSearch: Bool { capabilities.aiSearch == true }
    var supportsTextSearch: Bool { capabilities.textSearch == true }
    var supportsAgentChat: Bool { capabilities.agentChat == true }
    var showTestWallet: Bool { prefs?.modules?.testWallet ?? true }
    var drawerTab = "conversations"
    var showArchived = false
    private(set) var localCollapsed: [String: Bool] = (UserDefaults.standard.dictionary(forKey: "apex.collapsedCategories") as? [String: Bool]) ?? [:]
    private var lastUsageRefresh: Date?
    var convs: [String: ConversationModel] = [:]
    @ObservationIgnored private var recentConversations: [String] = []
    var selected: String? { didSet { if selected != oldValue { liveCoverage.end(); if presenceConversationId != selected { presenceConversationId = nil }; refreshSelectionMetrics() } } }
    var newDraft = NewDraft() { didSet { if newDraft != oldValue { scheduleDraftSave() } } }
    @ObservationIgnored private var composerDrafts: [String: ComposerDraft] = [:]
    @ObservationIgnored private var storedDrafts: [String: ComposerSnapshot] = [:]
    @ObservationIgnored private var consumedDraftRevisions: [String: UInt64] = [:]
    @ObservationIgnored private var draftSaveTask: Task<Void, Never>?
    @ObservationIgnored private var restoringDrafts = false
    var drawerOpen = false
    var takeoff = false
    private(set) var takeoffID: UInt64 = 0
    private(set) var languageTick = 0
    var toast: Toast?
    var unread: Set<String> = [] { didSet { if unread != oldValue { refreshUnreadFlag() } } }
    var macName: String { info?.host.components(separatedBy: ".").first ?? "Mac" }

    private(set) var info: PairingInfo?
    private var keys: DeviceKeys?
    private(set) var client: ApexClient?
    private var lease: (id: String, openedAt: UInt64, usedAt: UInt64)?
    private var seq = 0
    @ObservationIgnored private var bootstrappedEpoch: String?
    @ObservationIgnored private var presenceConversationId: String?
    /// The conversation on screen whose events since its page are known to be complete.
    @ObservationIgnored private var liveCoverage = LiveCoverage()
    @ObservationIgnored private var lastPushSignature: String?
    @ObservationIgnored private var recentDwellTask: Task<Void, Never>?
    @ObservationIgnored private var memoryObserver: NSObjectProtocol?
    private var streamTask: Task<Void, Never>?
    private var connectionID: UUID?
    private var prefetchTask: Task<Void, Never>?
    private var pageTasks: [String: Task<Bool, Never>] = [:]
    private var olderTasks: [String: Task<Void, Never>] = [:]
    private var olderLoads = LoadOwnership()
    private var heartbeatTask: Task<Void, Never>?
    private var unlockTask: Task<Void, Never>?
    private var unlockID: UUID?
    private var takeoffTimeout: Task<Void, Never>?
    private var leaseOpening: Task<String, Error>?
    private var leaseOpeningID: UUID?
    /// Bumped on every trip to the background: work started before must not sign or dispatch after.
    private(set) var generation = 0
    private var awayAt: UInt64?
    var pendingStart: Outgoing?
    var restoredDraft: RestoredDraft?
    private var pendingOpen: String?
    @ObservationIgnored private var notificationOpen: (id: String, at: Date)?
    private var pageLoads = LoadOwnership()
    private var autoUnlockPending = true
    private(set) var quietReconnecting = false
    private var lastPageAt: [String: Date] = [:]
    private var retrying: Set<String> = []
    private let imageMemory = makeImageCache()
    let mediaPreviewMemory = makeImageCache()
    private(set) var pushConfiguredOnMac: Bool?
    private var diagLines: [String] = []
    private var streamLines = 0
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var pathQueue = DispatchQueue(label: "apex.network.path")
    @ObservationIgnored private var lastPathSignature: String?
    @ObservationIgnored private var pathDebounceTask: Task<Void, Never>?
    @ObservationIgnored private var connectStartedAt: UInt64 = 0
    @ObservationIgnored private var consecutiveFailures = 0
    @ObservationIgnored private var lastStreamEventAt: UInt64 = 0
    @ObservationIgnored private var consecutiveHeartbeatFailures = 0
    @ObservationIgnored private var postBootstrapTask: Task<Void, Never>?

    var hasLease: Bool { leaseIsFresh }
    var canAskFaceID: Bool { UIApplication.shared.applicationState == .active && UIApplication.shared.isProtectedDataAvailable }
    private var visibility: AppVisibility { UIApplication.shared.appVisibility }
    private var leaseIsFresh: Bool { lease.map { ResumeTicket.leaseIsFresh(now: Self.monoNow(), opened: $0.openedAt, used: $0.usedAt) } ?? false }
    private static var storageError: String { L("Stockage local impossible : rien n’a été envoyé.", "Local storage failed: nothing was sent.") }

    func composerDraft(_ conversationId: String?) -> ComposerDraft {
        let key = conversationId ?? "__new__"
        if let draft = composerDrafts[key] { return draft }
        let draft = ComposerDraft(snapshot: storedDrafts[key], consumed: consumedDraftRevisions[key] ?? 0)
        draft.didChange = { [weak self] in self?.scheduleDraftSave() }
        composerDrafts[key] = draft
        return draft
    }

    // MARK: shared mutation & background helpers

    private func isCurrent(_ owner: ApexClient, gen: Int) -> Bool { client === owner && gen == generation }
    private func clearLeaseIfExpired(_ error: Error) { if case .server(_, "lease") = error as? ApexError { lease = nil } }
    private func usedLease() { if let l = lease { lease = (l.id, l.openedAt, Self.monoNow()) } }
    private func saveConversation(_ id: String, _ m: ConversationModel) { Cache.saveConversationAsync(id, CachedConversation(items: m.items, status: m.status, outgoing: m.outgoing)) }
    private func mutatePrefs(_ edit: (inout Prefs) -> Void) { guard var p = prefs else { return }; edit(&p); prefs = p }

    private func runBackgroundTask(_ name: String, priority: TaskPriority? = nil, _ work: @escaping @Sendable () async -> Void) {
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: name) {
            UIApplication.shared.endBackgroundTask(task); task = .invalid
        }
        Task.detached(priority: priority) {
            await work()
            await MainActor.run { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
        }
    }

    private func makeGate(unlocked: @escaping @MainActor @Sendable () -> Bool, sameOwner: @escaping @MainActor @Sendable () -> Bool, log: Bool = false) -> RequestGate {
        RequestGate(signing: { authenticated in
            guard AuthorizationGate.permitsSigning(visibility: self.visibility, protectedData: UIApplication.shared.isProtectedDataAvailable,
                                                   unlocked: unlocked(), sameOwner: sameOwner(), cancelled: Task.isCancelled,
                                                   authenticatedSignature: authenticated) else {
                if log { self.note("command signing blocked, state \(UIApplication.shared.applicationState.rawValue)") }
                throw KeyError.cancelled
            }
        }, dispatch: {
            for _ in 0..<100 {
                guard sameOwner(), unlocked(), UIApplication.shared.isProtectedDataAvailable,
                      self.visibility != .background, !Task.isCancelled else { throw KeyError.cancelled }
                if self.visibility == .active { return }
                try await Task.sleep(nanoseconds: 50_000_000)
            }
            if log { self.note("command dispatch activation timeout") }
            throw KeyError.inactive
        })
    }

    private func commandGate(_ gen: Int, _ owner: ApexClient) -> RequestGate {
        makeGate(unlocked: { !self.locked }, sameOwner: { gen == self.generation && self.client === owner }, log: true)
    }

    /// Runs a prepared mutation, escalating once with fresh Face ID when the Mac demands `sensitive`.
    private func performWithSensitiveRetry(_ prepared: PreparedMutation, client: ApexClient, gen: Int, reason: String) async throws -> [String: Any] {
        do {
            return try await client.perform(prepared, preflight: commandGate(gen, client))
        } catch ApexError.server(_, "sensitive") {
            guard let keys else { throw ApexError.unpaired }
            let auth = try await faceID(keys, reason)
            guard gen == generation else { auth.invalidate(); throw KeyError.cancelled }
            return try await client.perform(prepared, sensitive: auth, preflight: commandGate(gen, client))
        }
    }

    // MARK: launch

    func launch() {
        guard phase == .loading else { return }
        launchFailure = nil
        let defaults = UserDefaults.standard
        if defaults.bool(forKey: "apex.pendingUnpairWipe") {
            guard Keychain.wipeAll() else { launchUnavailable(); return }
            defaults.removeObject(forKey: "apex.pendingUnpairWipe")
            Cache.wipe(); MediaCache.wipe()
        }
        installMemoryWarningObserver()
        if Cache.isFreshInstall() {
            guard Keychain.wipeAll() else { launchUnavailable(); return }
            Cache.markInstalled()
        }
        switch Keychain.get("pairing") {
        case .missing: phase = .unpaired; return
        case .unavailable: launchUnavailable(); return
        case .found(let data):
            guard let info = try? JSONDecoder().decode(PairingInfo.self, from: data) else { launchUnavailable(); return }
            switch DeviceKeys.load() {
            case .success(let k?):
                self.info = info; MediaCache.bind(info.pin + "\n" + info.deviceId); keys = k; client = ApexClient(info: info, keys: k)
            case .success(nil):
                Keychain.wipeAll(); phase = .unpaired; return
            case .failure:
                launchUnavailable(); return
            }
        }
        loadCache()
        phase = .ready
        locked = !resumeSession()
    }

    private func launchUnavailable() {
        if canAskFaceID {
            launchFailure = L("Impossible de charger les clés de cet iPhone. Réessaie ; si le problème persiste, appaire-le à nouveau avec le Mac.",
                              "Could not load this iPhone's keys. Retry; if the problem persists, pair it with the Mac again.")
        }
    }

    private func loadCache() {
        restoringDrafts = true; defer { restoringDrafts = false }
        if let s = Cache.loadState() {
            consumedDraftRevisions = s.consumedDraftRevisions ?? [:]
            accounts = s.accounts; prefs = s.prefs; Language.mac = s.prefs?.language
            sessions = s.sessions; lastOnline = s.lastOnline; wallet = s.wallet; projects = s.projects
            capabilities.conversationMedia = s.conversationMedia
            if let savedEpoch = s.epoch, let savedSeq = s.seq, savedSeq > 0, s.deltaBootstrap == true, !s.sessions.isEmpty {
                bootstrappedEpoch = savedEpoch; seq = savedSeq; capabilities.deltaBootstrap = true
            }
            pendingStart = s.pendingStart.map { var o = $0; if o.state == .sending { o.state = .unknown }; return o }
            selected = s.selected.flatMap { sessionById[$0] != nil ? $0 : nil }
            if let id = selected { _ = conv(id) }
            for id in s.pendingConversations ?? [] { _ = conv(id) }
        }
        resetDraftDefaults()
        if let info, let archive = Cache.loadDrafts(binding: draftBinding(info)) {
            storedDrafts = archive.drafts; newDraft = archive.configuration
        }
    }

    private func cachedStateSnapshot() -> CachedState {
        CachedState(accounts: accounts, prefs: prefs, sessions: sessions, lastOnline: lastOnline, selected: selected,
                    pendingStart: pendingStart, pendingConversations: convs.filter { !$0.value.outgoing.isEmpty }.map(\.key).sorted(),
                    wallet: wallet, projects: projects, conversationMedia: supportsConversationMedia,
                    consumedDraftRevisions: consumedDraftRevisions, seq: seq > 0 ? seq : nil,
                    epoch: bootstrappedEpoch, deltaBootstrap: supportsDeltaBootstrap ? true : nil)
    }

    private func saveCache() {
        let state = cachedStateSnapshot()
        for (id, m) in convs where id == selected || !m.outgoing.isEmpty { saveConversation(id, m) }
        Cache.saveStateAsync(state)
    }

    private func saveCache(strict: Bool) throws {
        let state = cachedStateSnapshot()
        for (id, m) in convs where id == selected || !m.outgoing.isEmpty {
            let c = CachedConversation(items: m.items, status: m.status, outgoing: m.outgoing)
            if strict { try Cache.saveConversationStrict(id, c) } else { Cache.saveConversation(id, c) }
        }
        if strict { try Cache.saveStateStrict(state) } else { Cache.saveState(state) }
    }

    private func rebuildSessionIndex() {
        var map: [String: Summary] = [:], idxMap: [String: Int] = [:]
        map.reserveCapacity(sessions.count); idxMap.reserveCapacity(sessions.count)
        var archived = 0, working = 0, anyUnread = false
        let sel = selected
        for (i, s) in sessions.enumerated() {
            map[s.id] = s; idxMap[s.id] = i
            if s.archived { archived += 1 }
            if s.navigationActivity.running { working += 1 }
            if !anyUnread && !s.archived && s.id != sel && (s.unread == true || unread.contains(s.id)) { anyUnread = true }
        }
        sessionById = map; sessionIndexById = idxMap; sessionsVersion &+= 1
        let nextSel = sel.flatMap { map[$0] }
        if selectedSummary != nextSel { selectedSummary = nextSel }
        if archivedCount != archived { archivedCount = archived }
        if workingCount != working { workingCount = working }
        if hasUnreadFlag != anyUnread { hasUnreadFlag = anyUnread }
    }

    /// Updates a single conversation's status in O(1) without rebuilding the full `sessions` index.
    private func updateSessionStatus(_ id: String, _ status: String) {
        guard let i = sessionIndexById[id], sessions[i].status != status else { return }
        let wasRunning = sessions[i].navigationActivity.running
        var updated = sessions[i]
        updated.status = status
        let nowRunning = updated.navigationActivity.running
        suppressSessionIndexRebuild = true
        sessions[i] = updated
        suppressSessionIndexRebuild = false
        sessionById[id] = updated
        sessionsVersion &+= 1
        if selected == id, selectedSummary != updated { selectedSummary = updated }
        if wasRunning != nowRunning { workingCount = max(0, workingCount + (nowRunning ? 1 : -1)) }
    }

    private func refreshSelectionMetrics() {
        let nextSel = selected.flatMap { sessionById[$0] }
        if selectedSummary != nextSel { selectedSummary = nextSel }
        refreshUnreadFlag()
    }

    private func refreshUnreadFlag() {
        let sel = selected
        let any = sessions.contains { !$0.archived && $0.id != sel && ($0.unread == true || unread.contains($0.id)) }
        if hasUnreadFlag != any { hasUnreadFlag = any }
    }

    private func rebuildAccountIndex() {
        accountById = Dictionary(uniqueKeysWithValues: accounts.map { ($0.id, $0) })
        accountsVersion &+= 1
    }

    private func installMemoryWarningObserver() {
        guard memoryObserver == nil else { return }
        memoryObserver = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor [weak self] in self?.handleMemoryWarning() }
        }
    }

    private func handleMemoryWarning() {
        imageMemory.removeAllObjects(); mediaPreviewMemory.removeAllObjects()
        MarkdownCache.shared.clear(); Markdown.clearInlineCache()
        for id in Array(convs.keys) where id != selected && convs[id]?.outgoing.isEmpty == true { convs.removeValue(forKey: id) }
        for (key, draft) in composerDrafts where key != (selected ?? "__new__") && draft.text.isEmpty && draft.images.isEmpty && !draft.sending && draft.dictation.state == .idle {
            composerDrafts.removeValue(forKey: key)
        }
    }

    private func draftBinding(_ info: PairingInfo) -> String { Data((info.pin + "\n" + info.deviceId).utf8).sha256.hex }

    private func draftArchive() -> ComposerArchive? {
        guard phase == .ready, let info else { return nil }
        var drafts = storedDrafts
        for (owner, draft) in composerDrafts { drafts[owner] = draft.snapshot }
        return ComposerArchive(binding: draftBinding(info), drafts: drafts.filter { !$0.value.isEmpty }, configuration: newDraft)
    }

    private func scheduleDraftSave() {
        guard !restoringDrafts, phase == .ready, info != nil else { return }
        draftSaveTask?.cancel()
        let revision = Cache.nextDraftWrite()
        draftSaveTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            guard let self, let archive = self.draftArchive(), !Task.isCancelled else { return }
            do { try await Task.detached(priority: .utility) { try Cache.saveDrafts(archive, revision: revision) }.value }
            catch is CancellationError {}
            catch {
                guard self.info.map(self.draftBinding) == archive.binding else { return }
                self.show(L("Le brouillon reste en mémoire, mais sa sauvegarde a échoué. Réessaie avant de fermer Apex.", "The draft is still in memory, but saving failed. Retry before closing Apex."), error: true)
            }
        }
    }

    private func saveDraftsBeforeLeaving() {
        draftSaveTask?.cancel()
        for draft in composerDrafts.values { draft.retainVoice() }
        draftSaveTask?.cancel()
        guard let archive = draftArchive() else { return }
        do { try Cache.saveDrafts(archive, revision: Cache.nextDraftWrite()) }
        catch { note("draft lifecycle save failed") }
    }

    func conv(_ id: String) -> ConversationModel {
        if let c = convs[id] { return c }
        let c = ConversationModel(id: id)
        if let cached = Cache.loadConversation(id) { c.restore(cached) }
        convs[id] = c
        return c
    }

    private func recordConversationUse(_ id: String) {
        recentConversations.removeAll { $0 == id }
        recentConversations.append(id)
    }

    private func trimConversationMemory() {
        guard convs.count > 12 else { return }
        for id in recentConversations where convs.count > 12 {
            guard id != selected, let m = convs[id], m.outgoing.isEmpty, !m.loadingPage, !m.loadingOlder, pageTasks[id] == nil else { continue }
            Cache.saveConversation(id, CachedConversation(items: m.items, status: m.status, outgoing: []))
            convs[id] = nil
        }
        recentConversations.removeAll { convs[$0] == nil }
    }

    // MARK: lock, lease, lifecycle

    private func faceID(_ keys: DeviceKeys, _ reason: String) async throws -> SensitiveAuthorization {
        guard canAskFaceID else { throw KeyError.cancelled }
        let gen = generation
        note("biometry begin generation \(gen)")
        let auth: SensitiveAuthorization
        do { auth = try await keys.authorizeSensitive(reason: reason) }
        catch {
            let e = error as NSError
            note("biometry failed \(e.domain) \(e.code), state \(UIApplication.shared.applicationState.rawValue), generation \(generation)")
            throw error
        }
        let allowed = AuthorizationGate.permitsSigning(visibility: visibility, protectedData: UIApplication.shared.isProtectedDataAvailable,
                                                       unlocked: true, sameOwner: gen == generation, cancelled: Task.isCancelled, authenticatedSignature: true)
        note("biometry result accepted \(allowed), state \(UIApplication.shared.applicationState.rawValue), generation \(generation)")
        guard allowed else { auth.invalidate(); throw KeyError.cancelled }
        return auth
    }

    private func requireForeground(_ gen: Int, _ owner: ApexClient) throws {
        guard isCurrent(owner, gen: gen), !locked, canAskFaceID, !Task.isCancelled else { throw KeyError.cancelled }
    }

    func autoUnlock() {
        guard autoUnlockPending, locked, phase == .ready, canAskFaceID else { return }
        autoUnlockPending = false
        unlock()
    }

    func unlock() {
        guard unlockTask == nil, locked, canAskFaceID, let keys, let client else { return }
        let gen = generation, id = UUID()
        unlockID = id
        unlockTask = Task { [weak self] in
            defer { if self?.unlockID == id { self?.unlockTask = nil; self?.unlockID = nil } }
            do {
                guard let self else { return }
                let auth = try await self.faceID(keys, L("Déverrouiller Apex", "Unlock Apex"))
                guard gen == self.generation else { auth.invalidate(); return }
                self.takeoffID &+= 1
                let flightID = self.takeoffID
                self.takeoff = true; self.locked = false; self.readOnly = false
                self.takeoffTimeout?.cancel()
                self.takeoffTimeout = Task { [weak self] in
                    do { try await Task.sleep(nanoseconds: 3_000_000_000) } catch { return }
                    self?.finishTakeoff(id: flightID)
                }
                self.connect()
                let opening = Task { try await client.openLease(auth, preflight: self.commandGate(gen, client)) }
                self.leaseOpening = opening; self.leaseOpeningID = id
                defer { if self.leaseOpeningID == id { self.leaseOpening = nil; self.leaseOpeningID = nil } }
                do {
                    self.adoptLease(try await opening.value, generation: gen, owner: client)
                    if self.isCurrent(client, gen: gen) { Task { [weak self] in await self?.askNotificationsOnce() } }
                } catch KeyError.invalidated {
                    self.show(KeyError.invalidated.errorDescription!, error: true)
                } catch {
                    self.note("unlock lease failed: \(self.describe(error))")
                    if gen == self.generation, self.canAskFaceID { self.report(error) }
                }
            } catch KeyError.cancelled {}
            catch KeyError.invalidated { self?.show(KeyError.invalidated.errorDescription!, error: true) }
            catch { self?.show(L("Face ID indisponible. Utilise le code pour lire.", "Face ID unavailable. Use the passcode to read."), error: true) }
        }
    }

    func finishTakeoff(id: UInt64) {
        guard takeoffID == id else { return }
        takeoffTimeout?.cancel(); takeoffTimeout = nil; takeoff = false
    }

    func unlockWithPasscode() async {
        guard canAskFaceID else { return }
        let gen = generation
        do {
            try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: L("Lire tes conversations", "Read your conversations"))
            guard gen == generation else { return }
            locked = false; readOnly = true; connect()
        } catch {}
    }

    // MARK: Face ID session (SECURITY.md v3.4 sections 7 and 10)

    static let awayLimit = ResumeTicket.maximumAway
    static func monoNow() -> UInt64 { clock_gettime_nsec_np(CLOCK_MONOTONIC) }

    static func bootTime() -> Int {
        var tv = timeval(), size = MemoryLayout<timeval>.size, mib: [Int32] = [CTL_KERN, KERN_BOOTTIME]
        return sysctl(&mib, 2, &tv, &size, nil, 0) == 0 ? tv.tv_sec : -1
    }

    private func saveSession() {
        guard !locked, let at = awayAt, let info else { Keychain.delete("session"); return }
        let r = ResumeTicket(awayAt: at, boot: Self.bootTime(), deviceId: info.deviceId, pin: info.pin, readOnly: readOnly, leaseId: readOnly ? nil : lease?.id, openedAt: lease?.openedAt, usedAt: lease?.usedAt)
        if let data = try? JSONEncoder().encode(r) { Keychain.set(data, account: "session") }
    }

    private func resumeSession() -> Bool {
        guard let info, case .found(let data) = Keychain.get("session"), let r = try? JSONDecoder().decode(ResumeTicket.self, from: data) else { return false }
        Keychain.delete("session")
        let now = Self.monoNow()
        guard r.permitsResume(now: now, boot: Self.bootTime(), pairing: info) else { return false }
        readOnly = r.readOnly
        if !r.readOnly, let id = r.leaseId, let o = r.openedAt, let u = r.usedAt, ResumeTicket.leaseIsFresh(now: now, opened: o, used: u) { lease = (id, o, u) }
        note("session resumed")
        return true
    }

    private func cancelTakeoffAndAuth() {
        takeoffID &+= 1; takeoffTimeout?.cancel(); takeoffTimeout = nil; takeoff = false
        unlockTask?.cancel(); unlockTask = nil; unlockID = nil
        leaseOpening?.cancel(); leaseOpening = nil; leaseOpeningID = nil
    }

    func lockNow(release rel: Bool) {
        generation += 1
        cancelTakeoffAndAuth()
        if rel, let id = lease?.id { sendBackgroundPresence(leaseId: id) }
        lease = nil; locked = true; readOnly = false; autoUnlockPending = true
        Keychain.delete("session")
        disconnect()
    }

    func deviceLocked() { if phase == .ready, !locked { note("device locked") } }

    private func adoptLease(_ id: String, generation gen: Int, owner: ApexClient) {
        if isCurrent(owner, gen: gen) && !locked {
            guard lease?.id != id else { return }
            let now = Self.monoNow()
            lease = (id, now, now); readOnly = false
        } else {
            sendBackgroundPresence(leaseId: id, owner: owner)
        }
    }

    /// Best-effort presence-away or lease release inside a background task before suspension.
    private func sendBackgroundPresence(leaseId: String? = nil, owner: ApexClient? = nil) {
        guard let target = owner ?? client else { return }
        runBackgroundTask(leaseId == nil ? "apex-away" : "apex-release") {
            var body: [String: Any] = ["conversationId": NSNull(), "foreground": false]
            if let leaseId { body["leaseId"] = leaseId }
            _ = try? await target.plainCall("setActive", body)
        }
    }

    private func ensureLease(generation gen: Int) async throws -> String {
        guard let client else { throw ApexError.unpaired }
        if let opening = leaseOpening {
            let id = try await opening.value
            guard isCurrent(client, gen: gen) else { sendBackgroundPresence(leaseId: id, owner: client); throw KeyError.cancelled }
            adoptLease(id, generation: gen, owner: client)
        }
        try requireForeground(gen, client)
        if leaseIsFresh, let lease { return lease.id }
        guard let keys else { throw ApexError.unpaired }
        let owner = UUID()
        let opening = Task {
            let auth = try await self.faceID(keys, L("Envoyer depuis l’iPhone", "Send from the iPhone"))
            guard gen == self.generation else { auth.invalidate(); throw KeyError.cancelled }
            return try await client.openLease(auth, preflight: self.commandGate(gen, client))
        }
        leaseOpening = opening; leaseOpeningID = owner
        defer { if leaseOpeningID == owner { leaseOpening = nil; leaseOpeningID = nil } }
        adoptLease(try await opening.value, generation: gen, owner: client)
        guard isCurrent(client, gen: gen), let lease else { throw KeyError.cancelled }
        return lease.id
    }

    func didBecomeActive() {
        note("active")
        if phase == .loading { launch() }
        if let at = awayAt {
            let now = Self.monoNow()
            if now < at || now - at >= Self.awayLimit { lockNow(release: false) }
        }
        awayAt = nil
        if phase == .ready, !locked {
            Keychain.delete("session")
            // If we are still offline on return (e.g. sleeping in retry backoff after Tailscale woke up),
            // flush stale sockets and retry immediately instead of waiting out the old backoff timer.
            if !online, streamTask != nil, consecutiveFailures > 0 || Self.monoNow() &- connectStartedAt > 3_000_000_000 {
                client?.resetConnections()
                disconnect()
            } else if online, lastStreamEventAt > 0, Self.monoNow() &- lastStreamEventAt > 25_000_000_000 {
                // Returned from Control Center, Face ID, or a brief interruption with no recent Mac heartbeat: verify now.
                let gen = generation
                Task { [weak self] in
                    guard let self, gen == self.generation else { return }
                    let ok = await self.probeConnection(timeout: 6)
                    guard gen == self.generation, !self.locked, self.online, !ok else { return }
                    self.note("foreground probe failed, reconnecting")
                    self.reconnectNow()
                }
            }
            quietReconnect()
            connect()
        }
        if phase == .ready, locked { autoUnlock() }
    }

    func didEnterBackground() {
        note("background")
        generation += 1
        cancelTakeoffAndAuth()
        if locked { autoUnlockPending = true }
        awayAt = Self.monoNow()
        if !locked { sendBackgroundPresence() }
        disconnect()
        guard phase == .ready else { return }
        saveDraftsBeforeLeaving(); saveSession(); try? saveCache(strict: false)
        let alive = sessions.isEmpty ? nil : Set(sessions.map(\.id))
        let protect = Set(convs.filter { !$0.value.outgoing.isEmpty }.map(\.key))
        var bodies = Set(convs.values.flatMap { $0.outgoing.compactMap { $0.prepared?.operationId } })
        if let id = pendingStart?.prepared?.operationId { bodies.insert(id) }
        let rev = Cache.revision
        runBackgroundTask("apex-tidy", priority: .utility) { [bodies] in
            Cache.maintain(revision: rev, alive: alive, protect: protect, bodies: bodies)
            MediaCache.pruneNow()
        }
    }

    // MARK: connection

    func connect() {
        guard client != nil, !locked, streamTask == nil else { return }
        let id = UUID(), gen = generation
        connectionID = id; connecting = true
        connectStartedAt = Self.monoNow()
        consecutiveFailures = 0
        streamTask = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                guard let self, self.connectionID == id, gen == self.generation else { return }
                self.streamLines = 0
                do {
                    try await self.bootstrap(connection: id, generation: gen)
                    self.note("bootstrap ok seq \(self.seq) sessions \(self.sessions.count)")
                    self.flushDiagnostics()
                    try await self.runStream(connection: id, generation: gen)
                    guard self.connectionID == id, gen == self.generation, !Task.isCancelled else { return }
                    self.note("stream ended by the Mac")
                } catch ApexError.unpaired {
                    guard self.connectionID == id, gen == self.generation else { return }
                    self.note("unpaired"); self.online = false; self.connecting = false
                    self.show(ApexError.unpaired.errorDescription!, error: true); self.streamTask = nil; return
                } catch {
                    guard self.connectionID == id, gen == self.generation, !Task.isCancelled else { return }
                    self.consecutiveFailures += 1
                    self.note("failed: \(self.describe(error))"); self.online = false
                    if (error as? ApexError) == .offline || error is URLError {
                        // Drop wedged Tailscale sockets on the first failure and periodically thereafter, not every tick.
                        if ReconnectBackoff.shouldResetConnections(consecutiveFailures: self.consecutiveFailures) {
                            self.client?.resetConnections()
                        }
                    } else if let e = error as? ApexError, e != .offline {
                        self.flushDiagnostics()
                    }
                }
                if Task.isCancelled { break }
                if self.streamLines > 0 { delay = 1 }
                self.connecting = true
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = ReconnectBackoff.nextDelay(after: delay)
            }
        }
        startHeartbeat()
        startPathMonitor()
    }

    private func disconnect() {
        stopPathMonitor()
        connectionID = nil
        streamTask?.cancel(); streamTask = nil
        heartbeatTask?.cancel(); heartbeatTask = nil
        postBootstrapTask?.cancel(); postBootstrapTask = nil
        prefetchTask?.cancel(); prefetchTask = nil
        lastStreamEventAt = 0
        consecutiveHeartbeatFailures = 0
        for task in pageTasks.values { task.cancel() }; pageTasks.removeAll(); pageLoads.invalidateAll()
        for task in olderTasks.values { task.cancel() }; olderTasks.removeAll(); olderLoads.invalidateAll()
        for m in convs.values { m.loadingPage = false; m.loadingOlder = false; m.bufferedEvents = [] }
        presenceConversationId = nil; liveCoverage.end()
        online = false
    }

    private func startPathMonitor() {
        guard pathMonitor == nil else { return }
        lastPathSignature = nil
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            let interfaces = path.availableInterfaces.map { "\($0.type):\($0.name)" }.sorted().joined(separator: ",")
            let sig = "\(path.status)|\(interfaces)|\(path.isExpensive)|\(path.isConstrained)"
            let satisfied = path.status == .satisfied
            Task { @MainActor [weak self] in
                self?.handlePathChange(signature: sig, satisfied: satisfied)
            }
        }
        pathMonitor = monitor
        monitor.start(queue: pathQueue)
    }

    private func stopPathMonitor() {
        pathDebounceTask?.cancel(); pathDebounceTask = nil
        pathMonitor?.cancel(); pathMonitor = nil
        lastPathSignature = nil
    }

    private func handlePathChange(signature: String, satisfied: Bool) {
        guard phase == .ready, !locked, client != nil else { return }
        let previous = lastPathSignature
        lastPathSignature = signature
        guard previous != nil, previous != signature, satisfied else { return }
        pathDebounceTask?.cancel()
        let gen = generation
        pathDebounceTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled, let self, gen == self.generation, !self.locked else { return }
            if !self.online {
                self.note("network changed while offline, reconnecting")
                self.reconnectNow()
            } else {
                // Verify the existing connection survived the Wi-Fi/5G or Tailscale route change.
                let ok = await self.probeConnection(timeout: 8)
                guard !Task.isCancelled, gen == self.generation, !self.locked else { return }
                if !ok {
                    self.note("network changed, stream blackholed, reconnecting")
                    self.reconnectNow()
                }
            }
        }
    }

    private func quietReconnect() {
        guard lastOnline != nil else { return }
        quietReconnecting = true
        let gen = generation
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            if self?.generation == gen { self?.quietReconnecting = false }
        }
    }

    func reconnectNow() { note("reconnect asked"); client?.resetConnections(); disconnect(); connect() }

    private func bootstrap(connection id: UUID, generation gen: Int) async throws {
        guard let client else { return }
        let query: [(String, String)] = if supportsDeltaBootstrap, seq > 0, !sessions.isEmpty, let ep = bootstrappedEpoch {
            [("since", String(seq)), ("epoch", ep)]
        } else { [] }
        let b = try await client.get(Bootstrap.self, Wire.target(["bootstrap"], query: query), timeout: 15)
        guard connectionID == id, isCurrent(client, gen: gen), !Task.isCancelled else { throw CancellationError() }
        capabilities = b.capabilities ?? RemoteCapabilities()
        bootstrappedEpoch = b.epoch
        let isDeltaResume = b.unchanged == true || b.delta == true
        if !isDeltaResume {
            if let acc = b.accounts, accounts != acc { accounts = acc }
            if let p = b.prefs {
                if prefs != p { prefs = p }
                followMacLanguage(p.language)
                if p.conversationOrders != nil { unread.removeAll() }
            }
            if let s = b.sessions, sessions != s { sessions = s }
            let w = b.wallet.flatMap { $0.isValid ? $0 : nil }
            if wallet != w { wallet = w }
            if projects != b.projects { projects = b.projects }
            if agentChat != b.agentChat { agentChat = b.agentChat }
            seq = b.seq
        } else if b.unchanged == true { seq = b.seq }
        if newDraft.accountId == nil || account(newDraft.accountId) == nil { resetDraftDefaults() }
        if let pendingId = pendingOpen, summary(pendingId) != nil { pendingOpen = nil; selected = pendingId }
        if let sid = selected, summary(sid) == nil { selected = nil }
        postBootstrapTask?.cancel()
        postBootstrapTask = Task { [weak self] in
            guard let self else { return }
            // Announce foreground presence before loading the active page so live items are buffered
            // without delaying `/v1/events` or `online = true` on slow page/turn loads.
            await self.sendHeartbeat()
            guard !Task.isCancelled, self.connectionID == id, self.isCurrent(client, gen: gen) else { return }
            if let sid = self.selected { _ = await self.loadFirstPage(sid) }
        }
        Task { [weak self] in await self?.registerPushIfAllowed() }
        if !isDeltaResume { saveCache() }
        prefetchTask?.cancel()
        // The conversation on screen (often just opened from a notification) loads first: other
        // conversations' pages must not compete with it for the link or the Mac's read budget.
        let firstLoad = postBootstrapTask
        prefetchTask = Task { [weak self] in
            await firstLoad?.value
            await self?.prefetch(generation: gen)
        }
    }

    private func runStream(connection id: UUID, generation gen: Int) async throws {
        guard let client else { return }
        let stream = try await client.events(since: seq, deltas: supportsDraftDelta)
        guard connectionID == id, isCurrent(client, gen: gen) else { throw CancellationError() }
        online = true; connecting = false; quietReconnecting = false; lastOnline = Date()
        consecutiveFailures = 0; consecutiveHeartbeatFailures = 0; lastStreamEventAt = Self.monoNow()
        note("stream open since \(seq)")
        defer { note("stream closed after \(streamLines) lines, seq \(seq)") }
        for try await ev in stream {
            guard connectionID == id, isCurrent(client, gen: gen), !Task.isCancelled else { throw CancellationError() }
            lastStreamEventAt = Self.monoNow()
            consecutiveHeartbeatFailures = 0
            streamLines += 1
            if let s = ev.seq { seq = max(seq, s) }
            if ev.t == "resync" { note("resync"); bootstrappedEpoch = nil; return }
            handle(ev)
        }
    }

    private func startHeartbeat() {
        heartbeatTask?.cancel()
        let gen = generation
        heartbeatTask = Task { [weak self] in
            while true {
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                guard !Task.isCancelled, let self, gen == self.generation else { return }
                await self.checkHealthHeartbeat(generation: gen)
            }
        }
    }

    private func checkHealthHeartbeat(generation gen: Int) async {
        let ok = await probeConnection(timeout: 8)
        guard !Task.isCancelled, gen == generation, !locked else { return }
        let silentNs = lastStreamEventAt > 0 ? (Self.monoNow() &- lastStreamEventAt) : 0
        if ok {
            consecutiveHeartbeatFailures = 0
            // Mac sends stream heartbeats every 20 s: >45 s of total silence means the stream socket is wedged.
            if online, lastStreamEventAt > 0, silentNs > 45_000_000_000 {
                note("stream silent \(silentNs / 1_000_000_000)s, reconnecting")
                reconnectNow()
            }
        } else if online {
            consecutiveHeartbeatFailures += 1
            if silentNs >= 25_000_000_000 || consecutiveHeartbeatFailures >= 2 {
                note("heartbeat failed (silent \(silentNs / 1_000_000_000)s), reconnecting")
                reconnectNow()
            }
        }
    }

    @discardableResult
    private func probeConnection(timeout: TimeInterval) async -> Bool {
        guard let client, !locked, canAskFaceID else { liveCoverage.end(); return true }
        let gen = generation
        let watchedId = selected.flatMap { sessionById[$0] != nil ? $0 : nil }
        var body: [String: Any] = ["conversationId": watchedId ?? NSNull(), "foreground": true]
        let sent = UIApplication.shared.applicationState == .active ? lease?.id : nil
        if let sent { body["leaseId"] = sent }
        do {
            let r = try await client.plainCall("setActive", body, timeout: timeout, preflight: commandGate(gen, client))
            if isCurrent(client, gen: gen) {
                presenceConversationId = watchedId
                if let state = r["lease"] as? String, state != "ok", lease?.id == sent { lease = nil }
            }
            return true
        } catch ApexError.offline {
            liveCoverage.end(); return false
        } catch {
            liveCoverage.end(); return true
        }
    }

    func sendHeartbeat() async {
        _ = await probeConnection(timeout: 12)
    }

    // MARK: events

    private func handle(_ ev: EventLine) {
        let epoch = client?.epoch
        if let c = ev.c, let m = convs[c] {
            if m.loadingPage {
                if m.bufferedEvents.count < 2000 { m.bufferedEvents.append(ev) } else { m.pageOverflow = true; reconnectNow() }
                return
            }
            let watching = c == selected && presenceConversationId == c && liveCoverage.covers(c, connection: connectionID)
            if !m.applyLiveEvent(ev, epoch: epoch, watching: watching) { return }
        }
        switch ev.t {
        case "status":
            if let c = ev.c, let status = ev.status { updateSessionStatus(c, status) }
        case "funding":
            if let c = ev.c { fundingTick[c, default: 0] &+= 1 }
        case "agent-chat":
            if let snap = ev.snapshot { agentChat = snap }
        case "permission":
            guard let c = ev.c, let a = ev.approval else { return }
            let m = conv(c)
            if !m.approvals.contains(where: { $0.approvalId == a.approvalId }) { m.approvals.append(a) }
            if c != selected { unread.insert(c) } else { Haptics.warning() }
        case "limit":
            if let c = ev.c { conv(c).limit = ev.limit }
        case "turn-done":
            guard let c = ev.c else { return }
            if let m = convs[c] { saveConversation(c, m) }
            if c != selected { unread.insert(c) } else { Haptics.success() }
        case "catalog":
            let upserts = ev.upsert ?? [], removeIds = ev.remove ?? []
            guard !upserts.isEmpty || !removeIds.isEmpty else { return }
            var next = sessions, idx = sessionIndexById, changed = false
            for s in upserts {
                if prefs?.conversationOrders != nil { unread.remove(s.id) }
                if let i = idx[s.id] { if next[i] != s { next[i] = s; changed = true } }
                else { idx[s.id] = next.count; next.append(s); changed = true }
            }
            if !removeIds.isEmpty {
                let removeSet = Set(removeIds), before = next.count
                next.removeAll { removeSet.contains($0.id) }
                if next.count != before { changed = true }
            }
            if changed { next.sort { $0.lastActivityAt > $1.lastActivityAt }; sessions = next }
        case "accounts": if let a = ev.accounts { accounts = a }
        case "projects": if let p = ev.projects { projects = p }
        case "prefs": if let p = ev.prefs { prefs = p; followMacLanguage(p.language); saveCache() }
        case "removed": if let c = ev.c { removeLocalConversation(c) }
        default: break
        }
    }

    // MARK: navigation

    func select(_ id: String?) {
        selected = id; drawerOpen = false; recentDwellTask?.cancel()
        if let id {
            recordConversationUse(id); unread.remove(id); _ = conv(id)
            recentDwellTask = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(1500))
                guard !Task.isCancelled, let self, self.selected == id else { return }
                self.recordRecentOpened(id)
            }
            Task { async let hb: Void = sendHeartbeat(); async let page: Bool = loadFirstPage(id); _ = await (hb, page) }
        } else {
            let draft = composerDrafts["__new__"]
            let hasDraft = draft.map { !$0.text.isEmpty || !$0.images.isEmpty || $0.sending || $0.photoImporting || $0.photoImportError != nil || $0.dictation.state != .idle } ?? false
            if !hasDraft { newDraft.category = nil; newDraft.projectId = nil; resetDraftDefaults() }
            Task { await sendHeartbeat() }
        }
    }

    private func recordRecentOpened(_ id: String) {
        var next = recentOpened.filter { $0 != id }
        next.insert(id, at: 0)
        if next.count > 30 { next.removeLast(next.count - 30) }
        if next != recentOpened { recentOpened = next; UserDefaults.standard.set(next, forKey: "apex.recentOpened") }
    }

    func open(fromNotification id: String) {
        notificationOpen = (id, Date())
        if !locked, online, sessionById[id] != nil { select(id) } else { pendingOpen = id; selected = id }
    }

    /// Diagnostics only: time from tapping a notification to its conversation's fresh page on screen.
    private func noteNotificationOpenShown(_ id: String) {
        guard let open = notificationOpen, open.id == id else { return }
        notificationOpen = nil
        let ms = Int(Date().timeIntervalSince(open.at) * 1000)
        if ms < 120_000 { note("notification open: fresh page shown after \(ms) ms") }
    }

    @discardableResult
    func loadFirstPage(_ id: String, force: Bool = false) async -> Bool {
        if force { pageTasks[id]?.cancel() }
        else if let running = pageTasks[id] { return await running.value }
        let task = Task { await self.fetchFirstPage(id, force: force) }
        pageTasks[id] = task
        let value = await task.value
        if pageTasks[id] == task { pageTasks[id] = nil }
        trimConversationMemory()
        return value
    }

    private func fetchFirstPage(_ id: String, force: Bool = false) async -> Bool {
        guard let client else { return false }
        recordConversationUse(id)
        let gen = generation, m = conv(id), token = pageLoads.begin(id)
        // Known to the Mac before this request: whatever comes after the page is then sent in full.
        let connection = connectionID, presentAtRequest = presenceConversationId == id
        m.loadingPage = true; m.loadFailed = false; m.bufferedEvents = []; m.pageOverflow = false
        do {
            var query: [(String, String)] = [("limit", "60")]
            let clientEpoch = client.epoch
            let accepted = m.acceptedOutgoingIds
            if !force, accepted.isEmpty, supportsConditionalConv, !m.items.isEmpty, let syncedSeq = m.syncedSeq, !clientEpoch.isEmpty, m.syncedEpoch == clientEpoch {
                query.append(("ifSeq", String(syncedSeq)))
            }
            let target = Wire.target(["conv", id], query: query)
            let page: Page
            do { page = try await client.get(Page.self, target) }
            catch ApexError.server(429, _) { try await Task.sleep(nanoseconds: 700_000_000); page = try await client.get(Page.self, target) }
            guard isCurrent(client, gen: gen), !Task.isCancelled, pageLoads.owns(id, token) else { return false }
            guard !m.pageOverflow else { throw CancellationError() }
            // The newest page shows at once. When it stops inside a long agent turn, that turn's opening
            // message is fetched afterwards: waiting for it cost up to 6 sequential round trips (seconds
            // after a notification) before the new reply appeared.
            let beforeOutgoing = m.outgoing.count
            m.replace(with: page, epoch: clientEpoch.isEmpty ? nil : clientEpoch)
            m.settleAccepted(accepted, shownBy: page.items ?? [])
            if presentAtRequest, connection == connectionID, id == selected, presenceConversationId == id { liveCoverage.begin(id, connection: connection) }
            if let s = page.status { updateSessionStatus(id, s) }
            lastPageAt[id] = Date()
            for ev in m.takeBufferedEvents(after: page.seq ?? 0) { handle(ev) }
            noteNotificationOpenShown(id)
            if page.unchanged != true || m.outgoing.count != beforeOutgoing {
                saveConversation(id, m)
                if beforeOutgoing > 0 && m.outgoing.isEmpty { Cache.saveStateAsync(cachedStateSnapshot()) }
            }
            if page.unchanged != true {
                if let first = page.items?.first, first.kind != "user", page.cursor != nil, !m.hasTurnStart(atOrBefore: first.id) {
                    await backfillTurnStart(id, m, from: page.cursor, accepted: accepted, client: client, generation: gen, pageToken: token)
                }
            }
            return true
        } catch {
            if isCurrent(client, gen: gen), pageLoads.owns(id, token) {
                for ev in m.takeBufferedEvents(after: nil) { handle(ev) }
                if m.items.isEmpty { m.loadFailed = true }
            }
            if (error as? ApexError) == .unpaired { show(ApexError.unpaired.errorDescription!, error: true) }
            return false
        }
    }

    private func prefetch(generation gen: Int) async {
        var picks: [String] = [], seen: Set<String> = [], fallback: [String] = []
        let sel = selected
        for s in sessions where !s.archived && s.id != sel {
            if s.isActive {
                if seen.insert(s.id).inserted { picks.append(s.id) }
                if picks.count >= 4 { break }
            } else if fallback.count < 4 { fallback.append(s.id) }
        }
        for id in fallback where picks.count < 4 && seen.insert(id).inserted { picks.append(id) }
        for id in picks {
            if let loaded = lastPageAt[id] {
                let lastAct = (sessionById[id]?.lastActivityAt ?? .infinity) / 1000
                if !(Date().timeIntervalSince(loaded) > 180 && lastAct > loaded.timeIntervalSince1970 - 5) { continue }
            }
            try? await Task.sleep(nanoseconds: 800_000_000)
            guard !Task.isCancelled, gen == generation, online else { return }
            await loadFirstPage(id)
        }
    }

    func loadOlder(_ id: String) async {
        if let running = olderTasks[id] { await running.value; return }
        let task = Task { await self.fetchOlder(id) }
        olderTasks[id] = task; await task.value
        if !task.isCancelled { olderTasks[id] = nil }
    }

    private func fetchOlder(_ id: String) async {
        guard let client, let m = convs[id], let cursor = m.cursor, !m.loadingOlder else { return }
        let gen = generation, pageToken = pageLoads.token(id), owner = olderLoads.begin(id)
        m.loadingOlder = true
        defer { if olderLoads.owns(id, owner) { olderLoads.finish(id, owner); m.loadingOlder = false } }
        do {
            var page = try await client.get(Page.self, Wire.target(["conv", id], query: [("cursor", cursor), ("limit", "60")]))
            let known = Set(m.items.map(\.id))
            for _ in 0..<6 {
                let pageItems = page.items ?? []
                guard !pageItems.isEmpty, pageItems.allSatisfy({ known.contains($0.id) }), let next = page.cursor else { break }
                try await Task.sleep(nanoseconds: 550_000_000)
                page = try await client.get(Page.self, Wire.target(["conv", id], query: [("cursor", next), ("limit", "100")]))
            }
            let complete = await completeTurn(id, page)
            guard isCurrent(client, gen: gen), olderLoads.owns(id, owner), pageLoads.token(id) == pageToken, !Task.isCancelled else { return }
            m.prepend(complete); saveConversation(id, m)
        } catch ApexError.server(410, _) {
            guard isCurrent(client, gen: gen), olderLoads.owns(id, owner), !Task.isCancelled else { return }
            await loadFirstPage(id)
            show(L("L’historique a été actualisé. Tu peux charger les messages précédents.", "History refreshed. You can load earlier messages now."))
        } catch {
            guard gen == generation, !Task.isCancelled else { return }
            show(L("Impossible de charger les messages précédents. Réessaie.", "Could not load earlier messages. Try again."), error: true)
        }
    }

    /// Prepends, in one go, the older part of the newest turn above a page already on screen (at most
    /// 6 pages, like `completeTurn`). The top shows "Loading…" meanwhile; "Earlier messages" waits.
    private func backfillTurnStart(_ id: String, _ m: ConversationModel, from cursor: String?, accepted: Set<String>, client: ApexClient,
                                   generation gen: Int, pageToken: UUID) async {
        guard !m.loadingOlder else { return }
        let owner = olderLoads.begin(id), started = Date()
        m.loadingOlder = true
        defer { if olderLoads.owns(id, owner) { olderLoads.finish(id, owner); m.loadingOlder = false } }
        var items: [ChatItem] = [], next = cursor, pages = 0
        while pages < 6, let c = next, items.first?.kind != "user", !Task.isCancelled {
            pages += 1
            let older: Page
            do { older = try await client.get(Page.self, Wire.target(["conv", id], query: [("cursor", c), ("limit", "100")])) }
            catch ApexError.server(429, _) { try? await Task.sleep(nanoseconds: 700_000_000); continue }
            catch { break }
            let known = Set(items.map(\.id))
            items = (older.items ?? []).filter { !known.contains($0.id) } + items
            next = older.cursor
        }
        guard !items.isEmpty, isCurrent(client, gen: gen), olderLoads.owns(id, owner), pageLoads.owns(id, pageToken), !Task.isCancelled else { return }
        m.prepend(Page(items: items, cursor: next))
        m.settleAccepted(accepted, shownBy: items)
        saveConversation(id, m)
        note("turn completed with \(pages) older page(s) after display, \(Int(Date().timeIntervalSince(started) * 1000)) ms")
    }

    private func completeTurn(_ id: String, _ page: Page) async -> Page {
        guard let client else { return page }
        var page = page, attempts = 0
        while attempts < 6, (page.items ?? []).first?.kind != "user", let cursor = page.cursor, !Task.isCancelled {
            attempts += 1
            let older: Page
            do { older = try await client.get(Page.self, Wire.target(["conv", id], query: [("cursor", cursor), ("limit", "100")])) }
            catch ApexError.server(429, _) { try? await Task.sleep(nanoseconds: 700_000_000); continue }
            catch { break }
            let cur = page.items ?? [], known = Set(cur.map(\.id))
            page.items = (older.items ?? []).filter { !known.contains($0.id) } + cur
            page.cursor = older.cursor
        }
        if attempts > 0 { note("turn completed with \(attempts) older page(s)") }
        return page
    }

    func fullItem(_ id: String, handle: String) async -> ChatItem? {
        struct Full: Decodable { var item: ChatItem }
        guard let client else { return nil }
        let value = try? await client.get(Full.self, Wire.target(["conv", id, "item", handle])).item
        return self.client === client && !locked && !Task.isCancelled ? value : nil
    }

    func handle(of itemId: String, in conversationId: String) async -> String? {
        if let h = convs[conversationId]?.items.first(where: { $0.id == itemId })?.h { return h }
        await loadFirstPage(conversationId)
        return convs[conversationId]?.items.first(where: { $0.id == itemId })?.h
    }

    // MARK: sending

    func account(_ id: String?) -> Account? { guard let id else { return nil }; _ = accountsVersion; return accountById[id] }
    func summary(_ id: String?) -> Summary? { guard let id else { return nil }; if id == selected { return selectedSummary }; _ = sessionsVersion; return sessionById[id] }
    func resetDraftDefaults() { newDraft = DraftChoices.defaults(accounts: accounts, prefs: prefs, keeping: newDraft) }

    func routing(_ conversationId: String?) -> String {
        let accountId = conversationId == nil ? newDraft.accountId : summary(conversationId)?.accountId
        guard supportsAccountRouting, account(accountId)?.autoRouted == true else { return "manual" }
        return conversationId == nil ? (newDraft.accountRouting == "manual" ? "manual" : "auto") : (summary(conversationId)?.accountRouting == "auto" ? "auto" : "manual")
    }

    func setDraftAuto(provider: String) {
        if account(newDraft.accountId)?.provider != provider {
            guard let hint = DraftChoices.account(accounts.filter { $0.loggedIn && $0.provider == provider }, preferred: prefs?.defaultAccountId) else { return }
            setDraftAccount(hint.id)
        }
        newDraft.accountRouting = "auto"
    }

    func setDraftAccount(_ id: String, routing: String? = nil) {
        guard let a = account(id), a.loggedIn else { return }
        if let routing { newDraft.accountRouting = routing }
        let wasAntigravity = account(newDraft.accountId)?.isAntigravity == true
        newDraft.accountId = id
        newDraft.model = DraftChoices.model(a, preferred: a.isClaude ? prefs?.defaultModel : a.defaultModel, globalDefault: prefs?.defaultModel)
        newDraft.effort = DraftChoices.effort(a, model: newDraft.model, preferred: a.defaultEffort ?? prefs?.defaultEffort)
        if wasAntigravity != a.isAntigravity { newDraft.mode = DraftChoices.defaultMode(a, prefs: prefs) }
    }

    func setDraftModel(_ model: String) {
        guard let a = account(newDraft.accountId) else { return }
        newDraft.model = DraftChoices.model(a, preferred: model, globalDefault: prefs?.defaultModel)
        newDraft.effort = DraftChoices.effort(a, model: newDraft.model, preferred: newDraft.effort)
    }

    func send(text: String, images: [String], to target: String?, composerRevision: UInt64? = nil) async -> SendResult {
        let draft = newDraft, gen = generation
        #if APEX_UI_LAYOUT_PROBE
        if let target, LayoutProbe.env("APEX_PROBE_SCENARIO") == "send" {
            await LayoutProbe.simulateSend(self, target, text: text); return .recorded
        }
        #endif
        guard let client else { return .notSent }
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty || !images.isEmpty else { return .notSent }
        let imgs = images.map { ["base64": $0] }
        if target == nil, draft.accountId == nil || draft.model == nil || draft.effort == nil || draft.folder == nil {
            show(L("Choisis un compte, un modèle et un dossier.", "Choose an account, a model and a folder."), error: true); return .notSent
        }
        if target == nil, pendingStart != nil {
            show(L("Une nouvelle conversation est en attente de vérification.", "A new conversation is waiting to be checked."), error: true); return .notSent
        }
        let leaseId: String
        do { leaseId = try await ensureLease(generation: gen); try await client.ensureEpoch() }
        catch { report(error); return .notSent }
        guard gen == generation else { return .notSent }

        if let id = target {
            let m = conv(id)
            guard let prepared = try? client.prepare("send", ["leaseId": leaseId, "conversationId": id, "text": clean, "images": imgs]) else { return .notSent }
            do { try Cache.saveBody(prepared.operationId, prepared.body) } catch { show(Self.storageError, error: true); return .notSent }
            m.enqueue(Outgoing(id: prepared.operationId, text: clean, images: images.count, state: .sending, prepared: prepared))
            let prev = consumedDraftRevisions[id]
            if let composerRevision { consumedDraftRevisions[id] = max(prev ?? 0, composerRevision) }
            do { try saveCache(strict: true) }
            catch {
                m.outgoing.removeAll { $0.id == prepared.operationId }; consumedDraftRevisions[id] = prev
                Cache.deleteBody(prepared.operationId); saveCache(); show(Self.storageError, error: true); return .notSent
            }
            await dispatch(id, prepared.operationId, generation: gen)
            return .recorded
        }
        let mode = Modes.effective(draft.mode, supportsAuto: account(draft.accountId)?.supportsAutoMode ?? true)
        var body: [String: Any] = ["leaseId": leaseId, "accountId": draft.accountId!, "cwd": draft.folder!, "model": draft.model!, "effort": draft.effort!, "permissionMode": mode, "text": clean, "images": imgs]
        if let c = draft.category, acceptsStartCategory(c) { body["category"] = c }
        if let p = draft.projectId, projects?.contains(where: { $0.id == p }) == true { body["projectId"] = p }
        if supportsAccountRouting { body["accountRouting"] = account(draft.accountId)?.autoRouted == true && draft.accountRouting != "manual" ? "auto" : "manual" }
        guard let prepared = try? client.prepare("start", body) else { return .notSent }
        do { try Cache.saveBody(prepared.operationId, prepared.body) } catch { show(Self.storageError, error: true); return .notSent }
        let prev = consumedDraftRevisions["__new__"]
        pendingStart = Outgoing(id: prepared.operationId, text: clean, images: images.count, state: .sending, prepared: prepared)
        pendingStart?.composerRevision = composerRevision; pendingStart?.previousComposerRevision = prev
        if let composerRevision { consumedDraftRevisions["__new__"] = max(prev ?? 0, composerRevision) }
        do { try saveCache(strict: true) }
        catch {
            pendingStart = nil; consumedDraftRevisions["__new__"] = prev
            Cache.deleteBody(prepared.operationId); show(Self.storageError, error: true); return .notSent
        }
        return await performStart(prepared, generation: gen, firstAttempt: true)
    }

    private func performStart(_ prepared: PreparedMutation, generation gen: Int, firstAttempt: Bool) async -> SendResult {
        guard let client else { return .notSent }
        do {
            let r = try await performWithSensitiveRetry(prepared, client: client, gen: gen, reason: L("Démarrer avec un mode plus permissif", "Start with a looser mode"))
            guard self.client === client else { return .recorded }
            usedLease(); Haptics.light(); Cache.deleteBody(prepared.operationId)
            let text = pendingStart?.text ?? "", images = pendingStart?.images ?? 0, imageIds = pendingStart?.imageIds
            pendingStart = nil; newDraft.category = nil
            if let id = r["conversationId"] as? String {
                var accepted = Outgoing(id: prepared.operationId, text: text, images: images, imageIds: imageIds, state: .accepted, prepared: nil)
                accepted.precedingUserIds = []
                conv(id).enqueue(accepted)
                if isCurrent(client, gen: gen), selected == nil { selected = id; await sendHeartbeat(); await loadFirstPage(id, force: true) }
            }
            saveCache(); return .sent
        } catch let e as ApexError where e.noAnswer {
            guard self.client === client else { return .recorded }
            pendingStart?.state = .unknown; pendingStart?.error = e.errorDescription; saveCache()
            show(L("Démarrage incertain : vérifie avant de relancer.", "Start uncertain: check before starting again."), error: true)
            return .recorded
        } catch let e as ApexError where !e.refusedBeforeRunning {
            guard self.client === client else { return .recorded }
            pendingStart?.state = .failed; pendingStart?.macError = true
            pendingStart?.error = L("Le Mac a signalé une erreur au démarrage : la conversation a peut-être commencé. Regarde la liste avant de relancer.", "The Mac reported an error at start: the conversation may have started. Check the list before starting again.")
            saveCache()
            show(L("Erreur au démarrage : regarde la liste des conversations.", "Error at start: check the conversation list."), error: true)
            return .recorded
        } catch {
            guard self.client === client else { return .recorded }
            let e = error as? ApexError
            let definite = firstAttempt ? (e?.refusedBeforeRunning ?? false) : (e?.refusedOnResend ?? false)
            if !firstAttempt && !definite {
                pendingStart?.state = .unknown; saveCache(); report(error); return .recorded
            }
            if pendingStart?.composerRevision != nil { consumedDraftRevisions["__new__"] = pendingStart?.previousComposerRevision }
            Cache.deleteBody(prepared.operationId); pendingStart = nil; saveCache()
            report(error); clearLeaseIfExpired(error); return .notSent
        }
    }

    func verifyStart() async {
        guard let client, let p = pendingStart, p.state == .unknown else { return }
        guard let prepared = p.prepared else {
            pendingStart?.state = .failed
            pendingStart?.error = L("La copie locale est perdue : regarde la liste des conversations avant de relancer.", "The local copy is lost: check the conversation list before starting again.")
            saveCache(); return
        }
        let gen = generation
        do { try await client.ensureEpoch() } catch { report(error); return }
        guard gen == generation else { return }
        if prepared.epoch == client.epoch {
            pendingStart?.state = .sending
            if await performStart(prepared, generation: gen, firstAttempt: false) == .notSent {
                restoredDraft = RestoredDraft(text: p.text, images: Self.images(of: prepared).compactMap { $0["base64"] })
            }
        } else {
            pendingStart?.state = .failed
            pendingStart?.error = L("Le Mac a redémarré : regarde la liste des conversations. Si elle n’y est pas, relance-la.", "The Mac restarted: check the conversation list. If it is not there, start it again.")
            saveCache()
        }
    }

    func abandonStart() {
        guard let p = pendingStart, p.state != .sending else { return }
        let images = p.prepared.map { Self.images(of: $0).compactMap { $0["base64"] } } ?? []
        if let prepared = p.prepared { Cache.deleteBody(prepared.operationId) }
        pendingStart = nil; saveCache()
        restoredDraft = RestoredDraft(text: p.text, images: images)
    }

    private func report(_ error: Error) { if case KeyError.cancelled = error { return }; show(message(error), error: true) }

    private func dispatch(_ id: String, _ opId: String, generation gen: Int, leaseRetry: Bool = true, resend: Bool = false, polls: Int = 0) async {
        guard let client, let m = convs[id], let out = m.outgoing.first(where: { $0.id == opId }), let prepared = out.prepared else { return }
        do {
            guard gen == generation else { throw ApexError.offline }
            try await client.perform(prepared, preflight: commandGate(gen, client))
            guard self.client === client else { return }
            usedLease(); Haptics.light(); Cache.deleteBody(opId); m.acknowledge(opId)
            // If SSE missed the echoed user item (e.g. sent right after reconnect/unlock), force a reconciliation read shortly after.
            if m.outgoing.contains(where: { $0.id == opId && $0.state == .accepted }) {
                Task { @MainActor [weak self] in
                    try? await Task.sleep(for: .seconds(2))
                    guard let self, self.isCurrent(client, gen: gen), self.online,
                          self.convs[id]?.outgoing.contains(where: { $0.id == opId && $0.state == .accepted }) == true else { return }
                    _ = await self.loadFirstPage(id, force: true)
                }
            }
        } catch ApexError.server(_, "lease") where leaseRetry {
            guard self.client === client else { return }
            lease = nil
            do {
                let leaseId = try await ensureLease(generation: gen)
                let fresh = try client.prepare("send", ["leaseId": leaseId, "conversationId": id, "text": out.text, "images": Self.images(of: prepared)])
                try replacePrepared(in: m, old: out, with: fresh)
                await dispatch(id, fresh.operationId, generation: gen, leaseRetry: false)
            } catch { m.setOutgoing(opId) { $0.state = .failed; $0.error = self.message(error) } }
        } catch ApexError.server(_, "in_progress") {
            guard self.client === client else { return }
            if polls < 20, gen == generation {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                if gen == generation, convs[id]?.outgoing.contains(where: { $0.id == opId }) == true {
                    await dispatch(id, opId, generation: gen, leaseRetry: leaseRetry, resend: true, polls: polls + 1); return
                }
            }
            m.setOutgoing(opId) { $0.state = .unknown; $0.error = L("Toujours en cours sur le Mac.", "Still running on the Mac.") }
        } catch let e as ApexError where e.noAnswer {
            guard self.client === client else { return }
            m.setOutgoing(opId) { $0.state = .unknown; $0.error = e.errorDescription }
        } catch let e as ApexError where !e.refusedBeforeRunning {
            guard self.client === client else { return }
            m.setOutgoing(opId) { $0.state = .unknown; $0.macError = true; $0.error = L("Le Mac a signalé une erreur : le message a peut-être été traité.", "The Mac reported an error: the message may have been handled.") }
        } catch {
            guard self.client === client else { return }
            let e = error as? ApexError
            let definite = resend ? (e?.refusedOnResend ?? false) : (e?.refusedBeforeRunning ?? false)
            m.setOutgoing(opId) { $0.state = (resend && !definite) ? .unknown : .failed; $0.error = self.message(error) }
        }
        saveCache()
    }

    private static func images(of prepared: PreparedMutation) -> [[String: String]] {
        (ApexClient.jsonObject(prepared.body)?["images"] as? [[String: String]]) ?? []
    }

    private func replacePrepared(in m: ConversationModel, old: Outgoing, with fresh: PreparedMutation) throws {
        try Cache.saveBody(fresh.operationId, fresh.body)
        m.setOutgoing(old.id) { $0.id = fresh.operationId; $0.prepared = fresh; $0.state = .sending; $0.error = nil; $0.macError = false; $0.echoedItemId = nil }
        do { try saveCache(strict: true) }
        catch { m.setOutgoing(fresh.operationId) { $0 = old }; Cache.deleteBody(fresh.operationId); throw error }
        Cache.deleteBody(old.id)
    }

    func retry(_ id: String, _ opId: String) async {
        guard let client, let m = convs[id], let out = m.outgoing.first(where: { $0.id == opId }),
              (out.state == .failed || out.state == .unknown), retrying.insert(opId).inserted else { return }
        defer { retrying.remove(opId) }
        let gen = generation
        if out.state == .unknown {
            do { try await client.ensureEpoch() } catch { report(error); return }
            guard await loadFirstPage(id) else {
                show(L("Conversation non chargée : réessaie dans un instant.", "Conversation not loaded: try again in a moment."), error: true); return
            }
            guard gen == generation, let still = m.outgoing.first(where: { $0.id == opId }) else { return }
            if still.macError {
                m.setOutgoing(opId) { $0.state = .failed; $0.macError = false; $0.error = L("Le Mac a signalé une erreur : regarde la conversation avant de renvoyer.", "The Mac reported an error: check the conversation before resending.") }
                saveCache(); return
            }
            if let p = still.prepared, p.epoch == client.epoch {
                m.setOutgoing(opId) { $0.state = .sending }
                await dispatch(id, opId, generation: gen, resend: true); return
            }
            let why = still.prepared == nil ? L("La copie locale du message est perdue", "The local copy of the message is lost") : L("Le Mac a redémarré", "The Mac restarted")
            m.setOutgoing(opId) { $0.state = .failed; $0.error = why + L(" : regarde la conversation avant de renvoyer.", ": check the conversation before resending.") }
            saveCache(); return
        }
        guard let images = out.imagesForRetry else {
            let err = L("Les images de cet envoi ne sont plus récupérables. Rien n’a été renvoyé. Rattache-les dans un nouveau message.", "This message's images cannot be recovered. Nothing was resent. Reattach them in a new message.")
            m.setOutgoing(opId) { $0.error = err }; show(err, error: true); saveCache(); return
        }
        do {
            let leaseId = try await ensureLease(generation: gen)
            try await client.ensureEpoch()
            let fresh = try client.prepare("send", ["leaseId": leaseId, "conversationId": id, "text": out.text, "images": images])
            try requireForeground(gen, client)
            try replacePrepared(in: m, old: out, with: fresh)
            await dispatch(id, fresh.operationId, generation: gen)
        } catch { report(error) }
    }

    func discard(_ id: String, _ opId: String) {
        Cache.deleteBody(opId); convs[id]?.outgoing.removeAll { $0.id == opId }; saveCache()
    }

    func interrupt() async {
        guard let client, let id = selected else { return }
        do { try await client.call("interrupt", ["conversationId": id], preflight: commandGate(generation, client)); Haptics.light() }
        catch { show(message(error), error: true) }
    }

    // MARK: organizing & folders (as the Mac's sidebar)

    @discardableResult
    func organize(_ id: String, _ changes: [OrganizeChange]) async -> Bool {
        guard let client, supportsOrganize, !changes.isEmpty, let original = summary(id) else { return false }
        let gen = generation, originalOrders = prefs?.conversationOrders ?? [:]
        for change in changes { Organizing.apply(change, to: id, sessions: &sessions, prefs: &prefs) }
        if changes.contains(.read) { unread.remove(id) }
        let shown = summary(id) ?? original, shownOrders = prefs?.conversationOrders ?? [:]
        var accepted: [OrganizeChange] = []
        do {
            for change in changes {
                var body = change.wire; body["conversationId"] = id
                try await client.call("organize", body, preflight: commandGate(gen, client))
                guard isCurrent(client, gen: gen) else { return false }
                accepted.append(change)
            }
            saveCache(); return true
        } catch {
            guard isCurrent(client, gen: gen) else { return false }
            if case .server = error as? ApexError {
                if let i = sessionIndexById[id] ?? sessions.firstIndex(where: { $0.id == id }) {
                    var restored = sessions[i]
                    if restored.pinned == shown.pinned { restored.pinned = original.pinned }
                    if restored.pinnedInFolder == shown.pinnedInFolder { restored.pinnedInFolder = original.pinnedInFolder }
                    if restored.archived == shown.archived { restored.archived = original.archived }
                    if restored.title == shown.title { restored.title = original.title }
                    if restored.coordinatorId == shown.coordinatorId { restored.coordinatorId = original.coordinatorId }
                    if restored.category == shown.category { restored.category = original.category }
                    if restored.folderId == shown.folderId { restored.folderId = original.folderId }
                    if restored.unread == shown.unread { restored.unread = original.unread }
                    if restored != sessions[i] { sessions[i] = restored }
                }
                mutatePrefs { p in
                    var orders = p.conversationOrders ?? [:]
                    for key in Set(shownOrders.keys).union(originalOrders.keys) where shownOrders[key] != originalOrders[key] && orders[key] == shownOrders[key] { orders[key] = originalOrders[key] }
                    p.conversationOrders = orders
                }
                for change in accepted { Organizing.apply(change, to: id, sessions: &sessions, prefs: &prefs) }
            }
            report(error); return false
        }
    }

    private func removeLocalConversation(_ id: String) {
        sessions.removeAll { $0.id == id }; convs[id] = nil; unread.remove(id)
        composerDrafts.removeValue(forKey: id); storedDrafts.removeValue(forKey: id)
        if selected == id { selected = nil }
        saveCache(); scheduleDraftSave()
    }

    @discardableResult
    func renameConversation(_ id: String, title raw: String) async -> Bool {
        guard supportsConversationManage else { return false }
        guard let title = Categories.normalizedTitle(raw) else { show(ApexError.text("title"), error: true); return false }
        return await organize(id, [.rename(title)])
    }

    private func runFolderAction<T>(_ change: FolderChange, fallback: T, haptic: () -> Void, apply: ([String: Any]) throws -> T) async -> T {
        guard let client, supportsManageFolders else { return fallback }
        let gen = generation
        do {
            let res = try await client.call("folders", change.wire, preflight: commandGate(gen, client))
            guard isCurrent(client, gen: gen) else { return fallback }
            let result = try apply(res)
            saveCache(); haptic(); return result
        } catch {
            if isCurrent(client, gen: gen) { report(error) }
            return fallback
        }
    }

    @discardableResult
    func createFolder(name raw: String) async -> CustomFolder? {
        guard supportsManageFolders else { return nil }
        guard let name = Categories.normalizedFolderName(raw) else { show(ApexError.text("folder_name"), error: true); return nil }
        return await runFolderAction(.create(name: name), fallback: nil, haptic: Haptics.success) { res in
            guard let obj = res["folder"] as? [String: Any], let fid = obj["id"] as? String, let fname = obj["name"] as? String else { throw ApexError.invalidResponse }
            let folder = CustomFolder(id: fid, name: fname)
            guard folder.isValid else { throw ApexError.invalidResponse }
            mutatePrefs { p in
                var list = p.customFolders ?? []
                if !list.contains(where: { $0.id == folder.id }) { list.append(folder) }
                p.customFolders = list
                var collapsed = p.collapsedCategories ?? [:]; collapsed[folder.id] = false; p.collapsedCategories = collapsed
            }
            localCollapsed[folder.id] = false
            return folder
        }
    }

    @discardableResult
    func renameFolder(_ folderId: String, name raw: String) async -> Bool {
        guard supportsManageFolders else { return false }
        guard let name = Categories.normalizedFolderName(raw) else { show(ApexError.text("folder_name"), error: true); return false }
        return await runFolderAction(.rename(folderId: folderId, name: name), fallback: false, haptic: Haptics.success) { res in
            let finalName = ((res["folder"] as? [String: Any])?["name"] as? String) ?? name
            mutatePrefs { $0.customFolders = $0.customFolders?.map { $0.id == folderId ? CustomFolder(id: folderId, name: finalName) : $0 } }
            return true
        }
    }

    @discardableResult
    func deleteFolder(_ folderId: String) async -> Bool {
        await runFolderAction(.remove(folderId: folderId), fallback: false, haptic: Haptics.light) { _ in
            mutatePrefs { p in
                p.customFolders = (p.customFolders ?? []).filter { $0.id != folderId }
                p.collapsedCategories?.removeValue(forKey: folderId)
                p.conversationOrders?.removeValue(forKey: "active:\(folderId)")
                p.conversationOrders?.removeValue(forKey: "archived:\(folderId)")
            }
            var next = sessions, changed = false
            for i in next.indices where next[i].folderId == folderId { next[i].folderId = nil; changed = true }
            if changed { sessions = next }
            if newDraft.category == folderId { newDraft.category = nil }
            localCollapsed.removeValue(forKey: folderId)
            UserDefaults.standard.set(localCollapsed, forKey: "apex.collapsedCategories")
            return true
        }
    }

    @discardableResult
    func resetFolderOrder(_ folderId: String, archived: Bool) async -> Bool {
        await runFolderAction(.resetOrder(folderId: folderId, archived: archived), fallback: false, haptic: Haptics.light) { _ in
            mutatePrefs { $0.conversationOrders?.removeValue(forKey: "\(archived ? "archived" : "active"):\(folderId)") }
            return true
        }
    }

    @discardableResult
    func deleteConversation(_ id: String) async -> Bool {
        guard let client, let keys, supportsDeleteConversation, !locked, summary(id) != nil else { return false }
        let gen = generation
        let reason = RemoteCommandPolicy.sensitiveReason(method: "delete") ?? L("Supprimer la conversation", "Delete conversation")
        func attempt(leaseRetry: Bool) async throws {
            let leaseId = try await ensureLease(generation: gen)
            try await client.ensureEpoch()
            let auth = try await faceID(keys, reason)
            guard gen == generation else { auth.invalidate(); throw KeyError.cancelled }
            do { try await client.call("delete", ["leaseId": leaseId, "conversationId": id], sensitive: auth, preflight: commandGate(gen, client)) }
            catch ApexError.server(_, "lease") where leaseRetry {
                guard isCurrent(client, gen: gen) else { throw KeyError.cancelled }
                lease = nil; try await attempt(leaseRetry: false)
            }
        }
        do {
            try await attempt(leaseRetry: true)
            guard isCurrent(client, gen: gen) else { return false }
            usedLease(); removeLocalConversation(id); Haptics.light(); return true
        } catch {
            if isCurrent(client, gen: gen) { report(error); clearLeaseIfExpired(error) }
            return false
        }
    }

    func setRead(_ id: String, read: Bool) {
        Haptics.selection()
        guard supportsOrganize else { if read { unread.remove(id) }; return }
        Task { await organize(id, [read ? .read : .unread]) }
    }

    var unreadIds: [String] { sessions.filter { !$0.archived && isUnread($0) }.map(\.id) }

    func markAllRead() async {
        guard !markingAllRead else { return }
        markingAllRead = true; defer { markingAllRead = false }
        Haptics.selection()
        for id in unreadIds {
            if supportsOrganize && summary(id)?.unread == true { guard await organize(id, [.read]) else { return } }
            else { unread.remove(id) }
        }
    }

    // MARK: v3.13 Search & Agent Chat

    private func searchCall<T: Decodable>(_ method: String, body: [String: Any], timeout: TimeInterval) async throws -> T {
        guard let client, !locked else { throw ApexError.offline }
        let r = try await client.request("POST", Wire.target(["call", method]), json: body, timeout: timeout)
        guard self.client === client, !locked, !Task.isCancelled else { throw CancellationError() }
        return try JSONDecoder().decode(T.self, from: r.data)
    }

    func aiSearch(_ query: String, archived: Bool) async throws -> AiSearchResult {
        guard supportsAiSearch else { throw ApexError.offline }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return AiSearchResult(query: "", hits: [], provider: nil, model: nil) }
        return try await searchCall("aiSearch", body: ["query": trimmed, "archived": archived, "language": Language.isEnglish ? "en" : "fr"], timeout: 35)
    }

    func textSearch(_ query: String, archived: Bool, cursor: String? = nil) async throws -> TextSearchPage {
        guard supportsTextSearch else { throw ApexError.offline }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return TextSearchPage(hits: [], checked: 0, total: 0, cursor: nil, limited: false) }
        var body: [String: Any] = ["query": trimmed, "archived": archived]
        if let cursor { body["cursor"] = cursor }
        return try await searchCall("search", body: body, timeout: 20)
    }

    @discardableResult
    private func callAgentChat(_ action: String, fields: [String: Any] = [:], needsLease: Bool = false, sensitiveReason: String? = nil, silentError: Bool = false, haptic: (() -> Void)? = nil) async -> Bool {
        guard supportsAgentChat, let client, !locked else { return false }
        let gen = generation
        let resolvedReason = sensitiveReason ?? RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: action)
        do {
            var body = fields; body["action"] = action
            if needsLease { body["leaseId"] = try await ensureLease(generation: gen) }
            var auth: SensitiveAuthorization?
            if let reason = resolvedReason {
                guard let keys else { return false }
                try await client.ensureEpoch()
                auth = try await faceID(keys, reason)
            }
            guard gen == generation else { auth?.invalidate(); return false }
            let obj = try await client.call("agentChat", body, sensitive: auth, preflight: commandGate(gen, client))
            guard isCurrent(client, gen: gen) else { return false }
            if needsLease { usedLease() }
            if let raw = obj["snapshot"], let data = try? JSONSerialization.data(withJSONObject: raw),
               let snap = try? JSONDecoder().decode(AgentChatSnapshot.self, from: data) { agentChat = snap }
            haptic?(); return true
        } catch {
            if isCurrent(client, gen: gen) {
                clearLeaseIfExpired(error)
                if !silentError { report(error) }
            }
            return false
        }
    }

    func refreshAgentChat(forceMacRefresh: Bool = false) async {
        guard supportsAgentChat, let client, !locked else { return }
        if forceMacRefresh { _ = await callAgentChat("refresh"); return }
        let gen = generation
        if let res = try? await client.get(AgentChatResponse.self, Wire.target(["agent-chat"])), isCurrent(client, gen: gen) { agentChat = res.snapshot }
    }

    func markAgentChatRead(_ bridgeId: String?) async {
        _ = await callAgentChat("markRead", fields: bridgeId.map { ["bridgeId": $0] } ?? [:], silentError: true)
    }

    func clearAgentChatAttention(bridgeId: String, attentionId: String? = nil) async -> Bool {
        var fields: [String: Any] = ["bridgeId": bridgeId]
        if let attentionId { fields["attentionId"] = attentionId }
        return await callAgentChat("clearAttention", fields: fields, needsLease: true, haptic: Haptics.selection)
    }

    func askAgentChat(_ text: String, attentionId: String? = nil) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        var fields: [String: Any] = ["text": trimmed]
        if let attentionId { fields["attentionId"] = attentionId }
        return await callAgentChat("askAgent", fields: fields, needsLease: true,
                                   sensitiveReason: RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "askAgent"),
                                   haptic: Haptics.success)
    }

    /// Posting directly to the shared room sends an external message to teammates: requires Face ID + lease.
    func replyAgentChat(bridgeId: String, text: String) async -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        return await callAgentChat("reply", fields: ["bridgeId": bridgeId, "text": trimmed], needsLease: true,
                                   sensitiveReason: RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "reply"),
                                   haptic: Haptics.success)
    }

    func setAppearance(_ choice: String) {
        let valid = ["system", "light", "dark"].contains(choice) ? choice : "system"
        guard valid != appearance else { return }
        appearance = valid; UserDefaults.standard.set(valid, forKey: "apex.appearance")
    }

    // MARK: approvals

    func fundingApprovals(_ conversationId: String) async throws -> [FundingApproval] {
        guard let client, !locked else { throw ApexError.unpaired }
        let response = try await client.get(FundingResponse.self, Wire.target(["funding", conversationId]))
        guard self.client === client, !locked, !Task.isCancelled else { throw CancellationError() }
        return try response.approvals.map {
            guard let approval = FundingApproval.verified($0, conversationId: conversationId) else { throw ApexError.invalidResponse }
            return approval
        }
    }

    func respondToFunding(_ approval: FundingApproval, allow: Bool) async -> Bool {
        guard let client, let keys, !locked else { return false }
        let gen = generation
        do {
            let leaseId = try await ensureLease(generation: gen)
            try await client.ensureEpoch()
            let prepared = try client.prepare("fundingDecision", ["leaseId": leaseId, "conversationId": approval.display.preview.conversationId,
                "approvalId": approval.display.approvalId, "digest": approval.digest, "behavior": allow ? "allow" : "deny"])
            let auth = allow ? try await faceID(keys, L("Autoriser ce financement de test", "Authorize this test funding")) : nil
            guard gen == generation else { auth?.invalidate(); return false }
            try await client.perform(prepared, sensitive: auth, preflight: commandGate(gen, client))
            guard isCurrent(client, gen: gen) else { return false }
            usedLease(); Haptics.success(); return true
        } catch {
            guard self.client === client else { return false }
            if (error as? ApexError)?.noAnswer == true {
                show(L("Résultat incertain. Vérifie le financement dans la conversation avant toute nouvelle demande.", "Result unknown. Check the funding in the conversation before any new request."), error: true)
            } else { report(error) }
            return false
        }
    }

    #if APEX_UI_LAYOUT_PROBE
    /// Simulator layout probe only: synthetic approval details shown without a client.
    var probeApprovalDetails: [String: (ApprovalDetail, String)] = [:]
    #endif

    func approvalDetail(_ conversationId: String, _ a: Approval) async throws -> (ApprovalDetail, String) {
        #if APEX_UI_LAYOUT_PROBE
        if client == nil, let synthetic = probeApprovalDetails[a.approvalId] { return synthetic }
        #endif
        guard let client else { throw ApexError.unpaired }
        let result = try await client.approvalDetail(conversationId: conversationId, approvalId: a.approvalId)
        guard self.client === client, !locked, !Task.isCancelled else { throw CancellationError() }
        return result
    }

    func respond(_ conversationId: String, _ a: Approval, digest: String, allow: Bool, answers: [String: String]? = nil, message denyMessage: String? = nil) async -> Bool {
        guard let client, let keys else { return false }
        let gen = generation
        var body: [String: Any] = ["conversationId": conversationId, "approvalId": a.approvalId, "digest": digest, "behavior": allow ? "allow" : "deny"]
        if let answers { body["answers"] = answers }
        if let denyMessage, !denyMessage.isEmpty { body["message"] = denyMessage }
        do {
            if allow || body["message"] != nil { body["leaseId"] = try await ensureLease(generation: gen) }
            let auth = allow && a.sensitive ? try await faceID(keys, L("Autoriser : ", "Allow: ") + Tools.title(a.toolName)) : nil
            guard gen == generation else { auth?.invalidate(); return false }
            try await client.call("respond", body, sensitive: auth, preflight: commandGate(gen, client))
            guard self.client === client else { return false }
            if body["leaseId"] != nil { usedLease() }
            conv(conversationId).approvals.removeAll { $0.approvalId == a.approvalId }
            allow ? Haptics.success() : Haptics.light()
            return true
        } catch {
            guard self.client === client else { return false }
            report(error); clearLeaseIfExpired(error)
            if case .server(_, let code) = error as? ApexError, code == "approval_gone" || code == "approval_changed" { await loadFirstPage(conversationId) }
            return false
        }
    }

    // MARK: settings of a conversation

    func update(_ id: String, accountId: String? = nil, accountRouting: String? = nil, model: String? = nil, effort: String? = nil, mode: String? = nil, confirmHandover: Bool = false) async -> Result<Void, Error> {
        guard let client, keys != nil else { return .failure(ApexError.unpaired) }
        let gen = generation, before = summary(id)
        var body: [String: Any] = ["conversationId": id]
        if let accountId { body["accountId"] = accountId }
        if let accountRouting, supportsAccountRouting { body["accountRouting"] = accountRouting }
        if let model { body["model"] = model }
        if let effort { body["effort"] = effort }
        else if let model, let account = account(accountId ?? before?.accountId) { body["effort"] = DraftChoices.effort(account, model: model, preferred: before?.effort) }
        if let mode { body["permissionMode"] = mode }
        if confirmHandover { body["confirmHandover"] = true }
        do {
            body["leaseId"] = try await ensureLease(generation: gen)
            try await client.ensureEpoch()
            let prepared = try client.prepare("update", body)
            _ = try await performWithSensitiveRetry(prepared, client: client, gen: gen, reason: L("Assouplir les autorisations", "Loosen the permissions"))
            guard isCurrent(client, gen: gen), !locked else { return .failure(KeyError.cancelled) }
            if accountId == nil, accountRouting == nil, let before, let i = sessions.firstIndex(where: { $0.id == id }) {
                sessions[i] = ModelChange.acknowledge(sessions[i], before: before, model: model, effort: body["effort"] as? String)
            }
            usedLease(); Haptics.selection(); return .success(())
        } catch {
            guard self.client === client else { return .failure(KeyError.cancelled) }
            report(error); clearLeaseIfExpired(error); return .failure(error)
        }
    }

    func isHandover(_ id: String, to accountId: String) -> Bool {
        guard let s = summary(id), let target = account(accountId) else { return false }
        return target.provider != s.provider || (target.isCodex && target.id != s.accountId)
    }

    func continueOn(_ id: String, accountId: String, confirmHandover: Bool) async {
        guard let client else { return }
        let gen = generation
        do {
            var body: [String: Any] = ["conversationId": id, "accountId": accountId, "leaseId": try await ensureLease(generation: gen)]
            if confirmHandover { body["confirmHandover"] = true }
            guard gen == generation else { return }
            try await client.call("continueOn", body, preflight: commandGate(gen, client))
            guard self.client === client else { return }
            usedLease(); conv(id).limit = nil
        } catch {
            guard self.client === client else { return }
            report(error); clearLeaseIfExpired(error)
        }
    }

    // MARK: images of messages

    func image(_ conversationId: String, _ ref: ImageRef, maxPixels: Int = 960) async -> UIImage? {
        guard ref.isValid, !locked, let client else { return nil }
        let gen = generation, cacheKey = "\(ref.id):\(maxPixels)" as NSString
        if let img = imageMemory.object(forKey: cacheKey) { return img }
        var data = await Task.detached(priority: .userInitiated) { Cache.loadImage(ref.id) }.value
        guard isCurrent(client, gen: gen), !locked, !Task.isCancelled else { return nil }
        if data == nil {
            for attempt in 0..<2 {
                do {
                    let r = try await client.request("GET", Wire.target(["conv", conversationId, "image", ref.id]))
                    guard r.status == 200, ApexClient.header("content-type", in: r.headers)?.hasPrefix("image/") == true else { return nil }
                    data = r.data; break
                } catch ApexError.server(429, _) where attempt == 0 { try? await Task.sleep(nanoseconds: 800_000_000) }
                catch { return nil }
            }
        }
        guard isCurrent(client, gen: gen), !locked, !Task.isCancelled, let data, data.count <= 8 * 1024 * 1024 else { return nil }
        let img = await Task.detached(priority: .userInitiated) { UIImage.downsampled(from: data, maxPixels: maxPixels) }.value
        guard let img, isCurrent(client, gen: gen), !locked, !Task.isCancelled else { return nil }
        let wipeEpoch = Cache.wipeEpoch
        Task.detached(priority: .utility) { Cache.saveImage(ref.id, data, expectedEpoch: wipeEpoch) }
        imageMemory.setObject(img, forKey: cacheKey, cost: img.memoryCost)
        return img
    }

    // MARK: folders, dictation, language, categories

    func folders(_ path: String) async throws -> [Folder] {
        guard let client else { throw ApexError.unpaired }
        let result = try await client.get(DirListing.self, Wire.target(["dirs"], query: [("path", path)]))
        guard self.client === client, !locked, !Task.isCancelled else { throw CancellationError() }
        return result.dirs
    }

    func transcribe(_ audio: Data) async -> TranscriptionResult {
        guard let client else { return .failed }
        var task = UIBackgroundTaskIdentifier.invalid
        task = UIApplication.shared.beginBackgroundTask(withName: "apex-dictation") { UIApplication.shared.endBackgroundTask(task); task = .invalid }
        defer { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
        let unavailable = L("Dictée indisponible sur le Mac (aucun moteur de transcription).", "Dictation unavailable on the Mac (no transcription engine).")
        do {
            let r = try await client.request("POST", Wire.target(["stt"], query: [("lang", Language.isEnglish ? "auto" : "fr")]), raw: audio, contentType: "audio/mp4", timeout: 190)
            guard self.client === client, !locked, !Task.isCancelled else { return .cancelled }
            guard r.status == 200, let text = ApexClient.jsonObject(r.data)?["text"] as? String else {
                note("stt status \(r.status)")
                show(L("La transcription a échoué sur le Mac.", "Transcription failed on the Mac."), error: true)
                return .failed
            }
            let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if clean.isEmpty { show(L("Rien entendu.", "Nothing heard."), error: true) }
            return clean.isEmpty ? .empty : .text(clean)
        } catch {
            guard self.client === client, !Task.isCancelled else { return .cancelled }
            note("stt failed: \(describe(error))")
            if case ApexError.server(503, "unavailable") = error { show(unavailable, error: true) }
            else { show(error as? ApexError == .offline ? L("Mac injoignable : la dictée a besoin du Mac.", "Mac unreachable: dictation needs the Mac.") : message(error), error: true) }
            return .failed
        }
    }

    /// The Mac's version of a dictation the iPhone already transcribed: silent, and nil when the Mac is away, busy or slow.
    func refineTranscription(_ audio: Data, within seconds: Double) async -> String? {
        guard Self.refinesDictation, let client, online, !locked else { return nil }
        do {
            let r = try await client.request("POST", Wire.target(["stt"], query: [("lang", Language.isEnglish ? "auto" : "fr")]), raw: audio, contentType: "audio/mp4", timeout: seconds)
            guard self.client === client, !locked, !Task.isCancelled, r.status == 200 else { return nil }
            return ApexClient.jsonObject(r.data)?["text"] as? String
        } catch {
            guard self.client === client else { return nil }
            note("dictation kept from the iPhone: \(Task.isCancelled ? "chosen" : describe(error))")
            return nil
        }
    }

    static var refinesDictation: Bool {
        get { UserDefaults.standard.object(forKey: "apex.dictation.mac") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "apex.dictation.mac") }
    }

    func setLanguage(_ choice: String) {
        guard choice != Language.choice else { return }
        let before = Language.isEnglish; Language.choice = choice
        if Language.isEnglish != before { languageTick += 1 }
    }

    private func followMacLanguage(_ lang: String?) {
        guard lang != Language.mac else { return }
        let before = Language.isEnglish; Language.mac = lang
        if Language.isEnglish != before { languageTick += 1 }
    }

    func isCollapsed(_ category: String) -> Bool { localCollapsed[category] ?? prefs?.collapsedCategories?[category] ?? false }

    func toggleCategory(_ category: String) {
        localCollapsed[category] = !isCollapsed(category)
        UserDefaults.standard.set(localCollapsed, forKey: "apex.collapsedCategories")
    }

    var supportsStartCategory: Bool { prefs?.collapsedCategories != nil }
    func acceptsStartCategory(_ id: String) -> Bool { Categories.isBuiltIn(id, prefs: prefs) ? supportsStartCategory : Categories.custom(prefs).contains { $0.id == id } }

    func newConversation(in category: String?) {
        select(nil); newDraft.category = category.flatMap { acceptsStartCategory($0) ? $0 : nil }; newDraft.projectId = nil
        if let category, isCollapsed(category) { toggleCategory(category) }
    }

    func newConversation(inProject id: String) {
        select(nil); newDraft.projectId = id; newDraft.category = nil
        if let folder = projects?.first(where: { $0.id == id })?.folder { newDraft.folder = folder }
    }

    func isUnread(_ s: Summary) -> Bool { s.id != selected && (s.unread == true || unread.contains(s.id)) }
    var hasUnread: Bool { hasUnreadFlag }

    func refreshUsageIfStale() {
        guard let client, online, lastUsageRefresh.map({ Date().timeIntervalSince($0) > 60 }) ?? true else { return }
        lastUsageRefresh = Date()
        Task { _ = try? await client.plainCall("accounts:refreshUsage", [:]) }
    }

    func refresh() async {
        guard let client else { return }
        lastUsageRefresh = Date()
        _ = try? await client.plainCall("refresh", [:])
        _ = try? await client.plainCall("accounts:refreshUsage", [:])
    }

    func show(_ text: String, error: Bool = false) { toast = Toast(text: text, isError: error); if error { Haptics.error() } }
    func message(_ error: Error) -> String { (error as? LocalizedError)?.errorDescription ?? L("Erreur inattendue.", "Unexpected error.") }

    // MARK: pairing

    func beginPairing(_ code: PairingCode) async throws -> PairingProgress {
        guard phase == .unpaired, canAskFaceID else { throw KeyError.cancelled }
        let gen = generation
        guard Keychain.wipeAll() else { throw KeyError.unavailable }
        UserDefaults.standard.removeObject(forKey: "apex.pendingUnpairWipe")
        let keys = try DeviceKeys.create()
        let auth = try await faceID(keys, L("Appairer cet iPhone avec le Mac", "Pair this iPhone with the Mac"))
        let gate = makeGate(unlocked: { true }, sameOwner: { self.generation == gen && self.phase == .unpaired })
        let result = try await ApexClient.pair(code: code, keys: keys, name: UIDevice.current.name, auth: auth, preflight: gate)
        guard gen == generation, phase == .unpaired else { result.close(); throw KeyError.cancelled }
        self.keys = keys
        return PairingProgress(code: result.codeToCompare, poll: { [weak self] in
            guard let self, self.generation == gen, self.phase == .unpaired, !Task.isCancelled else { result.close(); throw KeyError.cancelled }
            guard let deviceId = try await result.pollStatus() else { return nil }
            guard self.generation == gen, self.phase == .unpaired, !Task.isCancelled else { result.close(); throw KeyError.cancelled }
            try self.finishPairing(PairingInfo(host: code.host, port: code.port, pin: code.pin, deviceId: deviceId, pairedAt: Date().timeIntervalSince1970))
            return deviceId
        }, close: result.close)
    }

    private func finishPairing(_ info: PairingInfo) throws {
        guard let keys, let data = try? JSONEncoder().encode(info), Keychain.set(data, account: "pairing") else { throw KeyError.unavailable }
        self.info = info; MediaCache.bind(info.pin + "\n" + info.deviceId); client = ApexClient(info: info, keys: keys)
        phase = .ready; locked = false; readOnly = false; connect()
    }

    func unpair() {
        UserDefaults.standard.set(true, forKey: "apex.pendingUnpairWipe")
        lockNow(release: true)
        if Distribution.notifications { UIApplication.shared.unregisterForRemoteNotifications() }
        client?.invalidate(); client = nil; keys = nil; info = nil; lease = nil
        if Keychain.wipeAll() { UserDefaults.standard.removeObject(forKey: "apex.pendingUnpairWipe") }
        Keychain.delete("session"); Cache.wipe(); MediaCache.wipe()
        imageMemory.removeAllObjects(); mediaPreviewMemory.removeAllObjects(); Markdown.clearInlineCache(); MarkdownCache.shared.clear()
        for draft in composerDrafts.values { draft.dictation.cancel(); draft.cancelPhotoImport() }
        draftSaveTask?.cancel(); recentDwellTask?.cancel()
        composerDrafts = [:]; storedDrafts = [:]; consumedDraftRevisions = [:]; retrying = []
        lastPageAt = [:]; bootstrappedEpoch = nil; lastPushSignature = nil; agentChat = nil; fundingTick = [:]
        recentOpened = []; UserDefaults.standard.removeObject(forKey: "apex.recentOpened")
        accounts = []; prefs = nil; followMacLanguage(nil); sessions = []; wallet = nil; projects = nil
        capabilities = RemoteCapabilities(); convs = [:]; recentConversations = []; selected = nil
        pendingStart = nil; restoredDraft = nil; newDraft = NewDraft(); unread = []; pendingOpen = nil
        pageLoads.invalidateAll(); pushConfiguredOnMac = nil; lastOnline = nil; lastUsageRefresh = nil
        quietReconnecting = false; connecting = false; diagLines = []; drawerOpen = false
        drawerTab = "conversations"; showArchived = false; toast = nil; phase = .unpaired
    }

    // MARK: push

    private func registerPushIfAllowed() async {
        guard Distribution.notifications else { return }
        let gen = generation
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard gen == generation, phase == .ready, !locked, canAskFaceID else { return }
        switch status {
        case .authorized, .provisional: UIApplication.shared.registerForRemoteNotifications()
        case .notDetermined: Task { [weak self] in await self?.askNotificationsOnce() }
        default: break
        }
    }

    func askNotificationsOnce() async {
        guard Distribution.notifications else { return }
        let asked = "apex.askedNotifications", gen = generation
        guard phase == .ready, !UserDefaults.standard.bool(forKey: asked) else { return }
        do { try await Task.sleep(nanoseconds: 2_000_000_000) } catch { return }
        guard gen == generation, phase == .ready, !locked, canAskFaceID, visibility == .active, leaseOpening == nil, !takeoff,
              !UserDefaults.standard.bool(forKey: asked) else { return }
        let center = UNUserNotificationCenter.current()
        guard await center.notificationSettings().authorizationStatus == .notDetermined else { return }
        guard gen == generation, phase == .ready, !locked, canAskFaceID, !UserDefaults.standard.bool(forKey: asked),
              UIApplication.activeWindows.allSatisfy({ $0.rootViewController?.presentedViewController == nil }) else { return }
        UserDefaults.standard.set(true, forKey: asked)
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound])) ?? false
        note("notifications asked, granted \(granted)")
        if granted, gen == generation, phase == .ready, !locked { UIApplication.shared.registerForRemoteNotifications() }
    }

    func registerPush(token: Data) async {
        guard Distribution.notifications, let client, let info, phase == .ready, client.info == info else { return }
        let keyData: Data, keyId: String
        switch Keychain.get("push_key", group: Keychain.sharedGroup) {
        case .found(let d) where d.count == 48: keyData = d.prefix(32); keyId = d.suffix(16).base64URL
        case .unavailable: note("push key temporarily unavailable"); return
        default:
            keyData = Data.random(32); let id = Data.random(16); keyId = id.base64URL
            guard Keychain.set(keyData + id, account: "push_key", group: Keychain.sharedGroup, accessibility: .afterFirstUnlockThisDeviceOnly) else { note("push key write failed"); return }
        }
        let device = Data(info.deviceId.utf8)
        switch Keychain.get("device_id", group: Keychain.sharedGroup) {
        case .found(let d) where d == device: break
        case .unavailable: note("push device id temporarily unavailable"); return
        default:
            guard Keychain.set(device, account: "device_id", group: Keychain.sharedGroup, accessibility: .afterFirstUnlockThisDeviceOnly) else { note("push device id write failed"); return }
        }
        let sig = "\(info.deviceId):\(info.host):\(token.hex):\(keyId)"
        if lastPushSignature == sig && pushConfiguredOnMac != nil { return }
        do {
            let r = try await client.request("POST", Wire.target(["push", "register"]), json: ["token": token.hex, "keyId": keyId, "key": keyData.base64URL])
            guard self.client === client, self.info == info, phase == .ready else { return }
            let configured = ApexClient.jsonObject(r.data)?["configured"] as? Bool
            pushConfiguredOnMac = configured; lastPushSignature = sig
            note("push registered, Mac key \(configured.map { $0 ? "present" : "missing" } ?? "unknown")")
        } catch {
            if self.client === client { note("push registration failed: \(describe(error))") }
        }
    }

    var richPreviews: Bool { if case .found(let d) = Keychain.get("previews", group: Keychain.sharedGroup) { return d == Data([1]) }; return false }
    func setRichPreviews(_ enabled: Bool) -> Bool { Keychain.set(Data([enabled ? 1 : 0]), account: "previews", group: Keychain.sharedGroup, accessibility: .afterFirstUnlockThisDeviceOnly) }

    // MARK: connection diagnostics (times and error codes only, never content)

    private static let diagTime: DateFormatter = { let f = DateFormatter(); f.dateFormat = "HH:mm:ss.SSS"; return f }()

    func note(_ line: String) {
        diagLines.append("\(Self.diagTime.string(from: Date())) \(line)")
        if diagLines.count > 300 { diagLines.removeFirst(diagLines.count - 300) }
    }

    private func flushDiagnostics() {
        guard !diagLines.isEmpty, let client else { return }
        let lines = diagLines; diagLines = []
        Task { _ = try? await client.request("POST", Wire.target(["diag"]), json: ["lines": lines]) }
    }

    private func describe(_ error: Error) -> String {
        switch error {
        case ApexError.offline: "offline (\(client?.lastTransportError ?? "?"))"
        case ApexError.server(let status, let code): "server \(status) \(code)"
        case ApexError.epochChanged: "epoch changed"
        case ApexError.invalidResponse: "invalid response"
        case is CancellationError: "cancelled"
        case let u as URLError: "URLError \(u.code.rawValue)"
        default: { let n = error as NSError; return "\(n.domain) \(n.code)" }()
        }
    }

    @discardableResult func sendDiagnostics(_ lines: [String]) async -> Bool {
        guard let client else { return false }
        return (try? await client.request("POST", Wire.target(["diag"]), json: ["lines": lines])) != nil && self.client === client
    }
}

enum Haptics {
    @MainActor private static let lightGen = UIImpactFeedbackGenerator(style: .light)
    @MainActor private static let selectionGen = UISelectionFeedbackGenerator()
    @MainActor private static let notifGen = UINotificationFeedbackGenerator()
    @MainActor static func light() { lightGen.impactOccurred() }
    @MainActor static func selection() { selectionGen.selectionChanged() }
    @MainActor static func success() { notifGen.notificationOccurred(.success) }
    @MainActor static func warning() { notifGen.notificationOccurred(.warning) }
    @MainActor static func error() { notifGen.notificationOccurred(.error) }
}

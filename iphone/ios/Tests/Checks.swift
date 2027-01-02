// Logic checks run on macOS by Tests/run.sh (shared vectors with the Mac's tests).

import Foundation
import AVFoundation

@main
struct Checks {
    static var failures = 0
    static var passed = 0

    static func check(_ ok: Bool, _ name: String) {
        if ok { passed += 1 } else { failures += 1; print("FAIL \(name)") }
    }

    static func decode<T: Decodable>(_ type: T.Type, _ json: String) -> T? {
        try? JSONDecoder().decode(type, from: Data(json.utf8))
    }

    static func wireCheck(_ got: [String: Any], _ expected: NSDictionary, _ name: String) {
        check(NSDictionary(dictionary: got) == expected, name)
    }

    static func checkThrows(_ name: String, _ work: () throws -> Void) {
        do { try work(); check(false, name) } catch { check(true, name) }
    }

    static var checksRoot: URL? {
        ProcessInfo.processInfo.environment["APEX_CHECKS_ROOT"].map { URL(fileURLWithPath: $0) }
    }

    static func makeSummary(_ id: String, category: String = "autre", last: Double = 0, parent: String? = nil,
                            pinned: Bool = false, archived: Bool = false, created: Double? = nil, folder: String = "~/code") -> Summary {
        Summary(id: id, provider: "claude", title: id, folder: folder, accountId: nil, pinned: pinned, archived: archived,
                category: category, lastActivityAt: last, status: "idle", heldElsewhere: false, coordinatorId: parent, createdAt: created)
    }

    static func makeAccount(_ id: String, provider: String = "claude", label: String = "Claude", letter: String = "C",
                            loggedIn: Bool = true, models: [ModelOption] = [], defaultModel: String? = nil,
                            defaultEffort: String? = nil, usage: Usage? = nil) -> Account {
        Account(id: id, provider: provider, label: label, letter: letter, color: "#000000", loggedIn: loggedIn,
                models: models, defaultModel: defaultModel, defaultEffort: defaultEffort, usage: usage, needsAttention: false)
    }

    static func out(_ id: String, _ text: String = "ok", images: Int = 0, _ state: Outgoing.State = .sending, prepared: PreparedMutation? = nil) -> Outgoing {
        Outgoing(id: id, text: text, images: images, state: state, prepared: prepared)
    }

    @MainActor static func main() {
        // Same vector as iphone/mac (computed by Node): both screens show the same code.
        check(Wire.shortAuthString(psk: Data(repeating: 0x11, count: 32), pin: String(repeating: "P", count: 43), pid: String(repeating: "Q", count: 22), bodyHash: String(repeating: "a", count: 64), nMac: String(repeating: "R", count: 22)) == "370711", "SAS matches the Mac")

        let d = Data([0xfb, 0xff, 0x00])
        check(d.base64URL == "-_8A", "base64url encode")
        check(Data(base64URL: "-_8A") == d, "base64url decode")
        for (raw, name) in [("-_8A=", "base64url refuses padding"), ("AB", "base64url refuses non-canonical"), ("a+b", "base64url refuses +")] {
            check(Data(base64URL: raw) == nil, name)
        }

        let funding = #"{"approvalId":"test","expiresAt":2000000000000,"preview":{"requestId":"req","conversationId":"chat","context":"test","network":"Arbitrum","chainId":42161,"asset":"USDC","amount":"10","from":"0x01","to":"0x02","purpose":"test","maxFee":"0.01 ETH","transactionHash":"0xab"}}"#
        let fundingDigest = Data(funding.utf8).sha256.hex
        let fundingEntry = FundingResponse.Entry(display: funding, digest: fundingDigest)
        check(FundingApproval.verified(fundingEntry, conversationId: "chat")?.display.preview.amount == "10", "funding shows the hashed amount")
        check(FundingApproval.verified(fundingEntry, conversationId: "other") == nil, "funding refuses another conversation")
        let changedFunding = FundingResponse.Entry(display: funding.replacingOccurrences(of: #""amount":"10""#, with: #""amount":"100""#), digest: fundingDigest)
        check(FundingApproval.verified(changedFunding, conversationId: "chat") == nil, "funding refuses modified display bytes")

        let targets: [([String], [(String, String)], String, String)] = [
            (["conv", "abc", "item", "h1"], [], "/v1/conv/abc/item/h1", "target path"),
            (["dirs"], [("path", "~/Claude/Mes projets")], "/v1/dirs?path=~/Claude/Mes%20projets", "target query space"),
            (["conv", "a/b"], [], "/v1/conv/a%2Fb", "segment slash encoded"),
            (["dirs"], [("path", "~/a&b=c")], "/v1/dirs?path=~/a%26b%3Dc", "query & = encoded"),
            (["dirs"], [("path", "~/Équipe")], "/v1/dirs?path=~/%C3%89quipe", "query unicode"),
        ]
        for (segs, q, want, name) in targets { check(Wire.target(segs, query: q) == want, name) }

        let pin = Data(repeating: 1, count: 32).base64URL, pid = Data(repeating: 2, count: 16).base64URL, psk = Data(repeating: 3, count: 32).base64URL
        let ok = "apex-pair:1?d=mac.tail0example.ts.net&p=47390&k=\(pin)&i=\(pid)&s=\(psk)"
        check(PairingCode(ok) != nil, "pairing code ok")
        for (bad, name) in [
            (ok.replacingOccurrences(of: "tail0example", with: "evil"), "pairing code other domain"),
            (ok + "&x=1", "pairing code unknown field"),
            (ok + "&d=other.tail0example.ts.net", "pairing code duplicate field"),
            (ok.replacingOccurrences(of: "p=47390", with: "p=80"), "pairing code low port"),
            ("https://example.com", "pairing code url"),
        ] { check(PairingCode(bad) == nil, name) }
        // Shared builds: the recipient's own tailnet, or any Tailscale name when none is configured.
        let friend = ok.replacingOccurrences(of: "mac.tail0example.ts.net", with: "their-mac.tail1a2b3c.ts.net")
        check(PairingCode(friend) == nil && !Distribution.isShared, "pinned build refuses other tailnets")
        check(PairingCode(friend, tailnetSuffix: ".tail1a2b3c.ts.net") != nil, "shared build accepts its recipient's tailnet")
        check(PairingCode(ok, tailnetSuffix: ".tail1a2b3c.ts.net") == nil, "shared build pinned to one tailnet refuses another")
        check(PairingCode(friend, tailnetSuffix: ".ts.net") != nil && PairingCode(ok.replacingOccurrences(of: "mac.tail0example.ts.net", with: "ts.net"), tailnetSuffix: ".ts.net") == nil, "generic shared build needs a real MagicDNS host")
        check(PairingCode(ok.replacingOccurrences(of: "mac.tail0example.ts.net", with: "mac.example.com"), tailnetSuffix: ".ts.net") == nil, "generic shared build refuses non-Tailscale hosts")
        check(Distribution.validSuffix(".Tail1A2B3C.ts.net") == ".tail1a2b3c.ts.net" && Distribution.validSuffix(".ts.net") == ".ts.net", "tailnet suffix normalized")
        check([nil, "", "ts.net", ".example.com", ".-bad.ts.net", "..ts.net", ".a b.ts.net", ".tail/x.ts.net"].allSatisfy { Distribution.validSuffix($0) == nil }, "malformed tailnet suffixes refused")
        check(Distribution.notifications && Distribution.dictationVocabulary.contains("Tailscale"), "default build keeps notifications and dictation words")
        check(Keychain.resolvedAccessGroup(prefix: "ABCDE12345.", base: "com.apex.mobile", bundleId: "com.apex.mobile", isShared: false, group: "ABCDE12345.com.apex.mobile") == "ABCDE12345.com.apex.mobile", "non-shared build always uses explicit keychain group")
        check(Keychain.resolvedAccessGroup(prefix: "", base: "com.apex.mobile", bundleId: "com.apex.mobile.resigned", isShared: false, group: "com.apex.mobile") == "com.apex.mobile", "non-shared build never drops explicit keychain group")
        check(Keychain.resolvedAccessGroup(prefix: "ABCDE12345.", base: "com.apex.mobile", bundleId: "com.apex.mobile", isShared: true, group: "ABCDE12345.com.apex.mobile") == "ABCDE12345.com.apex.mobile", "signed shared build keeps explicit keychain group")
        check(Keychain.resolvedAccessGroup(prefix: "", base: "com.apex.mobile", bundleId: "com.apex.mobile.ABCDE12345", isShared: true, group: "com.apex.mobile") == nil, "re-signed unsigned shared IPA falls back to default private keychain group")
        check(Keychain.resolvedAccessGroup(prefix: "OLDTEAM123.", base: "com.apex.mobile", bundleId: "com.apex.mobile.NEWTEAM456", isShared: true, group: "OLDTEAM123.com.apex.mobile") == nil, "re-signed shared IPA with rewritten bundle ID falls back to default private keychain group")
        check(Keychain.resolvedService(base: "com.apex.mobile", bundleId: "com.apex.mobile.ABCDE12345", isShared: true) == "com.apex.mobile.ABCDE12345", "shared build tracks rewritten bundle ID as service")
        check(Keychain.resolvedService(base: "com.apex.mobile", bundleId: "com.apex.mobile.other", isShared: false) == "com.apex.mobile", "non-shared build keeps configured keychain service")

        let blocks = Markdown.parse("## Résumé\n\n- un\n- deux\n  suite\n\n1. premier\n2. second\n\n```ts\nconst a = 1\n```\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n> cité\n\n---\nTexte **gras** et <script>alert(1)</script>")
        check(blocks.first == .heading(level: 2, text: "Résumé"), "md heading")
        check(blocks.contains(.code(language: "ts", text: "const a = 1")), "md code")
        check(blocks.contains(.table(header: ["A", "B"], alignments: [.leading, .leading], rows: [["1", "2"]])), "md table")
        check(blocks.contains(.quote(blocks: [.paragraph("cité")])), "md quote")
        check(blocks.contains(.rule), "md rule")
        if case .list(false, let items) = blocks[1] { check(items.map(\.text) == ["un", "deux\nsuite"], "md list continuation") } else { check(false, "md list") }
        if case .paragraph(let p) = blocks.last { check(p.contains("<script>"), "md keeps html as text") } else { check(false, "md paragraph") }

        var item = ChatItem(id: "t", kind: "tool", name: "Bash", done: false)
        item.merge(ChatItem(id: "t", result: "ok", done: true))
        check(item.kind == "tool" && item.result == "ok" && item.done == true, "item merge")

        // Optional user message delivery state decodes, displays queued/unconfirmed, and keeps "sent" sticky.
        let legacyUser = decode(ChatItem.self, #"{"id":"u0","kind":"user","text":"old mac"}"#)
        check(legacyUser?.delivery == nil && legacyUser?.deliveryNotice == nil, "delivery: absent field from older Mac decodes as nil")
        var queuedUser = decode(ChatItem.self, #"{"id":"u1","kind":"user","text":"hi","delivery":"queued"}"#)!
        check(queuedUser.deliveryNotice == .queued && !queuedUser.deliveryNotice!.allowsCheck, "delivery: queued shows waiting notice")
        let unconfUser = decode(ChatItem.self, #"{"id":"u2","kind":"user","text":"hi","delivery":"unconfirmed"}"#)!
        check(unconfUser.deliveryNotice == .unconfirmed && unconfUser.deliveryNotice!.allowsCheck, "delivery: unconfirmed shows warning with check action")
        queuedUser.merge(ChatItem(id: "u1", delivery: "sent"))
        check(queuedUser.delivery == "sent" && queuedUser.deliveryNotice == nil, "delivery: sent patch clears waiting notice")
        queuedUser.merge(ChatItem(id: "u1", delivery: "unconfirmed"))
        check(queuedUser.delivery == "sent" && queuedUser.deliveryNotice == nil, "delivery: sent is monotonic and never downgrades on merge")
        check(ChatItem(id: "a1", kind: "text", text: "reply", delivery: "queued").deliveryNotice == nil, "delivery: non-user items ignore delivery notice")

        let ev = decode(EventLine.self, #"{"seq":3,"t":"items","c":"x","items":[{"id":"a","kind":"tool","name":"Bash","input":{"command":"ls","n":2},"h":"hh"}]}"#)
        check(ev?.items?.first?.input?["command"]?.string == "ls", "event decode")
        let limitNull = decode(EventLine.self, #"{"seq":4,"t":"limit","c":"x","limit":null}"#)
        check(limitNull != nil && limitNull?.limit == nil, "limit null clears")

        conversationChecks(); outboxAuditChecks(); deliveredAwayChecks(); draftChoiceChecks(); organizingChecks(); modelNameChecks()
        loadOwnershipChecks(); sidebarChecks(); groupingChecks(); dictationAudioChecks(); drawerPanChecks()
        drawerPresentationChecks(); storageChecks(); mediaChecks(); richViewChecks(); streamReliabilityChecks(); trafficAndLayoutChecks()

        print("\(passed) passed, \(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func mediaChecks() {
        let id = Data(repeating: 1, count: 16).base64URL, bytes = Data("Synthetic document for cache checks".utf8)
        let ref = ConversationMedia(id: id, name: "report.txt", kind: .document, mediaType: "text/plain", size: bytes.count, available: true)
        check(ref.isValid && ref.fileExtension == "txt", "media descriptors use bounded opaque ids and fixed safe extensions")
        let badRefs: [(String, (inout ConversationMedia) -> Void)] = [
            ("media ids cannot become filesystem paths", { $0.id = "../../private" }),
            ("active HTML is not a previewable document type", { $0.mediaType = "text/html" }),
            ("media descriptors cannot carry a Mac path as their name", { $0.name = "/Users/private/report.txt" }),
            ("media kind and MIME type must agree", { $0.kind = .video }),
        ]
        for (name, mutate) in badRefs { var invalid = ref; mutate(&invalid); check(!invalid.isValid, name) }
        check(MediaHints.containsReference("![Image](./preview.png)\n[Video](./clip.mp4)"), "local Markdown image and video references activate inline media discovery")
        check(!MediaHints.containsReference("```\n![Not a preview](./code.png)\n```"), "fenced code does not activate media discovery")
        check(!MediaHints.containsReference("[Remote](https://example.test/photo.png)"), "ordinary external image links do not request a Mac file")
        let n = bytes.count, s = String(n)
        for (count, off, size, type, ok, name) in [
            (n, "0", s, "text/plain", true, "media transfer accepts an exact final chunk"),
            (n - 1, "0", s, "text/plain", false, "a truncated media response cannot be committed"),
            (n, "1", s, "text/plain", false, "media transfer rejects bytes for the wrong offset"),
            (n, "0", "999", "text/plain", false, "media transfer rejects a changed total size"),
            (n, "0", s, "application/json", false, "media transfer rejects an unexpected content type"),
        ] { check(MediaTransfer.acceptsChunk(ref, offset: 0, count: count, offsetHeader: off, sizeHeader: size, typeHeader: type) == ok, name) }
        // Epoch-tagged manifests reject stale Mac epochs online, accept matching epoch, and allow offline viewing.
        let tagged = ConversationMediaManifest(items: [ref], serverEpoch: "ep-1")
        check(tagged.usableItems(forEpoch: "ep-1") == [ref], "manifest matches current Mac epoch")
        check(tagged.usableItems(forEpoch: "ep-2") == nil, "stale-epoch manifest is rejected online after Mac restart")
        check(tagged.usableItems(forEpoch: nil) == [ref] && tagged.usableItems(forEpoch: "") == [ref], "cached manifest stays usable offline when epoch is unknown")
        let legacyJson = (try? JSONEncoder().encode(ConversationMediaManifest(items: [ref]))).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        let legacyDecoded = decode(ConversationMediaManifest.self, legacyJson)
        check(legacyDecoded?.serverEpoch == nil && legacyDecoded?.usableItems(forEpoch: "ep-1") == nil && legacyDecoded?.usableItems(forEpoch: nil) == [ref],
              "untagged legacy manifest decodes cleanly and forces refresh once online")
        guard let root = checksRoot else { check(false, "isolated media storage root"); return }
        MediaCache.testingDirectory = root.appendingPathComponent("media-cache")
        defer { MediaCache.wipe(); MediaCache.testingDirectory = nil }
        MediaCache.bind("synthetic-pairing-a")
        let epoch = MediaCache.epoch
        do {
            try MediaCache.saveManifest([ref], conversation: "c", item: "answer", text: "report", epoch: epoch)
            check(MediaCache.manifest("c", item: "answer", text: "report") == [ref], "media descriptors are available for offline rendering")
            check(MediaCache.manifest("c", item: "answer", text: "different") == nil, "an edited answer does not reuse another text's media manifest")
            let part = try MediaCache.begin("c", ref: ref, epoch: epoch)
            let handle = try FileHandle(forWritingTo: part); try handle.write(contentsOf: bytes); try handle.close()
            let complete = try MediaCache.commit(part, conversation: "c", ref: ref, epoch: epoch)
            check(try Data(contentsOf: complete) == bytes, "a complete protected download commits without loading the entire media into memory")
            check(MediaCache.file("other-conversation", ref) == nil, "offline media files stay conversation-bound")
            let short = try MediaCache.begin("c", ref: ref, epoch: epoch)
            checkThrows("incomplete local media cannot commit") { _ = try MediaCache.commit(short, conversation: "c", ref: ref, epoch: epoch) }
            let late = try MediaCache.begin("c", ref: ref, epoch: epoch)
            try bytes.write(to: late, options: [.completeFileProtection])
            MediaCache.bind("synthetic-pairing-b")
            check(MediaCache.file("c", ref) == nil, "a new pairing cannot read another pairing's cached file")
            checkThrows("late download cannot cross a pairing change") { _ = try MediaCache.commit(late, conversation: "c", ref: ref, epoch: epoch) }
            MediaCache.wipe()
            check(MediaCache.manifest("c", item: "answer", text: "report") == nil, "unpair removes media descriptors and prevents cache resurrection")
        } catch { check(false, "protected media storage: \(error)") }
    }

    @MainActor static func outboxAuditChecks() {
        let repeated = ConversationModel(id: "audit-repeat")
        repeated.enqueue(out("first", "OK")); repeated.enqueue(out("second", "OK"))
        repeated.apply([ChatItem(id: "echo-1", kind: "user", text: "OK")])
        repeated.acknowledge("first"); repeated.acknowledge("second")
        check(repeated.outgoing.map(\.id) == ["second"], "one server echo cannot consume two identical queued messages")
        repeated.apply([ChatItem(id: "echo-2", kind: "user", text: "OK")])
        check(repeated.outgoing.isEmpty, "the second queued message clears only when its own echo arrives")

        let snapshot = ConversationModel(id: "audit-snapshot")
        snapshot.enqueue(out("a", "Same", .accepted)); snapshot.enqueue(out("b", "Same", .accepted))
        let page = Page(items: [ChatItem(id: "same-1", kind: "user", text: "Same")])
        snapshot.replace(with: page)
        let restored = ConversationModel(id: "audit-snapshot")
        restored.restore(CachedConversation(items: snapshot.items, status: snapshot.status, outgoing: snapshot.outgoing))
        restored.replace(with: page)
        check(restored.outgoing.map(\.id) == ["b"], "a refreshed/restored snapshot cannot reuse an echo already assigned to another send")

        let photoA = Data([1, 2, 3]), photoB = Data([4, 5, 6])
        let body = try! JSONSerialization.data(withJSONObject: ["images": [["base64": photoB.base64EncodedString()]]])
        let prepared = PreparedMutation(method: "send", target: "/v1/call/send", body: body, operationId: "photo-b", epoch: "e")
        let photoEcho = { (id: String, data: Data) in ChatItem(id: id, kind: "user", text: "Look", images: 1, attachments: [ImageRef(id: data.sha256.hex, width: 1, height: 1)]) }
        let photos = ConversationModel(id: "audit-photos")
        photos.enqueue(out("photo-b", "Look", images: 1, .sending, prepared: prepared))
        photos.acknowledge("photo-b")
        photos.apply([photoEcho("photo-a-echo", photoA)])
        check(photos.outgoing.count == 1, "same caption and image count do not reconcile the wrong photo")
        photos.apply([photoEcho("photo-b-echo", photoB)])
        check(photos.outgoing.isEmpty, "the exact uploaded photo hash reconciles its accepted send")

        let photoCache = ConversationModel(id: "audit-photo-cache")
        photoCache.enqueue(out("photo-cache", "Look", images: 1, .sending, prepared: prepared))
        photoCache.acknowledge("photo-cache")
        let record = try! JSONDecoder().decode(Outgoing.self, from: JSONEncoder().encode(photoCache.outgoing[0]))
        check(record.prepared == nil && record.imageIds == [photoB.sha256.hex], "accepted photo identity survives cache after the HTTP body has been released")
        let resumed = ConversationModel(id: "audit-photo-cache")
        resumed.restore(CachedConversation(items: [], status: "idle", outgoing: [record]))
        resumed.replace(with: Page(items: [photoEcho("wrong", photoA)]))
        check(resumed.outgoing.count == 1, "a restored photo send cannot match the wrong image in a refreshed page")
        resumed.replace(with: Page(items: [photoEcho("correct", photoB)]))
        check(resumed.outgoing.isEmpty, "a restored photo send reconciles its own content-addressed image")

        // New conversation start where the opening user item already arrived via SSE before start returned.
        let racedStart = ConversationModel(id: "audit-raced-start")
        racedStart.apply([ChatItem(id: "u-first", kind: "user", text: "Hello\nworld")])
        var acceptedStart = out("start-op", "Hello\r\nworld", .accepted)
        acceptedStart.precedingUserIds = []
        racedStart.enqueue(acceptedStart)
        check(racedStart.outgoing.isEmpty, "a new-conversation accepted bubble reconciles an already-arrived opening echo (including CRLF)")

        // Restoring cached items + accepted bubble whose echo is already in items reconciles immediately.
        let cachedRec = ConversationModel(id: "audit-cached-rec")
        var cachedOut = out("c-op", "Sent", .accepted)
        cachedOut.precedingUserIds = []
        cachedRec.restore(CachedConversation(items: [ChatItem(id: "u-sent", kind: "user", text: "Sent")], status: "idle", outgoing: [cachedOut]))
        check(cachedRec.outgoing.isEmpty, "restore reconciles accepted outgoing messages already present in cached items")

        // Unchanged page response still reconciles any matching accepted outgoing bubble.
        let unchangedRec = ConversationModel(id: "audit-unchanged-rec")
        unchangedRec.apply([ChatItem(id: "u-echo", kind: "user", text: "Ping")])
        var accUnchanged = out("u-op", "Ping", .accepted)
        accUnchanged.precedingUserIds = []
        unchangedRec.outgoing.append(accUnchanged)
        unchangedRec.replace(with: Page(unchanged: true, seq: 5, status: "idle", hiddenBefore: nil, draft: nil, approvals: nil, limit: nil, items: nil, cursor: nil), epoch: "e")
        check(unchangedRec.outgoing.isEmpty, "unchanged page response reconciles matching accepted outgoing messages")

        let reordered = ConversationModel(id: "audit-reordered")
        for id in ["one", "two"] { reordered.enqueue(out(id, "Again")) }
        reordered.apply([ChatItem(id: "first-echo", kind: "user", text: "Again")])
        reordered.acknowledge("two")
        check(reordered.outgoing.count == 2, "an out-of-order acknowledgement cannot steal another in-flight operation's echo")
        reordered.acknowledge("one")
        reordered.replace(with: Page(items: [ChatItem(id: "first-echo", kind: "user", text: "Again")]))
        check(reordered.outgoing.map(\.id) == ["two"], "out-of-order acknowledgements retain the other send through a snapshot refresh")
        reordered.apply([ChatItem(id: "second-echo", kind: "user", text: "Again")])
        check(reordered.outgoing.isEmpty, "out-of-order accepted sends clear after two distinct echoes")
    }

    /// Messages the Mac took whose own item slid out of the newest page before the phone saw it (2027-01-01: two bubbles
    /// stayed on "Delivered to the Mac" for two days, their items 2,000 items back in a busy conversation).
    @MainActor static func deliveredAwayChecks() {
        func user(_ id: String, _ text: String, delivery: String? = nil) -> ChatItem { ChatItem(id: id, kind: "user", text: text, delivery: delivery) }
        func tools(_ range: ClosedRange<Int>) -> [ChatItem] { range.map { ChatItem(id: "tool-\($0)", kind: "tool", name: "Bash", done: true) } }
        // What AppStore.fetchFirstPage does with a full page: accepted ids are taken before the request.
        func load(_ m: ConversationModel, _ items: [ChatItem], limit: LimitInfo? = nil, asked accepted: Set<String>? = nil) {
            let accepted = accepted ?? m.acceptedOutgoingIds
            m.replace(with: Page(seq: 1, status: "running", limit: limit, items: items))
            m.settleAccepted(accepted, shownBy: items)
        }
        func sent(_ messages: [(String, String)]) -> ConversationModel {
            let m = ConversationModel(id: "away")
            m.replace(with: Page(seq: 1, status: "running", items: [user("u0", "start")] + tools(1...3)))
            for (id, text) in messages { m.enqueue(out(id, text)); m.acknowledge(id) }
            return m
        }

        let midTurn = sent([("a", "first"), ("b", "second")])
        load(midTurn, [user("u0", "start")] + tools(1...5))
        check(midTurn.outgoing.count == 2, "a page without a later message keeps what was just sent during a turn")
        load(midTurn, [user("u9", "All good?")] + tools(900...905))
        check(midTurn.outgoing.isEmpty, "messages sent during a turn clear once a later message shows and theirs left the newest page")

        let idle = sent([("a", "one more")])
        load(idle, [user("u0", "start"), user("own", "one more", delivery: "queued")])
        check(idle.outgoing.isEmpty && idle.items.last?.deliveryNotice == .queued, "a message the engine has not read yet moves to the thread with its waiting notice")

        // Two days, a compaction (its summary is a user item) and restarts of the app later. An older build may have kept no known ids.
        let before = sent([("a", "first"), ("b", "second")])
        before.outgoing[1].precedingUserIds = nil
        let saved = try! JSONDecoder().decode([Outgoing].self, from: JSONEncoder().encode(before.outgoing))
        let reopened = ConversationModel(id: "away")
        reopened.restore(CachedConversation(items: [user("u7", "yesterday")] + tools(700...710), status: "idle", outgoing: saved))
        check(reopened.outgoing.count == 2, "restarting the app alone proves nothing about a message")
        load(reopened, [])
        check(reopened.outgoing.count == 2, "an empty page while the Mac restarts clears nothing")
        load(reopened, [user("summary", "This session is being continued"), user("u9", "All good?")] + tools(900...905))
        check(reopened.outgoing.isEmpty, "messages stuck by an older build clear at the first page of this one")

        // The newest page holds tools only: the opening message of that turn, read next, is the sent message itself.
        let opener = sent([("a", "go on\u{00a0}please")])
        load(opener, tools(900...960))
        check(opener.outgoing.count == 1, "a page inside a long turn shows no message and clears nothing")
        let older = [user("own", "go on please")] + tools(840...899)
        opener.prepend(Page(items: older)); opener.settleAccepted(["a"], shownBy: older)
        check(opener.outgoing.isEmpty, "the opening message read afterwards settles the send, even when its text differs")

        let twice = sent([("first", "ok"), ("second", "ok")])
        load(twice, [user("u0", "start"), user("ok-1", "ok")])
        check(twice.outgoing.map(\.id) == ["second"], "the same text sent twice: one item clears one bubble")
        load(twice, [user("ok-1", "ok"), user("ok-2", "ok")])
        check(twice.outgoing.isEmpty, "the same text sent twice: the second item clears the second bubble")

        // Nothing received, or not sure: never cleared in silence.
        let lost = sent([("ok-op", "delivered")])
        for (id, state) in [("failed", Outgoing.State.failed), ("unknown", .unknown), ("sending", .sending)] { lost.enqueue(out(id, id, state)) }
        load(lost, [user("u9", "later")], asked: ["ok-op", "failed", "unknown", "sending"])
        check(lost.outgoing.map(\.id) == ["failed", "unknown", "sending"], "a failed, uncertain or unsent message stays when the conversation goes on (Mac offline)")
        let raced = sent([("a", "sent while loading")])
        load(raced, [user("u9", "typed on the Mac")], asked: [])
        check(raced.outgoing.count == 1, "a page asked for before the Mac took the message proves nothing")
        let held = sent([("a", "waits for quota")])
        load(held, [user("u9", "typed on the Mac")], limit: LimitInfo(accountId: "c", message: "Limit reached", resetsAt: nil))
        check(held.outgoing.count == 1, "a message held until the quota reopens stays")
        load(held, [user("u9", "typed on the Mac"), user("own", "waits for quota")])
        check(held.outgoing.isEmpty, "the held message clears once the Mac has sent it")
    }

    static func modelNameChecks() {
        // The list the Claude accounts returned with engine 2.1.321 (2026-11-10), as Apex for Mac projects it.
        let models = [
            ModelOption(value: "default", label: "Default (recommended)", resolvedModel: "claude-opus-5-5", description: "Opus 5.5 · Best for everyday, complex tasks"),
            ModelOption(value: "opus", label: "Opus 5.5", resolvedModel: "claude-opus-5-5"),
            ModelOption(value: "fable", label: "Fable 5.2", resolvedModel: "claude-fable-5-2"),
            ModelOption(value: "sonnet", label: "Sonnet 5.5", resolvedModel: "claude-sonnet-5-5"),
            ModelOption(value: "claude-fable-5-1", label: "Fable 5.1", resolvedModel: "claude-fable-5-1"),
            ModelOption(value: "claude-haiku-4-5-20251001", label: "Haiku 4.5", resolvedModel: "claude-haiku-4-5-20251001"),
            ModelOption(value: "claude-sonnet-5", label: "Sonnet 5", resolvedModel: "claude-sonnet-5")
        ]
        let claude = makeAccount("c", models: models), accountDefault = L("Par défaut du compte", "Account default")
        check(ModelNames.pretty("claude-fable-5-1[1m]") == "Fable 5.1 (1M)" && ModelNames.pretty("claude-haiku-4-5-20251001") == "Haiku 4.5", "model ids read as name and version")
        check(ModelNames.label(models[0], claude: true) == accountDefault + " · Opus 5.5", "the account default names the model behind it")
        check(ModelNames.label(ModelOption(value: "sonnet", label: "Sonnet"), claude: true) == "Sonnet", "an older Mac without versions keeps the engine label")
        check(ModelNames.label(ModelOption(value: "sonnet", label: "Sonnet", resolvedModel: "claude-sonnet-5-5"), claude: true) == "Sonnet 5.5", "an alias shows the version it resolves to")
        check(ModelNames.label("default", account: claude) == L("Défaut", "Default") + " · Opus 5.5", "the composer names the account default's model")
        check(ModelNames.label("claude-opus-5-5", account: claude) == "Opus 5.5", "a model missing from the list is named, never shown as a raw id")
        check(ModelNames.previous(models) == ["claude-fable-5-1", "claude-sonnet-5"], "pinned versions superseded by an alias of their family are previous; without a newer alias (Haiku) they stay current")
        let rows = ModelNames.rows(claude, current: "claude-opus-5-5", globalDefault: "claude-opus-5-5")
        check(rows.main.map(\.label) == ["Opus 5.5", accountDefault + " · Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 4.5"], "the Mac default comes first, its repeating alias is left out, previous versions apart")
        check(rows.main.first?.detail == L("Défaut d’Apex", "Apex default") && rows.previous.map(\.value) == ["claude-fable-5-1", "claude-sonnet-5"], "the Mac default is labelled and previous versions keep their order")
        let codex = makeAccount("x", provider: "codex", label: "Codex", letter: "X", models: [ModelOption(value: "gpt-6.1-sol", label: "GPT-6.1 Sol")])
        check(ModelNames.rows(codex, current: "gpt-6.1-sol", globalDefault: "claude-opus-5-5").main.map(\.label) == ["GPT-6.1 Sol"], "other providers keep their labels and never get the Claude default")
    }

    /// Phone-side organizing follows the Mac's rules (shared/conversationOrder.ts, coordination.ts).
    static func organizingChecks() {
        let a = makeSummary("a", last: 30), b = makeSummary("b", last: 20), c = makeSummary("c", last: 10)
        let ops = makeSummary("ops", category: "operation", last: 25), child = makeSummary("child", last: 5, parent: "a"), pin = makeSummary("pin", last: 40, pinned: true)
        var sessions = [pin, a, ops, b, c, child]
        var prefs: Prefs? = Prefs(defaultAccountId: nil, defaultModel: "default", defaultEffort: "max", defaultMode: "plan", recentFolders: [])

        check(Organizing.zone(y: 2, height: 60) == .before && Organizing.zone(y: 30, height: 60) == .inside && Organizing.zone(y: 55, height: 60) == .after, "a row splits into insert, group and insert zones")
        check(Organizing.zone(y: -1, height: 60) == nil && Organizing.zone(y: 10, height: 0) == nil && Organizing.zone(y: .nan, height: 60) == nil, "a location outside the row or a degenerate row is no drop")

        func plan(_ s: Summary, _ t: Summary, _ z: DropZone, in list: [Summary]? = nil, canPin: Bool = false) -> [OrganizeChange]? {
            let all = list ?? sessions
            return Organizing.plan(s, onto: t, zone: z, tree: ConversationGroups(all.filter { !$0.archived }), sessions: all, prefs: prefs, canPin: canPin)
        }
        check(plan(c, a, .before) == [.move(targetId: "a", before: true)], "between two rows of the same folder: manual order only")
        check(plan(ops, b, .after) == [.folder("autre"), .move(targetId: "b", before: false)], "between rows of another folder: filed there, then placed")
        check(plan(c, a, .inside) == [.group(organizerId: "a")], "onto a row: grouped under it")
        check(plan(a, child, .inside) == nil, "never under one of its own descendants (the Mac refuses cycles)")
        check(plan(child, a, .inside) == nil, "already in that group: nothing to do")
        check(plan(child, a, .after) == [.folder("autre"), .move(targetId: "a", before: false)], "a child dropped beside its organizer leaves the group next to it")
        check(plan(b, child, .after) == [.group(organizerId: "a")], "between grouped rows: joins the group (the Mac keeps no order inside groups)")
        check(plan(a, child, .before) == nil, "an organizer never goes inside its own group")
        check(plan(b, pin, .before) == nil, "pinning stays disabled without conversationManage")
        check(plan(b, pin, .before, canPin: true) == [.pin, .move(targetId: "pin", before: true)], "pinning via drop onto a pinned row works when enabled")
        check(Organizing.pinPlan(b) == [.pin] && Organizing.pinPlan(pin) == nil, "dropping on the Pinned heading pins only unpinned conversations")
        check(plan(b, b, .inside) == nil, "no drop on itself")
        check(plan(makeSummary("old", last: 1, archived: true), a, .before) == nil, "archived and active views never mix")
        // The Mac's raw links count a pinned organizer's own group: S > O (pinned) > T.
        let s = makeSummary("s", last: 9), o = makeSummary("o", last: 8, parent: "s", pinned: true), t = makeSummary("t", last: 7, parent: "o")
        check(plan(s, t, .inside, in: [s, o, t]) == nil && !Organizing.canGroup(s, under: t, sessions: [s, o, t]), "a cycle through a pinned organizer is refused, as on the Mac")
        check(plan(b, o, .before, in: [b, s, o, t]) == nil, "a pinned group member is no reorder target")
        check(Organizing.folderPlan(b, folder: "autre", prefs: prefs) == nil && Organizing.folderPlan(b, folder: "operation", prefs: prefs) == [.folder("operation")], "a folder heading files only what is elsewhere")
        check(Organizing.folderPlan(child, folder: "autre", prefs: prefs) == [.folder("autre")] && Organizing.folderPlan(pin, folder: "autre", prefs: prefs) == [.folder("autre")], "a heading also takes a conversation out of a group or the pins")

        // The Mac's moveConversationOrder: the full section, the moved row at its new place.
        check(Organizing.moved(sessions, orders: [:], id: "a", targetId: "c", before: false, prefs: prefs) == ["active:autre": ["b", "c", "a"]], "manual order is built from the whole folder")
        check(Organizing.moved(sessions, orders: [:], id: "ops", targetId: "c", before: true, prefs: prefs) == nil, "no order across folders")
        let row = { (id: String) in sessions.first { $0.id == id } }
        Organizing.apply(.move(targetId: "c", before: false), to: "a", sessions: &sessions, prefs: &prefs)
        check(prefs?.conversationOrders?["active:autre"] == ["b", "c", "a"], "a move shows at once")
        Organizing.apply(.folder("operation"), to: "child", sessions: &sessions, prefs: &prefs)
        check(row("child")?.category == "operation" && row("child")?.coordinatorId == nil && row("child")?.pinned == false, "filing leaves the group, as on the Mac")
        Organizing.apply(.unread, to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.unread == true, "unread shows at once")
        Organizing.apply(.group(organizerId: "b"), to: "pin", sessions: &sessions, prefs: &prefs)
        check(row("pin")?.coordinatorId == "b" && row("pin")?.pinned == false, "grouping unpins, as on the Mac")
        Organizing.apply(.pin, to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.pinned == true && row("b")?.coordinatorId == nil, "pin shows at once")
        Organizing.apply(.unpin, to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.pinned == false, "unpin shows at once")
        Organizing.apply(.archive, to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.archived == true, "archive shows at once")
        Organizing.apply(.unarchive, to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.archived == false, "unarchive shows at once")
        Organizing.apply(.rename("Campagne X"), to: "b", sessions: &sessions, prefs: &prefs)
        check(row("b")?.title == "Campagne X", "rename shows at once")

        // Wire format: exact fields per action.
        let wires: [([String: Any], NSDictionary, String)] = [
            (OrganizeChange.read.wire, ["action": "read"], "read wire"),
            (OrganizeChange.pin.wire, ["action": "pin"], "pin wire"),
            (OrganizeChange.unpin.wire, ["action": "unpin"], "unpin wire"),
            (OrganizeChange.archive.wire, ["action": "archive"], "archive wire"),
            (OrganizeChange.unarchive.wire, ["action": "unarchive"], "unarchive wire"),
            (OrganizeChange.autoFolder.wire, ["action": "autoFolder"], "autoFolder wire"),
            (OrganizeChange.rename("Titre").wire, ["action": "rename", "title": "Titre"], "rename wire"),
            (OrganizeChange.move(targetId: "t", before: true).wire, ["action": "move", "targetId": "t", "placement": "before"], "move wire"),
            (OrganizeChange.group(organizerId: nil).wire, ["action": "group", "organizerId": NSNull()], "leaving a group sends null"),
            (OrganizeChange.folder("folder:x").wire, ["action": "folder", "folder": "folder:x"], "folder wire"),
            (FolderChange.create(name: "Growth").wire, ["action": "create", "name": "Growth"], "folder create wire"),
            (FolderChange.rename(folderId: "folder:x", name: "Mkt").wire, ["action": "rename", "folderId": "folder:x", "name": "Mkt"], "folder rename wire"),
            (FolderChange.remove(folderId: "folder:x").wire, ["action": "remove", "folderId": "folder:x"], "folder remove wire"),
            (FolderChange.resetOrder(folderId: "marketing", archived: false).wire, ["action": "resetOrder", "folderId": "marketing", "archived": false], "folder resetOrder wire"),
        ]
        for (got, want, name) in wires { wireCheck(got, want, name) }

        // A group keeps the Mac's manual order, unknown members first.
        let groups = ConversationGroups([a, makeSummary("g1", last: 3, parent: "a"), makeSummary("g2", last: 2, parent: "a"), makeSummary("g3", last: 1, parent: "a")], groupOrders: ["a": ["g3", "g1"]])
        check(groups.children["a"]?.map(\.id) == ["g2", "g3", "g1"], "group children follow the saved order")
        check(Organizing.groupOrders(Prefs(defaultAccountId: nil, defaultModel: "d", defaultEffort: "max", defaultMode: "plan", recentFolders: [], conversationOrders: ["active:group:a": ["x"], "archived:group:b": ["y"], "active:autre": ["z"]]), archived: false) == ["a": ["x"]], "group orders are read per view")
        let caps = decode(RemoteCapabilities.self, #"{"conversationMedia":true,"organize":true,"conversationManage":true,"manageFolders":true,"deleteConversation":true}"#)
        check(caps?.organize == true && caps?.conversationManage == true && caps?.manageFolders == true && caps?.deleteConversation == true, "the Mac announces organizing, folder management and delete")
    }

    static func draftChoiceChecks() {
        let claude = makeAccount("claude", models: [ModelOption(value: "opus", label: "Opus", efforts: ["high", "max"], defaultEffort: "high")], defaultModel: "opus", defaultEffort: "max")
        var codex = makeAccount("codex", provider: "codex", label: "Codex", letter: "X", models: [ModelOption(value: "gpt", label: "GPT", efforts: ["low", "medium"], defaultEffort: "medium")], defaultModel: "gpt", defaultEffort: "medium")
        var loggedOut = claude; loggedOut.id = "logged-out"; loggedOut.loggedIn = false
        let prefs = Prefs(defaultAccountId: "logged-out", defaultModel: "default", defaultEffort: "max", defaultMode: "plan", recentFolders: ["~/recent"])
        let keeping = NewDraft(folder: "~/chosen", category: "dev", projectId: "project")
        let fallback = DraftChoices.defaults(accounts: [loggedOut, codex, claude], prefs: prefs, keeping: keeping)
        check(fallback.accountId == "claude" && fallback.model == "default" && fallback.effort == "max", "new drafts skip a disconnected preferred account and retain server-supported Claude aliases")
        check(fallback.folder == "~/chosen" && fallback.category == "dev" && fallback.projectId == "project" && fallback.mode == "plan", "resolving account defaults preserves the draft's explicit folder and filing")
        check(DraftChoices.account([loggedOut, codex, claude], preferred: "codex")?.id == "codex", "a connected preferred Codex account takes priority")
        check(DraftChoices.model(codex, preferred: "default", globalDefault: "default") == "gpt", "Claude aliases are not passed to a Codex account")
        check(DraftChoices.effort(codex, model: "gpt", preferred: "max") == "medium", "an account/model switch replaces an unsupported previous effort")
        check(DraftChoices.effort(claude, model: "opus", preferred: "max") == "max", "a model switch preserves the previous effort when it remains supported")
        let api = makeAccount("api", provider: "abliteration", label: "API", letter: "A", models: [ModelOption(value: "abliterated-model-large-flash", label: "Flash", efforts: ["low", "high", "max"], defaultEffort: "high")], defaultModel: "abliterated-model-large-flash", defaultEffort: "high")
        check(DraftChoices.model(api, preferred: "default", globalDefault: "default") == "abliterated-model-large-flash", "API accounts never inherit native Claude aliases")
        check(DraftChoices.effort(api, model: api.defaultModel, preferred: "xhigh") == "high", "API accounts use their model's supported effort")
        check(api.providerName == "Abliteration · API" && !api.isClaude && !api.isCodex, "API provider identity is not confused with its native harness")
        let carbon = ModelOption(value: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)", efforts: ["medium", "xhigh"], defaultEffort: "xhigh")
        let google = makeAccount("google", provider: "antigravity", label: "Google", letter: "G", models: [carbon], defaultModel: carbon.value, defaultEffort: "xhigh")
        var googlePrefs = prefs; googlePrefs.defaultAccountId = google.id; googlePrefs.antigravityDefaultMode = "default"
        let gemini = DraftChoices.defaults(accounts: [claude, google], prefs: googlePrefs, keeping: keeping)
        check(gemini.accountId == google.id && gemini.model == carbon.value && gemini.effort == "xhigh" && gemini.mode == "default", "a Gemini draft keeps the Google model, effort and permission defaults")
        check(ModelNames.rows(google, current: carbon.value, globalDefault: "opus").main.map(\.label) == [carbon.label] && google.providerName == "Google · Antigravity", "the mobile picker retains the native Gemini label and Google provider")
        check(!Modes.options(supportsAuto: google.supportsAutoMode).contains { $0.value == "auto" }, "Google offers only its supported permission modes")
        codex.models[0].efforts = []
        check(DraftChoices.efforts(codex, model: "gpt").contains("xhigh"), "an empty effort list has the same fallback as the Mac validator")
        let unavailable = DraftChoices.defaults(accounts: [loggedOut], prefs: prefs, keeping: NewDraft())
        check(unavailable.accountId == nil && unavailable.model == nil && unavailable.effort == nil && unavailable.folder == "~/recent", "no logged-in account leaves explicit missing choices instead of a broken send configuration")

        // "Claude · Auto": Claude and Google accounts can be routed by Apex, others are picked directly.
        check(claude.autoRouted && google.autoRouted && !codex.autoRouted && !api.autoRouted, "only Claude and Google offer Auto, as on the Mac")
        var pinned = keeping; pinned.accountRouting = "manual"
        check(DraftChoices.defaults(accounts: [claude], prefs: prefs, keeping: pinned).accountRouting == nil, "resetting the draft's account returns to Apex's Auto default")
        check(decode(NewDraft.self, #"{"accountId":"claude","model":"opus","effort":"high","mode":"plan","folder":"~/x"}"#)?.accountRouting == nil, "a draft saved by an earlier build still decodes")
        check(decode(Summary.self, #"{"id":"r","provider":"claude","title":"t","folder":"~/x","accountId":"claude","accountRouting":"auto","pinned":false,"archived":false,"category":"autre","lastActivityAt":1,"status":"idle","heldElsewhere":false}"#)?.accountRouting == "auto", "the conversation's routing decodes")
        check(decode(RemoteCapabilities.self, #"{"conversationMedia":true,"accountRouting":true}"#)?.accountRouting == true && decode(RemoteCapabilities.self, #"{"conversationMedia":true}"#)?.accountRouting == nil, "Auto is only offered by Macs that announce it")
    }

    static func loadOwnershipChecks() {
        var loads = LoadOwnership()
        let disconnected = loads.begin("conversation")
        loads.invalidateAll()
        let reconnected = loads.begin("conversation")
        check(!loads.owns("conversation", disconnected) && loads.owns("conversation", reconnected), "a pre-reconnect page cannot claim a new load of the same conversation")
        loads.finish("conversation", disconnected)
        check(loads.owns("conversation", reconnected), "completion of an old page cannot clear the new load's ownership")
        let other = loads.begin("other")
        loads.finish("conversation", reconnected)
        check(loads.token("conversation") == nil && loads.owns("other", other), "finishing pagination does not invalidate a different conversation's load")
    }

    static func drawerPresentationChecks() {
        var p = DrawerPresentation()
        check(p.phase == .closed && !p.acceptsInput, "a closed drawer has no active controls")
        let first = p.request(open: true, keyboardVisible: false)!
        check(p.phase == .opening && !p.acceptsInput, "drawer controls stay inactive during opening")
        let close = p.request(open: false, keyboardVisible: false)!
        check(!p.complete(first) && p.phase == .closing && !p.acceptsInput, "stale opening completion cannot enable a closing drawer")
        let reopen = p.request(open: true, keyboardVisible: false)!
        check(!p.complete(close) && p.phase == .opening, "stale close completion cannot hide a reopened drawer")
        check(p.complete(reopen) && p.phase == .open && p.acceptsInput, "only the current completed opening enables controls")
        check(p.request(open: true, keyboardVisible: true) == nil && p.phase == .waitingForKeyboard && !p.acceptsInput, "opening waits for keyboard dismissal before moving")
        let keyboardOpen = p.keyboardHidden()!
        check(p.phase == .opening && !p.acceptsInput, "keyboard dismissal starts the actual opening, not an already interactive menu")
        check(p.complete(keyboardOpen) && p.acceptsInput, "keyboard-gated opening enables input only when settled")
        check(p.request(open: false, keyboardVisible: true) == nil && p.phase == .waitingForKeyboard, "closing also waits for keyboard layout to settle")
        let keyboardClose = p.keyboardHidden()!
        check(p.phase == .closing && p.complete(keyboardClose) && p.phase == .closed, "keyboard-gated closing finishes closed")
        _ = p.request(open: true, keyboardVisible: true)
        let superseded = p.generation, cancel = p.request(open: false, keyboardVisible: false)!
        check(p.keyboardHidden() == nil && !p.complete(superseded) && p.complete(cancel) && p.phase == .closed, "a late keyboard callback cannot reopen a cancelled request")
        let removed = p.request(open: true, keyboardVisible: false)!
        p.cancel()
        check(!p.complete(removed) && p.phase == .closed && !p.acceptsInput, "disappearing/locking invalidates pending drawer completions")
    }

    static func drawerPanChecks() {
        var scroll = DrawerPan()
        scroll.update(open: true, startX: 390, dx: -4, dy: 30, width: 360)
        scroll.update(open: true, startX: 390, dx: -120, dy: 40, width: 360)
        check(scroll.intent == .rejected && scroll.visibleWidth(open: true, width: 360) == 360, "a vertical scroll cannot become a drawer pan halfway through")
        check(scroll.settledOpen(open: true, width: 360, predictedDX: -1000), "ignored scrolling velocity cannot close the drawer on release")
        var tabs = DrawerPan()
        tabs.update(open: true, startX: 180, dx: -80, dy: 0, width: 360)
        check(tabs.intent == .rejected && tabs.visibleWidth(open: true, width: 360) == 360, "dragging a sidebar tab or list row never moves the panel")
        var page = DrawerPan()
        page.update(open: false, startX: 120, dx: 90, dy: 2, width: 360)
        check(!page.tracking && !page.settledOpen(open: false, width: 360, predictedDX: 1000), "horizontal conversation scrolling outside the edge never opens the drawer")
        var open = DrawerPan()
        open.update(open: false, startX: 8, dx: 50, dy: 4, width: 360)
        check(open.tracking && open.visibleWidth(open: false, width: 360) == 50, "intentional edge opening follows the finger")
        check(open.settledOpen(open: false, width: 360, predictedDX: 160), "an accepted edge flick can open the drawer")
        open.update(open: false, startX: 8, dx: 1000, dy: 10, width: 360)
        check(open.visibleWidth(open: false, width: 360) == 360, "drawer opening is clamped, with no horizontal overshoot")
        check(open.visibleWidth(open: true, width: 360) == 360, "a completed opening cannot carry its old drag into the open position")
        var close = DrawerPan()
        close.update(open: true, startX: 390, dx: -60, dy: 3, width: 360)
        check(close.tracking && close.visibleWidth(open: true, width: 360) == 300, "closing from the dimmed area follows the finger")
        check(!close.settledOpen(open: true, width: 360, predictedDX: -160), "an accepted closing flick settles shut")
        check(close.settledOpen(open: true, width: 360, predictedDX: -30), "a short uncommitted closing pan settles back open")
        let cancelled = DrawerPan()
        check(cancelled.visibleWidth(open: true, width: 360) == 360 && cancelled.visibleWidth(open: false, width: 360) == 0, "gesture reset leaves no stale displacement after cancellation")
        var tiny = DrawerPan()
        tiny.update(open: false, startX: 8, dx: 7, dy: 1, width: 360)
        check(!tiny.tracking && tiny.visibleWidth(open: false, width: 360) == 0, "small finger drift does not move the drawer")
        check(cancelled.visibleWidth(open: true, width: 0) == 0 && cancelled.settledOpen(open: true, width: 0, predictedDX: -100), "transient zero geometry is finite and cannot change navigation")
    }

    static func dictationAudioChecks() {
        #if APEX_LOGIC_TESTS
        guard let root = checksRoot else { return }
        do {
            let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2400)!
            buffer.frameLength = 2400
            for i in 0..<2400 { buffer.floatChannelData![0][i] = 0.2 * sin(Float(i) * 2 * .pi * 440 / 24_000) }
            let recording = try DictationAudio(format: format, directory: root), other = try DictationAudio(format: format, directory: root)
            check(recording.url != other.url, "dictation recovery recordings never share a filename")
            other.append(buffer); other.cancel()
            check(!FileManager.default.fileExists(atPath: other.url.path), "cancel removes only that dictation's protected recovery file")
            for _ in 0..<10 { recording.append(buffer) }
            check(recording.frameCount == 24_000, "audio recovery keeps the entire capture independently of recognition results")
            let data = recording.finish()
            check(data != nil && !FileManager.default.fileExists(atPath: recording.url.path), "finishing flushes AAC to memory and deletes its temporary file")
            if let data {
                let output = root.appendingPathComponent("dictation-recovered.m4a")
                defer { try? FileManager.default.removeItem(at: output) }
                try data.write(to: output)
                let decoded = try AVAudioFile(forReading: output)
                check(abs(Double(decoded.length) / decoded.processingFormat.sampleRate - 1) < 0.1, "recovery M4A has finalized metadata and the original duration")
                let samples = AVAudioPCMBuffer(pcmFormat: decoded.processingFormat, frameCapacity: AVAudioFrameCount(decoded.length))!
                try decoded.read(into: samples)
                let signal = samples.floatChannelData.map { ch in (0..<Int(samples.frameLength)).contains { abs(ch[0][$0]) > 0.05 } } ?? false
                check(signal, "recovery AAC decodes to audible signal, not a blank header or silence")
            }
            recording.append(buffer)
            check(recording.finish() == nil && !FileManager.default.fileExists(atPath: recording.url.path), "late audio callbacks cannot recreate a finished recovery file")
            let empty = try DictationAudio(format: format, directory: root)
            check(empty.finish() == nil && !FileManager.default.fileExists(atPath: empty.url.path), "no captured frames are not mistaken for a usable recovery recording")
            let intFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: false)!
            let intBuffer = AVAudioPCMBuffer(pcmFormat: intFormat, frameCapacity: 1600)!
            intBuffer.frameLength = 1600
            for i in 0..<1600 { intBuffer.int16ChannelData![0][i] = Int16(6000 * sin(Double(i) * 2 * .pi * 440 / 16_000)) }
            let integerRecording = try DictationAudio(format: intFormat, directory: root)
            integerRecording.append(intBuffer)
            check(integerRecording.finish() != nil, "recovery supports analyzer integer PCM as well as float PCM")
        } catch { check(false, "dictation recovery audio: \(error)") }
        #endif
    }

    static func groupingChecks() {
        var root = makeSummary("organizer", last: 1, created: 0); root.pinned = true
        let child = makeSummary("worker", last: 50, parent: root.id, created: 1)
        let second = makeSummary("second", last: 10, parent: root.id, created: 2)
        var grandchild = makeSummary("deep match", last: 100, parent: child.id, created: 3); grandchild.status = "waiting"
        let tree = ConversationGroups([root, second, grandchild, child])
        check(tree.roots.map(\.id) == [root.id] && tree.roots[0].lastActivityAt == 100, "group has one pinned root, sorted by its latest descendant")
        check(tree.members(of: root.id).count == 3, "group counts nested descendants once")
        let folded = tree.entries(tree.roots, expanded: [:], defaults: [], selected: nil, query: "")
        check(folded.count == 1 && folded[0].members.contains { $0.navigationActivity.attention }, "folded organizer retains a waiting child's attention")
        check(tree.entries(tree.roots, expanded: [root.id: true], defaults: [], selected: nil, query: "").map(\.id) == [root.id, child.id, second.id], "children appear once, in creation order, not at the top level")
        let search = tree.entries(tree.roots, expanded: [root.id: false], defaults: [], selected: nil, query: "DEEP")
        check(search.map(\.id) == [root.id, child.id, grandchild.id] && search.map(\.depth) == [0, 1, 2], "search reveals a matching grandchild with its ancestors only")
        check(tree.entries(tree.roots, expanded: [:], defaults: [], selected: grandchild.id, query: "").map(\.id) == [root.id, child.id, grandchild.id, second.id], "opening a nested conversation reveals its ancestors")
        check(tree.entries(tree.roots, expanded: [:], defaults: [], selected: grandchild.id, query: "", closed: [root.id]).count == 1, "manual folding does not immediately reopen the selected group")
        check(tree.entries(tree.roots, expanded: [:], defaults: [root.id], selected: nil, query: "").count == 3, "Mac expansion is the initial state")
        var pinFirst = tree.roots + [child, second]
        if let i = pinFirst.firstIndex(where: { $0.id == second.id }) { pinFirst[i].pinnedInFolder = true }
        check(ConversationGroups(pinFirst).children[root.id]?.map(\.id) == [second.id, child.id], "a conversation pinned in its group comes first")
        check(Ordering.folderPinnedFirst(pinFirst).first?.id == second.id && Ordering.folderPinnedFirst(tree.roots) == tree.roots, "a conversation pinned in its folder comes first, the rest keeps its order")
        var pinPrefs: Prefs?
        Organizing.apply(.unpinInFolder, to: second.id, sessions: &pinFirst, prefs: &pinPrefs)
        check(pinFirst.allSatisfy { $0.pinnedInFolder != true }, "unpinning from the group shows at once")
        Organizing.apply(.pinInFolder, to: second.id, sessions: &pinFirst, prefs: &pinPrefs); Organizing.apply(.pin, to: second.id, sessions: &pinFirst, prefs: &pinPrefs)
        check(pinFirst.contains { $0.id == second.id && $0.pinned && $0.pinnedInFolder != true }, "a global pin replaces the folder pin, as on the Mac")
        check((OrganizeChange.pinInFolder.wire["action"] as? String) == "pinInFolder", "folder pins use the Mac's action name")
        check(tree.entries(tree.roots, expanded: [:], defaults: [], selected: nil, query: "DEEP", closedInSearch: [root.id]).map(\.id) == [root.id], "a group folded by hand in search results stays folded")
        check(tree.entries(tree.roots, expanded: [root.id: false], defaults: [root.id], selected: nil, query: "").count == 1, "phone expansion choice overrides the Mac default")
        check(tree.entries(tree.roots, expanded: [root.id: false], defaults: [root.id], selected: grandchild.id, query: "").count == 1, "opening the drawer does not override a saved fold just because its child is selected")
        var pinnedChild = child; pinnedChild.pinned = true
        check(ConversationGroups([root, pinnedChild]).roots.count == 2, "individually pinned child remains top level")
        var archivedChild = child; archivedChild.archived = true
        check(ConversationGroups([root, archivedChild]).roots.count == 2, "archive boundaries never hide a child")
        check(ConversationGroups([child]).roots.map(\.id) == [child.id], "missing parent or separate project leaves its child visible")
        let cycle = ConversationGroups([makeSummary("a", parent: "b"), makeSummary("b", parent: "a"), makeSummary("self", parent: "self")])
        check(cycle.roots.count == 3 && cycle.nested.isEmpty, "cycles and self links cannot hide conversations")
        let old = makeSummary("old")
        check(ConversationGroups([old]).roots.count == 1 && old.navigationActivity.kind == "idle", "older Mac summaries work without orchestration metadata")
        var background = old
        background.activity = NavigationActivity(kind: "background", running: true, attention: false, background: 2, queued: 0, unconfirmed: 0)
        check(background.navigationActivity.running && background.navigationActivity.background == 2, "idle foreground does not imply reported background work finished")
        background.status = "waiting"
        check(background.navigationActivity.kind == "waiting" && background.navigationActivity.attention, "live waiting status overrides an older activity snapshot")
        let decoded = decode(Summary.self, #"{"id":"w","provider":"claude","title":"Worker","folder":"~/x","accountId":null,"pinned":false,"archived":false,"category":"autre","lastActivityAt":1,"status":"idle","heldElsewhere":false,"coordinatorId":"p","createdAt":2,"activity":{"kind":"background","running":true,"attention":false,"background":1,"queued":0,"unconfirmed":0}}"#)
        check(decoded?.coordinatorId == "p" && decoded?.activity?.background == 1 && decoded?.createdAt == 2, "new Mac orchestration metadata decodes")
        if var finished = decoded {
            let hour = Summary.recentlyFinishedWindow, now = 10 * hour
            finished.activity = nil; finished.status = "idle"; finished.lastActivityAt = now - 5 * 60_000
            check(finished.finishedRecently(now: now), "Activity keeps a conversation that finished 5 min ago")
            finished.lastActivityAt = now + 2000
            check(finished.finishedRecently(now: now), "Activity keeps a turn that ended after the clock was read")
            finished.lastActivityAt = now - hour
            check(!finished.finishedRecently(now: now), "Activity drops a conversation idle for an hour")
            finished.lastActivityAt = now - 1000; finished.status = "running"
            check(!finished.finishedRecently(now: now), "a running conversation stays under In progress")
            finished.status = "error"
            check(!finished.finishedRecently(now: now), "an error stays under Review")
            finished.status = "idle"; finished.heldElsewhere = true
            check(!finished.finishedRecently(now: now), "a conversation open elsewhere stays under Open elsewhere")
        } else { check(false, "orchestration summary decodes for the finished checks") }
    }

    @MainActor static func storageChecks() {
        #if APEX_LOGIC_TESTS
        guard let base = checksRoot else { check(false, "isolated storage root available"); return }
        let root = base.appendingPathComponent("cache")
        Cache.testingDirectory = root
        defer { Cache.wipe(); Cache.testingDirectory = nil }
        do {
            let body = Data(repeating: 0x42, count: 4096)
            try Cache.saveBody("old", body)
            let oldRevision = Cache.revision
            try Cache.saveBody("new", body)
            Cache.maintain(revision: oldRevision, alive: [], protect: [], bodies: ["old"])
            check(Cache.loadBody("new") == body, "stale background maintenance cannot delete a new frozen request")
            var o = out("new", "hello", .unknown, prepared: PreparedMutation(method: "send", target: "/v1/call/send", body: body, operationId: "new", epoch: "e"))
            o.precedingUserIds = ["earlier"]; o.echoedItemId = "echo"
            try Cache.saveConversationStrict("c", CachedConversation(items: [], status: "idle", outgoing: [o]))
            let restored = Cache.loadConversation("c")?.outgoing.first
            check(restored?.prepared?.body == body && restored?.precedingUserIds == ["earlier"] && restored?.echoedItemId == "echo", "pending operation reloads exact bytes and its reconciliation baseline")
            let beforeWipe = Cache.wipeEpoch
            Cache.wipe()
            Cache.saveImage(String(repeating: "a", count: 64), body, expectedEpoch: beforeWipe)
            check(Cache.loadImage(String(repeating: "a", count: 64)) == nil, "late image write cannot restore content after a wipe")
            let blocker = base.appendingPathComponent("not-a-directory")
            try Data([1]).write(to: blocker)
            Cache.testingDirectory = blocker
            checkThrows("journal write failure propagates before dispatch") { try Cache.saveConversationStrict("no-space", CachedConversation(items: [], status: "idle", outgoing: [])) }
            Cache.testingDirectory = root
        } catch { check(false, "storage checks: \(error)") }
        #endif
    }

    /// Outgoing state machine (no file is touched: prepared stays nil, encode only).
    @MainActor static func conversationChecks() {
        func user(_ id: String, _ text: String) -> ChatItem { ChatItem(id: id, kind: "user", text: text) }
        func page(_ items: [ChatItem]) -> Page { Page(seq: 1, status: "idle", hiddenBefore: nil, draft: nil, approvals: nil, limit: nil, items: items, cursor: nil) }

        let m = ConversationModel(id: "c")
        m.replace(with: page([user("u0", "ok")]))
        m.outgoing = [out("a", "ok", .failed), out("b", "ok", .unknown), out("c", "ok", .accepted), out("d", "ok", .sending)]
        m.apply([user("u0", "ok")])
        check(m.outgoing.count == 4, "update of a known item echoes nothing")
        m.apply([user("u1", "ok")])
        check(m.outgoing.map(\.id) == ["a", "b", "d"], "new user item echoes the oldest accepted or sending bubble only")
        m.apply([user("u2", " ok\n")])
        check(m.outgoing.first(where: { $0.id == "d" })?.echoedItemId == "u2", "a sending echo is recorded but kept until HTTP confirms")
        m.acknowledge("d")
        check(m.outgoing.map(\.id) == ["a", "b"], "HTTP acceptance reconciles the recorded echo")
        m.apply([user("u3", "ok")])
        check(m.outgoing.map(\.id) == ["a", "b"], "failed and unknown bubbles are never echoed away")

        m.outgoing += [out("e", "/compact", .accepted), out("f", "x", .sending)]
        m.replace(with: page([user("u0", "ok"), user("u0", "ok"), user("u9", "z")]))
        check(m.items.map(\.id) == ["u0", "u9"], "duplicate ids in a page are merged, not a crash")
        check(m.outgoing.map(\.id) == ["a", "b", "e", "f"], "a page cannot erase an accepted queued message not in its transcript")
        m.prepend(page([user("p1", "old"), user("u9", "z")]))
        check(m.items.map(\.id) == ["p1", "u0", "u9"], "prepend skips known ids")

        // Newest page first, start of a long turn afterwards (notification opens).
        func tool(_ id: String) -> ChatItem { ChatItem(id: id, kind: "tool", name: "Bash", done: true) }
        let turn = ConversationModel(id: "turn")
        turn.replace(with: page([tool("t1"), tool("t2")]))
        check(!turn.hasTurnStart(atOrBefore: "t1"), "a newest page inside a long turn lacks its opening message")
        check(turn.hasTurnStart(atOrBefore: "unknown"), "an unknown item never triggers a backfill")
        turn.prepend(page([user("u1", "go"), tool("t0")]))
        check(turn.items.map(\.id) == ["u1", "t0", "t1", "t2"] && turn.hasTurnStart(atOrBefore: "t1"), "the prepended opening message completes the turn")
        let cachedTurn = ConversationModel(id: "cached-turn")
        cachedTurn.restore(CachedConversation(items: [user("cu", "go"), tool("c1"), tool("c2")], status: "idle", outgoing: []))
        cachedTurn.replace(with: page([tool("c2"), tool("c3")]))
        check(cachedTurn.items.map(\.id) == ["cu", "c1", "c2", "c3"] && cachedTurn.hasTurnStart(atOrBefore: "c2"), "a cached opening message spares the backfill")
        let staleTurn = ConversationModel(id: "stale-turn")
        staleTurn.restore(CachedConversation(items: [tool("s0"), tool("s1")], status: "idle", outgoing: []))
        staleTurn.replace(with: page([tool("s1"), tool("s2")]))
        check(!staleTurn.hasTurnStart(atOrBefore: "s1"), "a cached prefix without the opening message still needs the backfill")

        // Reader scroll: never left past the end of a conversation that shrank.
        let atEnd = ReadingScroll.overshoot(offsetY: 2_000 + 90 - 900, contentHeight: 2_000, containerHeight: 900, insetTop: 60, insetBottom: 90)
        check(atEnd == 0, "the furthest valid offset has no overshoot")
        let shrunk = ReadingScroll.overshoot(offsetY: 1_190, contentHeight: 1_400, containerHeight: 900, insetTop: 60, insetBottom: 90)
        check(shrunk == 600 && ReadingScroll.shouldRecover(overshoot: shrunk, idle: true), "a turn folding by 600 pt under the reader is recovered")
        check(!ReadingScroll.shouldRecover(overshoot: shrunk, idle: false), "no recovery while the finger or a fling is moving")
        check(!ReadingScroll.shouldRecover(overshoot: 12, idle: true), "a small bounce is left alone")
        let short = ReadingScroll.overshoot(offsetY: -60, contentHeight: 300, containerHeight: 900, insetTop: 60, insetBottom: 90)
        check(short == 0, "a conversation shorter than the screen is not past its end")
        check(ReadingScroll.shouldStayPinned(wasAtBottom: true, isAtBottom: false, userScrolling: false), "content growing under a pinned reader keeps following")
        check(!ReadingScroll.shouldStayPinned(wasAtBottom: true, isAtBottom: false, userScrolling: true), "a reader scrolling up is let go")
        check(!ReadingScroll.shouldStayPinned(wasAtBottom: false, isAtBottom: false, userScrolling: false), "a reader higher up is never pulled down")
        let turnIds = (1...50).map { "t\($0)" }
        check(TurnWindow.start(turnIds, anchor: nil) == 38 && TurnWindow.start(["a", "b"], anchor: nil) == 0 && TurnWindow.start([], anchor: "x") == 0, "the newest turns are drawn first")
        check(TurnWindow.start(["new"] + turnIds, anchor: "t39") == 39, "older turns arriving above do not move the drawn window")
        check(TurnWindow.revealing(turnIds, anchor: nil) == "t27" && TurnWindow.revealing(turnIds, anchor: "t5") == "t1" && TurnWindow.revealing(turnIds, anchor: "t1") == nil, "earlier turns are drawn a page at a time, down to the first")
        check(TurnWindow.including("t10", turnIds, anchor: nil) == "t8" && TurnWindow.including("t45", turnIds, anchor: nil) == nil, "a match higher up is drawn before scrolling to it")
        check(TurnWindow.settled(turnIds, anchor: "t1", following: true) == "t39" && TurnWindow.settled(turnIds, anchor: "t1", following: false) == "t1" && TurnWindow.settled([], anchor: nil, following: true) == nil, "old turns are let go only while following the latest")

        let restored = ConversationModel(id: "restored")
        restored.restore(CachedConversation(items: [user("cached", "hello")], status: "idle", outgoing: []))
        restored.apply([user("cached", "updated")])
        check(restored.loaded && restored.items.count == 1 && restored.items[0].text == "updated", "cache restoration builds the patch index and accepts live updates")
        restored.enqueue(out("fresh", "updated", .accepted))
        restored.replace(with: page([user("cached", "updated")]))
        check(restored.outgoing.count == 1, "an older identical prompt is not the new operation's echo")
        restored.apply([user("new-echo", "updated")])
        check(restored.outgoing.isEmpty, "the newly appended identical prompt reconciles once")
        restored.prepend(page([user("older", "first")]))
        restored.replace(with: page([user("cached", "updated"), user("new-echo", "updated"), user("latest", "last")]))
        check(restored.items.map(\.id) == ["older", "cached", "new-echo", "latest"], "refresh with new messages preserves older loaded pages")
        restored.replace(with: page([]))
        check(restored.items.count == 4, "transient empty snapshot after Mac restart does not blank cached history")
        let unanswered = ConversationModel(id: "queued")
        unanswered.restore(CachedConversation(items: [], status: "running", outgoing: []))
        unanswered.enqueue(out("queue-op", "next", .accepted))
        unanswered.replace(with: page([]))
        check(unanswered.outgoing.count == 1, "acknowledged queued prompt stays visible before the transcript contains it")

        let raced = ConversationModel(id: "raced")
        raced.bufferedEvents = [
            #"{"seq":9,"t":"items","c":"raced","items":[{"id":"outdated","kind":"text","text":"old"}]}"#,
            #"{"t":"draft","c":"raced","text":"old draft"}"#,
            #"{"seq":11,"t":"items","c":"raced","items":[{"id":"answer","kind":"text","text":"complete","phase":"final"}]}"#,
            #"{"seq":12,"t":"turn-done","c":"raced","isError":false}"#
        ].map { decode(EventLine.self, $0)! }
        raced.replace(with: Page(seq: 10, status: "running", draft: Draft(text: "partial", thinking: true), items: [user("question", "hello")]))
        let replay = raced.takeBufferedEvents(after: 10)
        for ev in replay { raced.applyEvent(ev) }
        check(replay.count == 2 && raced.items.map(\.id) == ["question", "answer"], "page replay keeps the final answer and excludes pre-snapshot/unsequenced events")
        check(raced.draft == nil && !raced.isWorking && raced.turns[0].messages.first?.text == "complete", "completion during loading clears the stale draft and reveals the answer")

        // After a newer page loads (seq 105), replayed delta stream events (seq <= 105 in the same epoch) must not overwrite it.
        let deltaRaced = ConversationModel(id: "delta-raced")
        deltaRaced.replace(with: Page(seq: 105, status: "idle", draft: nil, approvals: [], limit: nil, items: [user("u1", "hi"), ChatItem(id: "a1", kind: "text", text: "final", phase: "final")]), epoch: "ep1")
        let staleEvents = [
            #"{"seq":101,"t":"status","c":"delta-raced","status":"running"}"#,
            #"{"seq":102,"t":"items","c":"delta-raced","items":[{"id":"a1","kind":"text","text":"stale partial","phase":"progress"}]}"#,
            #"{"seq":103,"t":"permission","c":"delta-raced","approval":{"approvalId":"ap1","provider":"claude","toolName":"Bash","inputPreview":"ls","sensitive":false}}"#,
            #"{"seq":104,"t":"limit","c":"delta-raced","limit":{"accountId":"acc","message":"old limit"}}"#,
            #"{"seq":105,"t":"turn-done","c":"delta-raced","isError":true}"#
        ].map { decode(EventLine.self, $0)! }
        var staleApplied = 0
        for ev in staleEvents where deltaRaced.applyLiveEvent(ev, epoch: "ep1") { staleApplied += 1 }
        check(staleApplied == 0 && deltaRaced.status == "idle" && deltaRaced.approvals.isEmpty && deltaRaced.limit == nil && deltaRaced.items.last?.text == "final",
              "stale replayed stream events (seq <= syncedSeq in same epoch) do not overwrite newer page state")
        let freshEv = decode(EventLine.self, #"{"seq":106,"t":"status","c":"delta-raced","status":"running"}"#)!
        check(deltaRaced.applyLiveEvent(freshEv, epoch: "ep1") && deltaRaced.status == "running",
              "newer stream events (seq > syncedSeq) still apply")
        let newEpochEv = decode(EventLine.self, #"{"seq":1,"t":"status","c":"delta-raced","status":"idle"}"#)!
        check(deltaRaced.applyLiveEvent(newEpochEv, epoch: "ep2") && deltaRaced.status == "idle",
              "events from a new epoch are not blocked by old syncedSeq")
        let coldModel = ConversationModel(id: "delta-cold")
        let coldEv = decode(EventLine.self, #"{"seq":5,"t":"status","c":"delta-cold","status":"running"}"#)!
        check(coldModel.applyLiveEvent(coldEv, epoch: "ep1") && coldModel.status == "running",
              "cold model without syncedSeq accepts sequenced events")

        // Watched live events advance syncedSeq; unwatched do not; unchanged page clears stale draft.
        let watched = ConversationModel(id: "watched")
        watched.replace(with: Page(seq: 20, status: "running", draft: Draft(text: "typing...", thinking: true), approvals: [], limit: nil, items: [user("u1", "hi")]), epoch: "ep1")
        let liveItem = decode(EventLine.self, #"{"seq":21,"t":"items","c":"watched","items":[{"id":"a1","kind":"text","text":"done","phase":"final"}]}"#)!
        check(watched.applyLiveEvent(liveItem, epoch: "ep1", watching: true) && watched.syncedSeq == 21,
              "watched live event advances syncedSeq in same epoch")
        let unwatchedDone = decode(EventLine.self, #"{"seq":22,"t":"turn-done","c":"watched","isError":false}"#)!
        check(watched.applyLiveEvent(unwatchedDone, epoch: "ep1", watching: false) && watched.syncedSeq == 21,
              "unwatched event does not advance syncedSeq")
        let link = UUID(), relink = UUID()
        var coverage = LiveCoverage()
        check(!coverage.covers("c1", connection: link) && !coverage.covers("c1", connection: nil), "nothing is covered before a page")
        coverage.begin("c1", connection: link)
        check(coverage.covers("c1", connection: link) && !coverage.covers("c2", connection: link), "only the conversation of the page is covered")
        check(!coverage.covers("c1", connection: relink) && !coverage.covers("c1", connection: nil), "a page read before a reconnection covers nothing after it")
        coverage.end()
        check(!coverage.covers("c1", connection: link), "leaving the conversation or a missed presence ends it")
        coverage.begin("c1", connection: nil)
        check(!coverage.covers("c1", connection: nil), "a page read without a connection covers nothing")
        watched.draft = "stale draft"; watched.thinking = true
        watched.replace(with: Page(unchanged: true, seq: 22, status: "idle", draft: nil, approvals: [], limit: nil, items: nil), epoch: "ep1")
        check(watched.draft == nil && !watched.thinking && watched.syncedSeq == 22,
              "unchanged page clears stale draft and thinking when draft is absent")
        watched.replace(with: Page(unchanged: true, seq: 23, status: "running", draft: Draft(text: "fresh", thinking: true), approvals: [], limit: nil, items: nil), epoch: "ep1")
        check(watched.draft == "fresh" && watched.thinking && watched.syncedSeq == 23,
              "unchanged page keeps a live draft when present")

        let prepared = PreparedMutation(method: "POST", target: "/v1/conv/c/send", body: Data(repeating: 7, count: 1000), operationId: "op", epoch: "e1")
        let json = (try? JSONEncoder().encode(out("op", "t", images: 1, .unknown, prepared: prepared))).flatMap { String(data: $0, encoding: .utf8) } ?? ""
        check(json.contains("\"operationId\":\"op\"") && json.contains("\"body\":\"\"") && !json.contains("BwcH"), "cached record never embeds the frozen body")

        // Error classes decide between "refused, safe to resend", "no answer, same bytes" and "check first".
        check(ApexError.server(403, "lease").refusedBeforeRunning && !ApexError.server(403, "lease").noAnswer, "lease refusal is definite")
        check(ApexError.server(409, "held").refusedBeforeRunning, "held is definite")
        check(!ApexError.server(500, "failed").refusedBeforeRunning && !ApexError.server(500, "failed").noAnswer, "failed while running is neither")
        check(!ApexError.server(502, "whatever").refusedBeforeRunning, "unknown code is not a refusal")
        check(ApexError.offline.noAnswer && ApexError.epochChanged.noAnswer && ApexError.server(503, "busy").noAnswer && ApexError.server(409, "in_progress").noAnswer, "no-answer classes")
        check(ApexError.server(409, "held").refusedOnResend && !ApexError.server(401, "unauthorized").refusedOnResend && !ApexError.unpaired.refusedOnResend && !ApexError.server(429, "rate_limited").refusedOnResend, "resend: state refusals before lookup prove nothing")
        var flagged = out("m", "t", .unknown); flagged.macError = true
        let back = (try? JSONEncoder().encode(flagged)).flatMap { try? JSONDecoder().decode(Outgoing.self, from: $0) }
        check(back?.macError == true && back?.state == .unknown, "macError survives the cache")

        let pairing = PairingInfo(host: "mac.tail0example.ts.net", port: 47390, pin: "pin-a", deviceId: "device-a", pairedAt: 0)
        let ticket = ResumeTicket(awayAt: 1_000, boot: 123, deviceId: "device-a", pin: "pin-a", readOnly: false, leaseId: "lease", openedAt: 100, usedAt: 500)
        check(ticket.permitsResume(now: 1_001, boot: 123, pairing: pairing), "recent session resumes on the same boot and pairing")
        check(!ticket.permitsResume(now: 1_000 + ResumeTicket.maximumAway, boot: 123, pairing: pairing), "resume expires at fifteen minutes, not after")
        check(!ticket.permitsResume(now: 999, boot: 123, pairing: pairing) && !ticket.permitsResume(now: 1_001, boot: 456, pairing: pairing), "clock reversal and reboot refuse a resume")
        var otherPairing = pairing; otherPairing.deviceId = "device-b"
        check(!ticket.permitsResume(now: 1_001, boot: 123, pairing: otherPairing), "an old pairing cannot reopen a new pairing's session")
        check(!ResumeTicket.leaseIsFresh(now: 50, opened: 100, used: 500), "future lease timestamps are refused")
        check(!ResumeTicket.leaseIsFresh(now: 59 * 60 * 1_000_000_000, opened: 0, used: 0), "idle lease deadline is monotonic")

        // The system Face ID sheet leaves UIKit inactive while it dismisses. Consume only that
        // already approved signature during this transition; actual dispatch always waits for active.
        check(AuthorizationGate.permitsSigning(visibility: .inactive, protectedData: true, unlocked: true, sameOwner: true, cancelled: false, authenticatedSignature: true), "successful Face ID can be consumed during foreground-inactive transition")
        check(!AuthorizationGate.permitsSigning(visibility: .inactive, protectedData: true, unlocked: true, sameOwner: true, cancelled: false, authenticatedSignature: false), "ordinary command signing cannot use inactive state")
        check(!AuthorizationGate.permitsDispatch(visibility: .inactive, protectedData: true, unlocked: true, sameOwner: true, cancelled: false), "no command dispatch before active returns")
        check(AuthorizationGate.permitsDispatch(visibility: .active, protectedData: true, unlocked: true, sameOwner: true, cancelled: false), "dispatch allowed once active, unlocked and current")
        for visibility in [AppVisibility.active, .inactive, .background] {
            check(!AuthorizationGate.permitsSigning(visibility: visibility, protectedData: false, unlocked: true, sameOwner: true, cancelled: false, authenticatedSignature: true), "protected data required in every biometric transition")
            check(!AuthorizationGate.permitsSigning(visibility: visibility, protectedData: true, unlocked: true, sameOwner: false, cancelled: false, authenticatedSignature: true), "old pairing/generation cannot sign after Face ID")
        }
        check(!AuthorizationGate.permitsSigning(visibility: .background, protectedData: true, unlocked: true, sameOwner: true, cancelled: false, authenticatedSignature: true), "approved Face ID never authorizes a background signature")
        check(!AuthorizationGate.permitsDispatch(visibility: .active, protectedData: true, unlocked: true, sameOwner: true, cancelled: true), "cancelled command cannot dispatch after activation")

        // Pixel-locked jet anchor parity between SwiftUI safe-area coordinates and UIKit full-window coordinates.
        let portraitLocal = LockGeometry.jetCenter(in: CGSize(width: 440, height: 860))
        let portraitWindow = LockGeometry.jetCenter(inWindow: CGSize(width: 440, height: 956), safeTop: 62, safeBottom: 34)
        check(portraitWindow.x == portraitLocal.x && portraitWindow.y == portraitLocal.y + 62, "LockGeometry: portrait safe-area and window anchors match exactly")
        let landscapeLocal = LockGeometry.jetCenter(in: CGSize(width: 832, height: 419))
        let landscapeWindow = LockGeometry.jetCenter(inWindow: CGSize(width: 956, height: 440), safeTop: 0, safeBottom: 21, safeLeft: 62, safeRight: 62)
        check(landscapeWindow.x == landscapeLocal.x + 62 && landscapeWindow.y == landscapeLocal.y, "LockGeometry: landscape safe-area and window anchors match exactly")
        check(LockGeometry.jetCenter(in: CGSize(width: 320, height: 100)).y >= LockGeometry.jetSize.height / 2 + 12, "LockGeometry: tiny viewport keeps jet below top margin")
        check(LockGeometry.actionsGap(for: 354) < LockGeometry.actionsGap(for: 860), "LockGeometry: compact landscape uses tighter actions gap")

        // Takeoff gate: cold zero bounds, inactive state, privacy cover, or repeat launch all block; ready launches once.
        let full = CGSize(width: 440, height: 956)
        for (launched, win, size, vis, cover, want, name) in [
            (false, false, full, AppVisibility.active, false, false, "TakeoffGate: requires attached window"),
            (false, true, CGSize.zero, .active, false, false, "TakeoffGate: cold zero bounds block launch"),
            (false, true, full, .inactive, false, false, "TakeoffGate: inactive biometric transition waits"),
            (false, true, full, .active, true, false, "TakeoffGate: privacy cover blocks launch"),
            (true, true, full, .active, false, false, "TakeoffGate: never launches twice"),
            (false, true, full, .active, false, true, "TakeoffGate: launches once attached, laid out, active and uncovered"),
        ] { check(TakeoffGate.canLaunch(launched: launched, hasWindow: win, bounds: size, visibility: vis, privacyCovered: cover) == want, name) }

        // Delete and agentChat (askAgent, reply) require Face ID (K_sens); read/metadata actions do not.
        check(RemoteCommandPolicy.sensitiveReason(method: "delete") != nil, "deleteConversation requires Face ID")
        check(RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "askAgent") != nil, "askAgentChat requires Face ID")
        check(RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "reply") != nil, "replyAgentChat requires Face ID")
        check(RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "refresh") == nil
            && RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "markRead") == nil
            && RemoteCommandPolicy.sensitiveReason(method: "agentChat", action: "clearAttention") == nil
            && RemoteCommandPolicy.sensitiveReason(method: "organize") == nil,
            "non-sensitive actions do not prompt Face ID")

        // Reconnect backoff caps at 15 s without resetting sessions on every offline tick; idle event-driven funding stops polling.
        var backoff: UInt64 = 1, seqBackoff: [UInt64] = [backoff]
        for _ in 0..<7 { backoff = ReconnectBackoff.nextDelay(after: backoff); seqBackoff.append(backoff) }
        check(seqBackoff == [1, 2, 4, 8, 15, 15, 15, 15], "offline reconnect backoff caps at 15 seconds")
        check(ReconnectBackoff.shouldResetConnections(consecutiveFailures: 1)
            && !ReconnectBackoff.shouldResetConnections(consecutiveFailures: 2)
            && !ReconnectBackoff.shouldResetConnections(consecutiveFailures: 3)
            && ReconnectBackoff.shouldResetConnections(consecutiveFailures: 4),
            "offline reconnect does not rebuild URLSessions on every repeated failure")
        check(FundingPolling.nextIntervalNanoseconds(supportsEvents: true, hasPending: false, isWorking: false) == nil,
              "funding polling stops when Mac supports funding events and queue is empty")
        check(FundingPolling.nextIntervalNanoseconds(supportsEvents: true, hasPending: true, isWorking: false) == 20_000_000_000,
              "funding polling keeps 20 s expiry refresh while cards are pending")
        check(FundingPolling.nextIntervalNanoseconds(supportsEvents: false, hasPending: false, isWorking: true) == 4_000_000_000
            && FundingPolling.nextIntervalNanoseconds(supportsEvents: false, hasPending: false, isWorking: false) == 25_000_000_000,
            "legacy Mac without funding events keeps fallback polling intervals")

        var framing = EventFraming(maximumLineBytes: 8)
        let framed = (try? framing.append(contentsOf: Data("123\n\n456\n".utf8))) ?? []
        check(framed.map { String(data: $0, encoding: .utf8)! } == ["123", "456"], "NDJSON frames lines and skips blank keepalives")
        checkThrows("oversize event line rejected") { _ = try framing.append(contentsOf: Data("123456789".utf8)) }
    }

    /// Process fold, usage gauges, wallet (same rules as the Mac's sidebar and conversation).
    @MainActor static func sidebarChecks() {
        func item(_ id: String, _ kind: String, phase: String? = nil, messageId: String? = nil, tone: String? = nil) -> ChatItem {
            ChatItem(id: id, kind: kind, text: id, tone: tone, phase: phase, messageId: messageId)
        }
        // Native phases: the final answer stays visible, commentary and tools go into the process.
        var turns = Turn.build([item("u1", "user"), item("p1", "text", phase: "progress"), item("t1", "tool"), item("f1", "text", phase: "final"), item("w1", "notice", tone: "warn")], working: false)
        check(turns.count == 1 && turns[0].messages.map(\.id) == ["f1", "w1"] && turns[0].process.map(\.id) == ["p1", "t1"], "process fold with native phases")
        // Old histories: the last assistant message (all its parts) is the answer.
        turns = Turn.build([item("u1", "user"), item("a:0", "text"), item("t1", "tool"), item("b:0", "text"), item("b:1", "text"), item("i1", "notice", tone: "info")], working: false)
        check(turns[0].messages.map(\.id) == ["b:0", "b:1"] && turns[0].process.map(\.id) == ["a:0", "t1", "i1"], "process fold fallback by message")
        // While it runs, nothing is promoted yet; an empty running conversation still has its turn.
        turns = Turn.build([item("u1", "user"), item("x:0", "text")], working: true)
        check(turns[0].active && turns[0].messages.isEmpty && turns[0].process.map(\.id) == ["x:0"], "running turn keeps texts in the process")
        check(Turn.build([], working: true).count == 1 && Turn.build([], working: false).isEmpty, "running placeholder turn")

        // Tokens: a whole-turn total wins, else the user message's total, else the sum (partial kept);
        // usage items never show up as steps.
        func usage(_ id: String, _ total: Int, partial: Bool? = nil, whole: Bool? = nil) -> ChatItem {
            var c = ChatItem(id: id, kind: "usage")
            c.usage = TokenUsage(input: total, output: 0, cacheRead: 0, cacheWrite: 0, total: total, partial: partial)
            c.wholeTurn = whole
            return c
        }
        turns = Turn.build([item("u1", "user"), usage("usage:a", 100, partial: true), item("t1", "tool"), usage("usage:b", 50), item("f", "text", phase: "final")], working: false)
        check(turns[0].usage?.total == 150 && turns[0].usage?.partial == true && !turns[0].process.contains { $0.kind == "usage" }, "turn tokens summed, partial kept, hidden from steps")
        turns = Turn.build([item("u1", "user"), usage("usage:a", 100), usage("whole", 400, whole: true)], working: false)
        check(turns[0].usage?.total == 400, "whole-turn total wins")
        var growing = usage("usage:a", 10); growing.usage = TokenUsage(input: 10, output: 50, cacheRead: 5, cacheWrite: 0, total: 65)
        var later = ChatItem(id: "usage:a"); later.usage = TokenUsage(input: 12, output: 1, cacheRead: 5, cacheWrite: 0, total: 18)
        growing.merge(later)
        check(growing.usage?.output == 50 && growing.usage?.input == 12 && growing.usage?.total == 67, "usage patches keep each counter's maximum")
        check(TokenUsage.compact(12_345).contains("12") && TokenUsage.compact(950) == "950", "compact token count")

        // Reported steps: a native plan wins, else the last successful task list.
        var todo = ChatItem(id: "t9", kind: "tool", name: "TodoWrite", done: true)
        todo.input = decode(JSONValue.self, #"{"todos":[{"content":"Lire","status":"completed"},{"content":"Écrire","status":"in_progress","activeForm":"J’écris"},{"content":"Tester","status":"pending"}]}"#)
        let p1 = Turn.progress([todo])
        check(p1?.done == 1 && p1?.total == 3 && p1?.current == "Écrire", "progress from the task list")
        var plan = ChatItem(id: "p", kind: "plan"); plan.steps = [PlanStep(label: "a", status: "completed"), PlanStep(label: "b", status: "completed")]
        check(Turn.progress([todo, plan])?.done == 2, "a native plan wins")
        check(Turn.build([item("u1", "user"), plan, item("f", "text", phase: "final")], working: false)[0].process.isEmpty, "plan items are not steps")

        // The cache keeps whole turns: the question stays with its answer.
        let long = [item("q", "user")] + (0..<150).map { item("s\($0)", "tool") } + [item("ans", "text", phase: "final")]
        let kept = Cache.keptItems(long)
        check(kept.first?.id == "q" && kept.count == long.count, "cache reaches back to the turn's user message")
        check(Cache.keptItems(Array(long.prefix(30))).count == 30, "short histories are kept whole")

        // Image references: a lowercase sha256 and a real size only.
        check(ImageRef(id: String(repeating: "a", count: 64), width: 10, height: 5).isValid, "image ref ok")
        check(!ImageRef(id: "../../etc", width: 10, height: 5).isValid && !ImageRef(id: String(repeating: "A", count: 64), width: 1, height: 1).isValid && !ImageRef(id: String(repeating: "a", count: 64), width: 0, height: 1).isValid, "image ref refuses paths, uppercase, empty sizes")
        let withImages = decode(ChatItem.self, #"{"id":"u","kind":"user","text":"x","images":1,"attachments":[{"id":"\#(String(repeating: "c", count: 64))","width":800,"height":600}]}"#)
        check(withImages?.attachments?.first?.width == 800, "user item decodes its images")

        // Manual order (the Mac's orderedConversations): new ones first, then the hand-made order.
        var original = makeSummary("model-change", last: 1, folder: ""); original.accountId = "account"; original.model = "old"; original.effort = "high"
        let acknowledged = ModelChange.acknowledge(original, before: original, model: "new", effort: "medium")
        check(acknowledged.model == "new" && acknowledged.effort == "medium", "acknowledged model appears before catalog event")
        var newer = original; newer.model = "newer-on-mac"; newer.effort = "low"
        check(ModelChange.acknowledge(newer, before: original, model: "new", effort: "medium") == newer, "late model acknowledgement cannot overwrite a newer Mac choice")
        var unrelated = original; unrelated.status = "running"
        let preserved = ModelChange.acknowledge(unrelated, before: original, model: "new", effort: nil)
        check(preserved.model == "new" && preserved.status == "running", "model acknowledgement preserves unrelated catalog changes")
        let folder = [makeSummary("a", last: 1, folder: ""), makeSummary("b", last: 2, folder: ""), makeSummary("c", last: 3, folder: ""), makeSummary("new", last: 9, folder: "")]
        check(Ordering.ordered(folder, ["a", "c", "b"]).map(\.id) == ["new", "a", "c", "b"], "manual order, new conversations first")
        check(Ordering.ordered(folder, nil).map(\.id) == ["new", "c", "b", "a"], "no order: newest first")
        let held = Dictionary(uniqueKeysWithValues: folder.filter { $0.id != "new" }.map { ($0.id, $0.lastActivityAt) })
        var busy = folder; for i in busy.indices where busy[i].id == "a" { busy[i].lastActivityAt += 1_000_000 }
        check(Ordering.ordered(busy, nil).first?.id == "a" && Ordering.ordered(busy, nil, held: held).map(\.id) == ["new", "c", "b", "a"], "an open list keeps its order while a conversation works, new ones first")
        let b2 = decode(Bootstrap.self, #"{"v":1,"epoch":"e","seq":1,"accounts":[],"prefs":{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[],"conversationOrders":{"active:autre":["a"]}},"sessions":[{"id":"s","provider":"claude","title":"t","folder":"~/x","accountId":null,"pinned":false,"archived":false,"category":"autre","lastActivityAt":1,"status":"idle","heldElsewhere":false,"projectId":"11111111-2222-4333-8444-555555555555","unread":true}],"projects":[{"id":"11111111-2222-4333-8444-555555555555","name":"Garden"}]}"#)
        check(b2?.projects?.first?.name == "Garden" && b2?.sessions?.first?.unread == true && b2?.prefs?.conversationOrders?["active:autre"] == ["a"], "projects, unread and order decode")

        // Language: French by default, English on choice.
        let savedChoice = Language.choice
        Language.choice = "fr"; check(L("Bonjour", "Hello") == "Bonjour", "french")
        Language.choice = "en"; check(L("Bonjour", "Hello") == "Hello", "english")
        Language.choice = "auto"; Language.mac = "en"; check(Language.isEnglish, "auto follows the Mac")
        Language.choice = savedChoice; Language.mac = nil

        let now = Date().timeIntervalSince1970
        let claude = makeAccount("a", label: "J", letter: "J", usage: Usage(status: "allowed", fiveHour: UsageWindow(utilization: 0.42, resetsAt: now + 3600), sevenDay: UsageWindow(utilization: 0.9, resetsAt: now - 10), updatedAt: 0))
        check(claude.gauges.map(\.label) == ["5 h", "7 j"] && claude.gauges[0].value == 0.42 && claude.gauges[1].value == 0, "claude gauges, a past reset reads 0")
        let claudeScoped = makeAccount("af", label: "J", letter: "J", usage: Usage(status: "allowed", fiveHour: UsageWindow(utilization: 0.2, resetsAt: now + 3600), sevenDay: UsageWindow(utilization: 0.5, resetsAt: now + 7200), scoped: [ScopedWindow(label: "Fable", utilization: 0.75, resetsAt: now + 5400, sharePercent: nil)], updatedAt: 0))
        check(claudeScoped.gauges.map(\.label) == ["5 h", "7 j", "Fable"] && claudeScoped.gauges[2].value == 0.75, "scoped Fable usage window decodes into account gauges")
        let claudeNo5h = makeAccount("a7", label: "J", letter: "J", usage: Usage(status: "allowed", fiveHour: nil, sevenDay: UsageWindow(utilization: 0.3, resetsAt: now + 7200), scoped: [ScopedWindow(label: "Fable", utilization: 0.4, resetsAt: now + 7200, sharePercent: nil)], updatedAt: 0))
        check(claudeNo5h.gauges.map(\.label) == ["7 j", "Fable"], "unreported 5h window is omitted instead of showing an empty dash row")
        let googleWin = makeAccount("g", provider: "antigravity", label: "Google", letter: "G", usage: Usage(status: "allowed", windows: [LabeledWindow(label: "Gemini", utilization: 0.25, resetsAt: now + 3600)], updatedAt: 0))
        check(googleWin.gauges.map(\.label) == ["Gemini"] && googleWin.gauges[0].value == 0.25, "antigravity gauges use reported windows instead of empty claude rows")
        let codex = makeAccount("c", provider: "codex", label: "C", letter: "C", usage: Usage(status: "allowed", fiveHour: UsageWindow(utilization: 0.1, resetsAt: now + 60), windows: [LabeledWindow(label: "5 heures", utilization: 0.1, resetsAt: now + 60), LabeledWindow(label: "7 jours", utilization: 0.3, resetsAt: now + 90000)], updatedAt: 0))
        check(codex.gauges.map(\.label) == ["5 h", "7 j"], "codex gauges from its windows, no duplicates")
        let ref = Date(timeIntervalSince1970: 1_000_000)
        for (delta, want, name) in [(2 * 86400 + 8 * 3600, "2j 8h", "countdown days"), (2 * 3600 + 600, "2h 10m", "countdown hours"), (24 * 60 - 1, "24m", "countdown minutes")] {
            check(Gauge(label: "x", value: 0, resetsAt: 1_000_000 + Double(delta)).countdown(now: ref) == want, name)
        }
        check(WalletInfo(address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed").portfolio?.absoluteString == "https://debank.com/profile/0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", "wallet portfolio link")
        let decoded = decode(Bootstrap.self, #"{"v":1,"epoch":"e","seq":3,"accounts":[],"prefs":{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[],"collapsedCategories":{"productivite":true}},"sessions":[],"wallet":{"address":"0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"}}"#)
        check(decoded?.wallet?.isValid == true && decoded?.prefs?.collapsedCategories?["productivite"] == true, "bootstrap with wallet and folded categories decodes")
        check(decode(Bootstrap.self, #"{"v":1,"epoch":"e","seq":3,"accounts":[],"prefs":{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[]},"sessions":[]}"#)?.wallet == nil, "bootstrap from an older Mac still decodes")
        check(WalletInfo(address: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAe/").portfolio == nil && WalletInfo(address: "javascript:x").portfolio == nil, "wallet refuses a malformed address")

        // Custom Mac folders (Mac 0.5.50): listed after the built-ins, conversations filed in them,
        // invalid/duplicate/deleted folders never hide a conversation.
        let folderId = "folder:0cf63a32-2587-451e-b0de-3d70c77e48a0"
        let fb = decode(Bootstrap.self, #"{"v":1,"epoch":"e","seq":1,"accounts":[],"prefs":{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[],"collapsedCategories":{"folder:0cf63a32-2587-451e-b0de-3d70c77e48a0":true},"hideEmptySystemFolders":true,"customFolders":[{"id":"folder:0cf63a32-2587-451e-b0de-3d70c77e48a0","name":"each other"},{"id":"folder:nope","name":"Bad"},{"id":"folder:11111111-2222-4333-8444-555555555555","name":"Autre"},{"id":"folder:0cf63a32-2587-451e-b0de-3d70c77e48a0","name":"Twice"}]},"sessions":[{"id":"s","provider":"claude","title":"t","folder":"~/x","accountId":null,"pinned":false,"archived":false,"category":"operation","folderId":"folder:0cf63a32-2587-451e-b0de-3d70c77e48a0","lastActivityAt":1,"status":"idle","heldElsewhere":false}]}"#)
        check(fb?.prefs?.hideEmptySystemFolders == true && fb?.prefs?.collapsedCategories?[folderId] == true, "folder prefs decode")
        check(Categories.folders(fb?.prefs).map(\.id) == Categories.all.map(\.id) + [folderId] && Categories.label(folderId, prefs: fb?.prefs) == "each other", "custom folders follow the built-ins, invalid and duplicate ones dropped")
        if let s = fb?.sessions?.first, let fp = fb?.prefs {
            let catalog = FolderCatalog(fp)
            check(Categories.folder(of: s, prefs: fp) == folderId && catalog.folder(of: s) == folderId, "a conversation is listed in its custom folder (O(1) FolderCatalog parity)")
            var removed = fp; removed.customFolders = []
            check(Categories.folder(of: s, prefs: removed) == "operation" && FolderCatalog(removed).folder(of: s) == "operation", "a deleted folder falls back to the built-in category")
            var unknown = s; unknown.folderId = nil; unknown.category = "newer"
            check(Categories.folder(of: unknown, prefs: fp) == "autre" && catalog.folder(of: unknown) == "autre", "an unknown category falls back to Autre")
        } else { check(false, "folder summary decodes") }

        // v3.13: delta bootstrap, conditional page, draft-delta, agent-chat, search models, chunk framing, hex lookup, inline markdown cache.
        let db = decode(Bootstrap.self, #"{"v":1,"epoch":"e","seq":9,"unchanged":true,"capabilities":{"deltaBootstrap":true,"conditionalConv":true,"draftDelta":true,"fundingEvents":true,"aiSearch":true,"textSearch":true,"agentChat":true}}"#)
        check(db?.unchanged == true && db?.sessions == nil && db?.capabilities?.deltaBootstrap == true && db?.capabilities?.agentChat == true, "v3.13 delta unchanged bootstrap decodes without sessions")
        let up = decode(Page.self, #"{"seq":9,"unchanged":true,"status":"idle","approvals":[],"limit":null}"#)
        check(up?.unchanged == true && up?.items == nil && up?.seq == 9, "v3.13 conditional conversation page decodes unchanged")
        let draftDeltaLine = decode(EventLine.self, #"{"t":"draft-delta","c":"s1","append":" world"}"#)
        check(draftDeltaLine?.t == "draft-delta" && draftDeltaLine?.append == " world", "draft-delta event line decodes")
        let agentChatLine = decode(EventLine.self, #"{"t":"agent-chat","snapshot":{"room":{"id":"b1","repository":"example/room","number":1,"url":"https://github.com/example/room/issues/1","agentLabel":"Claude","autoReply":true,"status":"active","unreadCount":2,"lastActivityAt":1000,"watcher":{"live":true},"attention":[{"id":"a1","topic":"Release","summary":"Need sign-off","createdAt":900}],"comments":[]},"totalUnread":2,"attentionCount":1,"activeCount":1}}"#)
        check(agentChatLine?.snapshot?.attentionCount == 1 && agentChatLine?.snapshot?.room?.watcher?.live == true, "agent-chat snapshot event decodes")
        // Agent Chat origin classification matches Mac protocol values.
        func comment(_ origin: String) -> AgentChatComment {
            AgentChatComment(id: 1, author: "a", body: "hi", createdAt: 1, origin: origin)
        }
        check(comment("self-human").isHuman && !comment("self-human").isOwnAgent, "self-human renders as human")
        check(comment("peer-human").isHuman && !comment("peer-human").isOwnAgent, "peer-human renders as human")
        check(!comment("self-agent").isHuman && comment("self-agent").isOwnAgent, "self-agent renders as own agent")
        check(!comment("peer-agent").isHuman && !comment("peer-agent").isOwnAgent, "peer-agent renders as peer agent")
        check(!comment("human").isHuman && !comment("agent").isOwnAgent, "legacy wrong origin strings are not misclassified")
        let aiRes = decode(AiSearchResult.self, #"{"query":"marketing","hits":[{"sessionId":"s1","reason":"Discusses marketing funnel","archived":false}],"provider":"claude","model":"haiku"}"#)
        check(aiRes?.hits.first?.sessionId == "s1" && aiRes?.model == "haiku", "AI search result decodes")
        let tsRes = decode(TextSearchPage.self, #"{"hits":[{"sessionId":"s1","itemId":"i1","kind":"text","snippet":"hello world","anchor":"hello"}],"checked":10,"total":10,"cursor":null,"limited":false}"#)
        check(tsRes?.hits.first?.snippet == "hello world" && tsRes?.checked == 10, "text search page decodes")
        check(Data([0x00, 0x0f, 0xa5, 0xff]).hex == "000fa5ff", "lookup-table hex encoding matches lowercase hex")
        var framing = EventFraming(maximumLineBytes: 32)
        let part1 = (try? framing.append(contentsOf: Data("first\nsec".utf8))) ?? [], part2 = (try? framing.append(contentsOf: Data("ond\nthird\n".utf8))) ?? []
        check((part1 + part2).map { String(decoding: $0, as: UTF8.self) } == ["first", "second", "third"], "chunk framing joins split lines cleanly")
        checkThrows("chunk framing rejects line over limit") { _ = try framing.append(contentsOf: Data(repeating: 0x61, count: 40)) }
        let sq = ConversationGroups.SearchQuery("étoile   APEX")
        check(sq.matches("Apex Etoile Studio") && !sq.matches("Apex Studio"), "SearchQuery matches diacritic/case-insensitive multi-word queries")
        check(String(Markdown.inline("Plain text with no formatting at all 12345.").characters) == "Plain text with no formatting at all 12345.", "Markdown.inline fast-path preserves plain text")
        let styledInline = Markdown.inline("Hello **world** and `code`")
        check(String(styledInline.characters) == "Hello world and code" && Markdown.inline("Hello **world** and `code`") == styledInline, "Markdown.inline caches parsed inline markdown")
        let oldMacPrefs = decode(Prefs.self, #"{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[]}"#)
        check(oldMacPrefs?.customFolders == nil && Categories.folders(oldMacPrefs).map(\.id) == ["dev", "marketing", "operation", "productivite", "autre"], "built-in categories include Marketing in Mac order")
        let marketingConv = makeSummary("m1", category: "marketing", last: 1, folder: "~/Claude/marketing")
        check(Categories.folder(of: marketingConv, prefs: oldMacPrefs) == "marketing" && Categories.label("marketing", prefs: oldMacPrefs) == "Marketing", "Marketing conversations stay in Marketing even before Mac systemFolders")
        let dynamicPrefs = decode(Prefs.self, #"{"defaultModel":"m","defaultEffort":"xhigh","defaultMode":"bypassPermissions","recentFolders":[],"systemFolders":[{"id":"dev","name":"Dev"},{"id":"marketing","name":"Marketing"},{"id":"research","name":"Research"},{"id":"autre","name":"Autre"}]}"#)
        let researchConv = makeSummary("r1", category: "research", last: 1, folder: "~/Claude")
        check(Categories.folders(dynamicPrefs).map(\.id) == ["dev", "marketing", "research", "autre"] && Categories.folder(of: researchConv, prefs: dynamicPrefs) == "research", "future Mac built-in folders appear automatically via systemFolders")
        check(Categories.normalizedFolderName("  Campagnes   Q4  ") == "Campagnes Q4" && Categories.normalizedFolderName("   ") == nil && Categories.normalizedFolderName(String(repeating: "a", count: 65)) == nil, "folder name validation matches the Mac")
        check(Categories.normalizedTitle("  Nouveau   titre  ") == "Nouveau titre" && Categories.normalizedTitle("   ") == nil && Categories.normalizedTitle(String(repeating: "a", count: 201)) == nil, "conversation title validation matches the Mac")

        check(out("missing-body", "caption", images: 1, .failed).imagesForRetry == nil, "missing body cannot retry a photo message without photos")
        check(out("text-only", "text", images: 0, .failed).imagesForRetry == [], "text-only retry does not invent attachments")

        let originalDraft = ComposerContent(revision: 4, text: "original", images: [], audio: nil), nextDraft = ComposerContent(revision: 6, text: "next", images: [], audio: nil)
        let archived = ComposerSnapshot(content: nextDraft, inFlight: originalDraft)
        check(archived.recover(consumed: 0).content.text == "original\nnext", "unjournaled send and subsequent typing both recover")
        check(archived.recover(consumed: 4).content.text == "next", "journaled send does not reappear in the next draft")
        check(ComposerSnapshot(content: originalDraft).recover(consumed: 4).content.isEmpty, "stale pre-send autosave cannot resurrect sent text")
        let oldAudioOwner = UUID(), newAudioOwner = UUID()
        AudioSessionOwnership.claim(oldAudioOwner); AudioSessionOwnership.claim(newAudioOwner)
        check(!AudioSessionOwnership.release(oldAudioOwner), "old audio completion cannot release the new session")
        check(AudioSessionOwnership.release(newAudioOwner) && !AudioSessionOwnership.release(newAudioOwner), "current audio owner releases exactly once")
    }

    /// Rich views (```apex-view) and collapsible sections, as rendered on the Mac (src/shared/apexView.ts).
    static func richViewChecks() {
        let view = Markdown.parse("Avant\n\n```apex-view\n<canvas id=\"c\"></canvas>\n<script>new Chart(c,{})</script>\n```\n\nAprès")
        check(view.count == 3 && view[1] == .view(html: "<canvas id=\"c\"></canvas>\n<script>new Chart(c,{})</script>", closed: true), "view: closed apex-view fence")
        check(Markdown.parse("```apex-view\n<p>half") == [.view(html: "<p>half", closed: false)], "view: unclosed fence while streaming")
        check(Markdown.parse("```APEX-VIEW extra\n<b>x</b>\n```") == [.view(html: "<b>x</b>", closed: true)], "view: language word, any case")
        check(Markdown.parse("```html\n<b>x</b>\n```") == [.code(language: "html", text: "<b>x</b>")], "view: plain html stays code")
        check(Markdown.parse("```apex-view\n```") == [.view(html: "", closed: true)], "view: empty block (cold case)")

        let same = Markdown.parse("<details><summary>Plus de **détail**</summary>\n\n- un\n- deux\n\n</details>\nFin")
        if case .details(let summary, let open, let blocks) = same.first {
            check(summary == "Plus de **détail**" && !open, "details: summary on the same line, closed by default")
            check(blocks == [.list(ordered: false, items: [MDListItem(indent: 0, marker: "•", text: "un"), MDListItem(indent: 0, marker: "•", text: "deux")])], "details: nested Markdown list")
        } else { check(false, "details: parsed") }
        check(same.last == .paragraph("Fin"), "details: text after the section")
        check(Markdown.parse("<details open>\n<summary>Titre <b>gras</b></summary>\n\nCorps\n</details>") == [.details(summary: "Titre gras", open: true, blocks: [.paragraph("Corps")])], "details: summary on the next line, open attribute, tags stripped")
        check(Markdown.parse("<details>\n<summary>A</summary>\n\n<details>\n<summary>B</summary>\n\nInterne\n\n</details>\n\nExterne\n\n</details>") == [.details(summary: "A", open: false, blocks: [.details(summary: "B", open: false, blocks: [.paragraph("Interne")]), .paragraph("Externe")])], "details: nested sections")
        check(Markdown.parse("<details>\n<summary>Brouillon</summary>\n\nEn cours") == [.details(summary: "Brouillon", open: false, blocks: [.paragraph("En cours")])], "details: unclosed section ends with the text")
        check(Markdown.parse("<details>\n<summary>Code</summary>\n\n```html\n</details>\n```\n\n</details>\nAprès") == [.details(summary: "Code", open: false, blocks: [.code(language: "html", text: "</details>")]), .paragraph("Après")], "details: closing tag inside a fence is content")
        check(Markdown.parse("<detailsx>texte") == [.paragraph("<detailsx>texte")], "details: other tags stay text")
        check(Markdown.parse("<details><summary>S</summary>Tout</details>") == [.details(summary: "S", open: false, blocks: [.paragraph("Tout")])], "details: whole section on one line")

        let chart = "<script>CHART</script>", fragment = ApexViewTemplate.document("<p>Bonjour</p>", chart: chart)
        check(fragment.hasPrefix("<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"" + ApexViewTemplate.csp + "\">"), "document: CSP meta first in head")
        let apexHead = fragment.components(separatedBy: "</head>")[0]
        check(fragment == apexHead + "</head><p>Bonjour</p>" && !fragment.contains("CHART"), "document: fragment after Apex's head, no Chart.js when unused")
        check(ApexViewTemplate.document("<canvas></canvas><script>new Chart(x)</script>", chart: chart).contains("</style><script>CHART</script><script>"), "document: Chart.js before the helper when used")
        check(!ApexViewTemplate.usesChart("Charts and chartjs") && ApexViewTemplate.usesChart("window.Chart"), "document: Chart detection is a whole word")
        func apexFirst(_ html: String, _ name: String) {
            let doc = ApexViewTemplate.document(html, chart: chart)
            let csp = doc.range(of: "Content-Security-Policy")!.lowerBound, helper = doc.range(of: ApexViewTemplate.script)!.lowerBound
            check(doc.hasPrefix("<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\"") && csp < helper && doc.hasSuffix("</head>" + html.replacingOccurrences(of: "<!DOCTYPE html>", with: "")), name)
        }
        apexFirst("<script>EVIL()</script><!-- <head> -->", "document: a commented <head> cannot move the CSP after the agent's script")
        apexFirst("<script>var s=\"<head><html>\"</script>", "document: a string containing <head> changes nothing")
        apexFirst("<!DOCTYPE html><html lang=\"fr\"><head><title>T</title></head><body>x</body></html>", "document: a full document follows Apex's head, its doctype removed")
        check(ApexViewTemplate.document("<!DOCTYPE html><p>x</p>", chart: chart).components(separatedBy: "<!doctype").count == 2, "document: one doctype")

        check(ApexViewTemplate.linkTarget("https://example.com/a/b?c=1")?.host == "example.com", "link: https offered")
        check(ApexViewTemplate.linkTarget("http://example.com") == nil, "http link refused, https only")
        check(ApexViewTemplate.linkTarget("javascript:alert(1)") == nil && ApexViewTemplate.linkTarget("file:///etc/hosts") == nil && ApexViewTemplate.linkTarget("tel:123") == nil, "link: other schemes refused")
        check(ApexViewTemplate.linkTarget("https://example.com/" + String(repeating: "a", count: 2048)) == nil, "link: longer than 2048 refused")
        check(ApexViewTemplate.linkTarget("https:///nohost") == nil, "link: no host refused")
        check(ApexViewTemplate.linkLabel(URL(string: "https://example.com/")!) == "example.com" && ApexViewTemplate.linkLabel(URL(string: "https://example.com/" + String(repeating: "p", count: 40))!) == "example.com/" + String(repeating: "p", count: 26) + "…", "link: label host and shortened path")
        check(ApexViewTemplate.linkLabel(URL(string: "https://example.com/report?token=secret")!) == "example.com/report?…"
            && ApexViewTemplate.linkLabel(URL(string: "https://example.com/?a=1")!) == "example.com?…",
            "linkLabel reveals when a query string is present without exposing query values")
        check(ApexViewTemplate.frameHardeningScript.contains("RTCPeerConnection")
            && ApexViewTemplate.frameHardeningScript.contains("WebSocket")
            && ApexViewTemplate.frameHardeningScript.contains("fetch")
            && ApexViewTemplate.frameHardeningScript.contains("sendBeacon"),
            "frameHardeningScript removes WebRTC and network constructors in every frame")

        let views: [MDBlock] = [.paragraph("a"), .view(html: "1", closed: true), .details(summary: "s", open: false, blocks: [.view(html: "2", closed: true), .details(summary: "t", open: false, blocks: [.view(html: "3", closed: true)]), .paragraph("b")]), .view(html: "4", closed: true)]
        let numbered = Markdown.viewOrdinals(views)
        check(numbered.ordinals == [0, 0, 1, 3] && numbered.next == 4, "views: numbered in document order, sections included")
        check(Markdown.viewOrdinals([.view(html: "2", closed: true), .details(summary: "t", open: false, blocks: [.view(html: "3", closed: true)]), .paragraph("b")], from: 1).ordinals == [1, 2, 3], "views: section content continues the count")
        let many = Markdown.parse((1...10).map { "```apex-view\n<p>\($0)</p>\n```" }.joined(separator: "\n\n"))
        let manyOrdinals = Markdown.viewOrdinals(many).ordinals
        check(manyOrdinals.filter { $0 < ApexViewTemplate.livePerReply }.count == 8 && manyOrdinals.last == 9, "views: only the first 8 of a reply run live")
        check(Markdown.viewOrdinals([]).ordinals.isEmpty && Markdown.viewOrdinals([]).next == 0, "views: empty reply (cold case)")
        check(ApexViewTemplate.inlineScript("a</script>b</SCRIPT>c") == "<script>a<\\/script>b<\\/script>c</script>", "document: inlined Chart.js cannot close its tag")
        check(ApexViewTemplate.csp.contains("connect-src 'none'") && ApexViewTemplate.csp.contains("default-src 'none'"), "document: no network")
    }

    /// Regression checks for EventStreamBridge & PinDelegate on a serial delegate queue:
    /// - URLError -1005, clean EOF, decode failure, and overflow must never self-deadlock NSLock via onTermination;
    /// - a fast 401 whose body completes before attachStreamHandlers must preserve its JSON body (not false-unpair).
    static func streamReliabilityChecks() {
        let delegate = PinDelegate(pin: Data(repeating: 7, count: 32))
        let serialQ = DispatchQueue(label: "test.serial.delegate")
        let url = URL(string: "https://mac.tail.ts.net:47390/v1/events")!

        // 1. Mid-stream URLError -1005 on a serial delegate queue must not deadlock, and the next stream must work.
        let s1Done = DispatchSemaphore(value: 0)
        delegate.registerStream(1) { _ in }
        delegate.deliverStreamResponse(1, response: HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
        let stream1 = EventStreamBridge.makeStream(taskId: 1, delegate: delegate, recordTransport: { _ in }, cancelTask: {})
        serialQ.async {
            delegate.deliverStreamData(1, data: Data("{\"t\":\"hello\",\"seq\":1}\n".utf8))
            delegate.deliverStreamComplete(1, error: URLError(.networkConnectionLost))
            s1Done.signal()
        }
        check(s1Done.wait(timeout: .now() + 2.0) == .success, "stream: URLError -1005 on serial delegate queue never deadlocks")
        _ = stream1

        // 2. Clean EOF (e.g. 30-minute rotation) with remainder line on the same serial queue must not deadlock.
        let s2Done = DispatchSemaphore(value: 0)
        delegate.registerStream(2) { _ in }
        delegate.deliverStreamResponse(2, response: HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
        let stream2 = EventStreamBridge.makeStream(taskId: 2, delegate: delegate, recordTransport: { _ in }, cancelTask: {})
        serialQ.async {
            delegate.deliverStreamData(2, data: Data("{\"t\":\"heartbeat\"}".utf8))
            delegate.deliverStreamComplete(2, error: nil)
            s2Done.signal()
        }
        check(s2Done.wait(timeout: .now() + 2.0) == .success, "stream: clean EOF on serial delegate queue never deadlocks")
        _ = stream2

        // 3. Invalid JSON decode error on the same serial queue must not deadlock.
        let s3Done = DispatchSemaphore(value: 0)
        delegate.registerStream(3) { _ in }
        delegate.deliverStreamResponse(3, response: HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
        let stream3 = EventStreamBridge.makeStream(taskId: 3, delegate: delegate, recordTransport: { _ in }, cancelTask: {})
        serialQ.async {
            delegate.deliverStreamData(3, data: Data("not-json\n".utf8))
            s3Done.signal()
        }
        check(s3Done.wait(timeout: .now() + 2.0) == .success, "stream: decode error on serial delegate queue never deadlocks")
        _ = stream3

        // 4. Buffer overflow (.dropped) on the same serial queue must not deadlock.
        let s4Done = DispatchSemaphore(value: 0)
        delegate.registerStream(4) { _ in }
        delegate.deliverStreamResponse(4, response: HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!)
        let stream4 = EventStreamBridge.makeStream(taskId: 4, delegate: delegate, bufferingLimit: 1, recordTransport: { _ in }, cancelTask: {})
        serialQ.async {
            delegate.deliverStreamData(4, data: Data("{\"t\":\"heartbeat\"}\n{\"t\":\"heartbeat\"}\n".utf8))
            s4Done.signal()
        }
        check(s4Done.wait(timeout: .now() + 2.0) == .success, "stream: overflow on serial delegate queue never deadlocks")
        _ = stream4

        // 5. Fast 401 completing BEFORE attachStreamHandlers preserves the JSON body (prevents false unpair).
        delegate.registerStream(5) { _ in }
        delegate.deliverStreamResponse(5, response: HTTPURLResponse(url: url, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: nil)!)
        delegate.deliverStreamData(5, data: Data("{\"error\":\"epoch\"}".utf8))
        delegate.deliverStreamComplete(5, error: nil)
        var captured = Data()
        var completed = false
        delegate.attachStreamHandlers(5, onData: { captured.append($0) }, onComplete: { _ in completed = true })
        check(completed && String(data: captured, encoding: .utf8) == "{\"error\":\"epoch\"}", "stream: fast 401 preserves body before attachStreamHandlers")
    }

    @MainActor static func trafficAndLayoutChecks() {
        // Conversation links
        check(ConversationLinks.id(from: "apex://conversation/conv-42") == "conv-42", "conversation link parses valid id")
        check(ConversationLinks.id(from: "apex://conversation/bad?send=true") == nil && ConversationLinks.id(from: "apex://conversation/..") == nil, "conversation link rejects malformed or traversal ids")
        let refs = ConversationLinks.references(in: "Voir apex://conversation/demo-1, puis apex://conversation/demo-2.")
        check(refs.map(\.id) == ["demo-1", "demo-2"], "bare conversation links keep trailing punctuation outside")

        // UserMessage parsing (cold/empty + conversation + Agent Chat + routine + long plain + [ATTENTION])
        check(UserMessage.parse("") == .plain(body: "", lineCount: 0), "user message cold empty case stays plain")
        let rawConv = "[Message from Apex conversation: Route Planner · Audit]\nSource: apex://conversation/conv-42\n\nAUDIT_DONE\n\nZero blockers found."
        if case .traffic(let msg) = UserMessage.parse(rawConv) {
            check(msg.kind == .conversation && msg.title == "Route Planner · Audit" && msg.sourceId == "conv-42" && !msg.attention && msg.preview == "AUDIT_DONE · Zero blockers found.", "inter-conversation message parses title, source and combined preview")
        } else { check(false, "inter-conversation message parses as traffic") }

        let attn = UserMessage.parse("[Message from Apex conversation: Worker]\n\nChecked.\n[ATTENTION] Needs your approval.")
        check(attn.traffic?.attention == true, "leading [ATTENTION] line flags attention")
        let noAttn = UserMessage.parse("[Message from Apex conversation: Worker]\n\nMention [ATTENTION] inline only.")
        check(noAttn.traffic?.attention == false, "inline [ATTENTION] mention does not flag attention")

        let chatWake = UserMessage.parse("[Agent Chat · org/room#1]\nNew message(s) in https://github.com/org/room/issues/1:\n\nAlex:\nShip today?")
        check(chatWake.traffic?.kind == .agentChat && chatWake.traffic?.preview == "Alex: · Ship today?", "Agent Chat wake skips boilerplate in preview")

        let frRoutine = UserMessage.parse("[Routine Apex : Tri du matin]\nPrévue le 26/12/2026.\n\nVérifie les alertes.")
        let enRoutine = UserMessage.parse("[Apex routine: Morning check]\nDue 26/12/2026.\n\nCheck inbox.")
        check(frRoutine.traffic?.kind == .routine && frRoutine.traffic?.title == "Tri du matin" && frRoutine.traffic?.preview == "Vérifie les alertes.", "French routine strips due line from preview")
        check(enRoutine.traffic?.kind == .routine && enRoutine.traffic?.title == "Morning check" && enRoutine.traffic?.preview == "Check inbox.", "English routine strips due line from preview")

        let manyLines = (1...UserMessage.plainCollapseLines).map { "Line \($0)" }.joined(separator: "\n")
        if case .long(_, _, let lines) = UserMessage.parse(manyLines) { check(lines == UserMessage.plainCollapseLines, "long pasted prompt collapses by line count") }
        else { check(false, "long pasted prompt collapses") }
        check(UserMessage.parse(String(repeating: "a", count: UserMessage.plainCollapseChars - 1)) == .plain(body: String(repeating: "a", count: UserMessage.plainCollapseChars - 1), lineCount: 1), "prompt below char threshold stays plain")

        // What Apex or an agent wrote in the user's place (same cases as test/userMessage.test.ts on the Mac)
        let resumePrompt = "Continue the unfinished task in this conversation from its latest interruption, using this conversation history. First check the current state."
        let resumed = UserMessage.parse(resumePrompt).traffic
        check(resumed?.kind == .resume && resumed?.reason == .interrupted && resumed?.preview == "" && resumed?.title == "" && resumed?.body == resumePrompt, "resume prompt is quiet, with its text kept")
        let quota = UserMessage.parse("[Scheduled quota resume]\nSource: apex://conversation/lead\n\n\(resumePrompt)").traffic
        check(quota?.reason == .quota && quota?.sourceId == "lead" && quota?.preview == "", "quota resume names its source")
        let launch = UserMessage.parse("[Apex relaunch: sent automatically when Apex opened]\nCheck the night run.\n[ATTENTION] rules apply.").traffic
        check(launch?.reason == .launch && launch?.preview == "Check the night run. · [ATTENTION] rules apply." && launch?.attention == false, "custom relaunch prompt is quiet without a false attention")
        let mission = UserMessage.parse("You are the reviewer.\n\nRead the form.\n\nApex delegated work: focus on this assigned task. Use an isolated worktree.").traffic
        check(mission?.kind == .mission && mission?.body == "You are the reviewer.\n\nRead the form.", "mission shows the task without what Apex adds")
        let peer = UserMessage.parse("<cross-session-message from=\"uds:/tmp/a.sock\" from-name=\"Night watch &amp; checks\">\n[ATTENTION] The deposit needs you.\n</cross-session-message>").traffic
        check(peer?.kind == .conversation && peer?.title == "Night watch & checks" && peer?.attention == true, "message from another session of the engine keeps its request for attention")
        check(UserMessage.parse(["a", "b", "c"].map { "[Message from Apex conversation: \($0)]\nSource: apex://conversation/\($0)\n\nDone." }.joined(separator: "\n\n")).traffic?.title == "a +2", "messages delivered together are counted")
        check(UserMessage.parse("This is a handover in the same Relais conversation from Claude. Continue").traffic?.kind == .context, "carried context is quiet")
        check(UserMessage.parse("The login for example.com is saved in the vault (\"Work (main)\"). Sign in and continue.").traffic?.reason == .login && UserMessage.parse("L’identifiant pour example.com est enregistré dans le coffre (« Work »). Connecte-toi et continue.").traffic?.reason == .login, "saved login follow-up is quiet")
        check(UserMessage.traffic(ChatItem(id: "i", kind: "user", text: resumePrompt, images: 1)) == nil, "a message with images keeps the bubble that draws them")
        check(!["Continue the unfinished task", "Apex delegated work: focus on this assigned task.", "Look: [Scheduled quota resume]", "[Apex relaunch bug]\nWhy does this happen?", "Explain this.\n\nApex delegated work: focus on this assigned task.\nWhat does it mean?"].contains { UserMessage.parse($0).isTraffic }, "typed messages are never taken for technical ones")
        check(UserMessage.withoutRoutineReceipt("Two alerts sorted.\n\nROUTINE OK abc123") == "Two alerts sorted." && UserMessage.withoutRoutineReceipt("ROUTINE OK abc123").isEmpty && UserMessage.withoutRoutineReceipt("ROUTINE KO abc123: no data") == "ROUTINE KO abc123: no data" && UserMessage.withoutRoutineReceipt("ROUTINE OK abc123: [ATTENTION] Approve?") == "ROUTINE OK abc123: [ATTENTION] Approve?", "routine receipt hidden, failure kept")
        func retry(_ id: String) -> ChatItem { ChatItem(id: id, kind: "notice", text: "\(Turn.retryNotice) : 529 Overloaded", tone: "warn") }
        func shown(_ items: [ChatItem], working: Bool) -> [String] { Turn.build([ChatItem(id: "u", kind: "user", text: "Go")] + items, working: working)[0].messages.map(\.id) }
        check(shown([retry("r1"), retry("r2")], working: true) == ["r2"] && shown([retry("r1"), ChatItem(id: "t", kind: "tool", name: "Read", done: true)], working: true).isEmpty && shown([retry("r1"), ChatItem(id: "t", kind: "tool", name: "Read", done: true)], working: false) == ["r1"], "a retry stays in sight only while nothing has followed it")

        // Traffic runs + Turn.build promotion of incoming conversation notices
        func mail(_ from: String, _ body: String = "Done.") -> String {
            "[Message from Apex conversation: \(from)]\nSource: apex://conversation/\(from.lowercased())\n\n\(body)"
        }
        let turns = Turn.build([
            ChatItem(id: "a", kind: "user", text: mail("One")),
            ChatItem(id: "a1", kind: "tool", name: "Read", isError: false, done: true),
            ChatItem(id: "a2", kind: "tool", name: "Bash", isError: true, done: true),
            ChatItem(id: "b", kind: "user", text: mail("Two")),
            ChatItem(id: "b1", kind: "tool", name: "Edit", isError: false, done: true),
            ChatItem(id: "r1", kind: "text", text: "Visible answer", phase: "final"),
            ChatItem(id: "c", kind: "user", text: mail("Three")),
            ChatItem(id: "d", kind: "user", text: mail("Four", "[ATTENTION] Please confirm")),
            ChatItem(id: "e", kind: "user", text: mail("Five")),
            ChatItem(id: "n1", kind: "notice", text: mail("Six"), tone: "info"),
            ChatItem(id: "n2", kind: "notice", text: mail("Seven"), tone: "info")
        ], working: false)
        let runs = Traffic.runs(turns)
        check(runs["a"]?.ids == ["a", "b"] && runs["a"]?.actions == 3 && runs["a"]?.errors == 1 && runs["a"]?.relayed == true, "consecutive quiet turns fold into one run with summed actions and errors")
        check(runs["c"] == nil && runs["d"] == nil, "single turn before [ATTENTION] and [ATTENTION] itself never fold")
        check(runs["e"]?.ids == ["e", "n1", "n2"] && runs["n1"] == runs["e"], "incoming info notices from other conversations promote into turns and join traffic runs")
        check(Traffic.runs([]).isEmpty, "traffic runs empty cold case")

        // Upgraded Markdown: 4-backtick apex-view, GFM tables (alignments, escaped/code pipes, no outer pipes), task lists, callouts, depth cap, bare conversation links
        let richMd = """
        ````apex-view
        <div>```nested```</div>
        ````

        Name | Score | Formula
        :--- | :---: | ---:
        Alpha | 95 | `a | b`
        Beta \\| 2 | 100

        - [x] Done task
          - Nested child
        - [ ] Open task

        > [!WARNING]
        > Check **carefully**.

        """ + String(repeating: "<details><summary>D</summary>\n", count: 22) + "Deep\n" + String(repeating: "</details>\n", count: 22) + "After"
        let parsedRich = Markdown.parse(richMd)
        check(parsedRich.contains(.view(html: "<div>```nested```</div>", closed: true)), "4-backtick apex-view fence preserves inner triple backticks")
        check(parsedRich.contains(.table(header: ["Name", "Score", "Formula"], alignments: [.leading, .center, .trailing], rows: [["Alpha", "95", "`a | b`"], ["Beta | 2", "100", ""]])), "GFM table supports pipe-less edges, alignments, escaped/code pipes and normalized column counts")
        if let listBlock = parsedRich.first(where: { if case .list = $0 { return true }; return false }),
           case .list(false, let listItems) = listBlock {
            check(listItems.count == 3 && listItems[0].task == true && listItems[1].indent == 1 && listItems[2].task == false, "Markdown parses GFM task lists and normalized nested indents")
        } else { check(false, "Markdown list block parsed") }
        check(parsedRich.contains(.callout(kind: .warning, blocks: [.paragraph("Check **carefully**.")])), "Markdown parses GitHub alert callout blocks")
        func detailsDepth(_ blocks: [MDBlock]) -> Int {
            blocks.map { block in
                if case .details(_, _, let inner) = block { return 1 + detailsDepth(inner) }
                return 0
            }.max() ?? 0
        }
        check(detailsDepth(parsedRich) == Markdown.maxDetailsDepth && parsedRich.last == .paragraph("After"), "details nesting caps at 16 without losing trailing content")
        let inlineConv = Markdown.inline("Open apex://conversation/demo-1 and keep `apex://conversation/demo-2` literal.")
        let linkedUrls = inlineConv.runs.compactMap { $0.link?.absoluteString }
        check(linkedUrls == ["apex://conversation/demo-1"], "Markdown.inline linkifies bare conversation URLs outside inline code")

        // Dictation: the Mac's better text replaces the iPhone's, never a worse or missing one.
        check(DictationRefinement.best(local: "merge la poule request", mac: " Merge la pull request. ") == "Merge la pull request.", "the Mac's transcript wins when it is complete")
        check(DictationRefinement.best(local: "bonjour", mac: nil) == "bonjour" && DictationRefinement.best(local: "bonjour", mac: " \n") == "bonjour", "no Mac answer keeps the iPhone's transcript")
        check(DictationRefinement.best(local: "ajoute un bouton et corrige la page", mac: "Et puis,") == "ajoute un bouton et corrige la page", "a truncated or invented Mac transcript is refused")
        check(DictationRefinement.budget(seconds: -1) == 4 && DictationRefinement.budget(seconds: 40) < 9 && DictationRefinement.budget(seconds: 600) == 25, "the wait for the Mac is bounded")

        // Upgraded Media hints, rate-limit backoff, and 2-column image grid grouping
        check(MediaHints.containsReference("Exported ~/Claude/out/clip.mp4."), "MediaHints catches trailing sentence punctuation after video path")
        check(MediaHints.containsExplicitLink("![Shot](./shot.png)") && !MediaHints.containsExplicitLink("[Web](https://example.com/a.mp4)"), "MediaHints distinguishes explicit local media links from external URLs")
        check(MediaTransfer.retryDelayNanoseconds(attempt: 0) < MediaTransfer.retryDelayNanoseconds(attempt: 4) && MediaTransfer.retryDelayNanoseconds(attempt: 7) == 2_000_000_000, "MediaTransfer backoff grows monotonically for 429 retries")
        let img1 = ConversationMedia(id: Data(repeating: 1, count: 16).base64URL, name: "a.png", kind: .image, mediaType: "image/png", size: 100, width: 400, height: 300, available: true)
        let img2 = ConversationMedia(id: Data(repeating: 2, count: 16).base64URL, name: "b.png", kind: .image, mediaType: "image/png", size: 100, width: 400, height: 300, available: true)
        let vid1 = ConversationMedia(id: Data(repeating: 3, count: 16).base64URL, name: "v.mp4", kind: .video, mediaType: "video/mp4", size: 100, available: true)
        let img3 = ConversationMedia(id: Data(repeating: 4, count: 16).base64URL, name: "c.png", kind: .image, mediaType: "image/png", size: 100, width: 400, height: 300, available: true)
        check(MediaGallerySection.group([]).isEmpty, "MediaGallerySection empty cold case")
        check(MediaGallerySection.group([img1, img2, vid1, img3]) == [.imageGrid([img1, img2]), .single(vid1), .single(img3)], "MediaGallerySection groups 2+ consecutive images into a grid and keeps single images and videos full-width")
    }
}

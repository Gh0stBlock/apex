// The only network path to the Mac (SECURITY.md sections 2 and 6): TLS 1.3 pinned to the Mac's
// key (pin only: no CA, name or expiry trusted), every request signed with K_use, sensitive ones
// with K_sens after a fresh Face ID, no cookies, no cache, no redirects.

import CryptoKit
import Foundation

struct PairingInfo: Codable, Equatable, Sendable {
    var host: String; var port: Int; var pin, deviceId: String; var pairedAt: Double
}

/// A mutation frozen with its exact bytes, operation id and epoch (SECURITY.md section 6): it can be
/// sent again unchanged within the same epoch, and the Mac runs it at most once.
struct PreparedMutation: Codable, Equatable, Sendable {
    var method, target: String; var body: Data; var operationId, epoch: String
}

enum ApexError: LocalizedError, Equatable {
    case offline, server(Int, String), epochChanged, invalidResponse, unpaired

    var errorDescription: String? {
        switch self {
        case .offline: L("Mac injoignable. Vérifie que Tailscale est actif sur l’iPhone.", "Mac unreachable. Check that Tailscale is on on the iPhone.")
        case .unpaired: L("Cet iPhone n’est plus autorisé sur le Mac. Appaire-le à nouveau.", "This iPhone is no longer allowed on the Mac. Pair it again.")
        case .epochChanged: L("Le Mac a redémarré pendant l’envoi. Vérifie la conversation avant de renvoyer.", "The Mac restarted while sending. Check the conversation before resending.")
        case .invalidResponse: L("Réponse inattendue du Mac.", "Unexpected answer from the Mac.")
        case .server(_, let code): ApexError.text(code)
        }
    }

    var code: String { if case .server(_, let c) = self { return c }; return "" }

    /// The Mac checked the request and refused it before running anything: a new attempt is safe.
    var refusedBeforeRunning: Bool {
        guard case .server(_, let c) = self else { return self == .unpaired }
        return Self.refusals.contains(c)
    }

    /// For a resend of the same bytes: excludes state refusals given before operation lookup.
    var refusedOnResend: Bool { refusedBeforeRunning && self != .unpaired && !Self.beforeLookup.contains(code) }

    /// No usable answer (network, epoch, still running): the same bytes may be sent again.
    var noAnswer: Bool { self == .offline || self == .epochChanged || self == .invalidResponse || code == "busy" || code == "in_progress" }

    private static let beforeLookup: Set<String> = ["unauthorized", "clock", "off", "forbidden", "rate_limited", "unavailable"]
    private static let refusals: Set<String> = [
        "lease", "sensitive", "mac_only", "forbidden", "unauthorized", "unguarded", "not_found", "bad_request",
        "too_large", "type", "encoding", "length_required", "method", "host", "held", "switching", "account",
        "account_limited", "confirm_handover", "conflict", "no_limit", "rate_limited", "off", "answers",
        "approval_gone", "approval_changed", "unavailable", "clock", "text", "images", "folder", "model",
        "effort", "mode", "title", "folder_name", "folder_exists", "folder_limit", "folder_refused", "organize_refused"
    ]

    static func text(_ code: String) -> String {
        switch code {
        case "lease": L("Face ID nécessaire pour envoyer.", "Face ID needed to send.")
        case "sensitive": L("Cette action demande Face ID.", "This action needs Face ID.")
        case "mac_only": L("À valider sur le Mac.", "To approve on the Mac.")
        case "unguarded": L("Cette conversation tourne sans garde-fou des connecteurs : relance-la sur le Mac.", "This conversation runs without the connector guard: restart it on the Mac.")
        case "held": L("Cette conversation est ouverte dans une autre app sur le Mac.", "This conversation is open in another app on the Mac.")
        case "approval_gone", "approval_changed": L("Cette demande a changé ou n’est plus en attente.", "This request changed or is no longer pending.")
        case "confirm_handover": L("Le changement de moteur demande une confirmation.", "Switching engine needs a confirmation.")
        case "busy": L("Le Mac est occupé, réessaie dans un instant.", "The Mac is busy, try again in a moment.")
        case "in_progress": L("Déjà en cours.", "Already running.")
        case "rate_limited": L("Trop de demandes, réessaie dans un instant.", "Too many requests, try again in a moment.")
        case "account_limited": L("Ce compte est aussi à sa limite.", "This account is at its limit too.")
        case "no_limit", "account": L("Ce compte ne convient pas ici.", "This account cannot be used here.")
        case "switching": L("Changement de moteur en cours.", "Engine switch in progress.")
        case "text": L("Message vide ou trop long.", "Message empty or too long.")
        case "images": L("Image refusée (4 au plus, 5 Mo chacune).", "Image refused (4 at most, 5 MB each).")
        case "folder": L("Dossier non autorisé.", "Folder not allowed.")
        case "folder_name": L("Choisis un nom de dossier de 1 à 64 caractères.", "Choose a folder name from 1 to 64 characters.")
        case "folder_exists": L("Un dossier porte déjà ce nom.", "A folder with that name already exists.")
        case "folder_limit": L("La limite de 50 dossiers personnalisés est atteinte.", "The limit of 50 custom folders has been reached.")
        case "folder_refused": L("Le Mac a refusé cette modification de dossier.", "The Mac refused this folder change.")
        case "title": L("Choisis un titre de 1 à 200 caractères.", "Choose a title from 1 to 200 characters.")
        case "organize_refused": L("Le Mac a refusé ce rangement : la liste a peut-être changé.", "The Mac refused this change: the list may have changed.")
        case "off": L("L’accès iPhone est coupé sur le Mac.", "iPhone access is off on the Mac.")
        default: L("Le Mac a refusé (détails sur le Mac).", "The Mac refused (details on the Mac).")
        }
    }
}

/// Accepts the server only if it presents exactly one certificate whose P-256 key hashes to the pin.
/// Handles bounded buffered downloads and chunked NDJSON event streaming without byte-by-byte overhead.
final class PinDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let pin: Data
    private let stateLock = NSLock()
    private var buffered: [Int: BufferedTransfer] = [:]
    private var streams: [Int: StreamTransfer] = [:]

    final class BufferedTransfer {
        let limit: Int
        var response: HTTPURLResponse?
        var data = Data()
        var overflowed = false
        let finish: (Result<(Data, HTTPURLResponse), Error>) -> Void
        init(limit: Int, finish: @escaping (Result<(Data, HTTPURLResponse), Error>) -> Void) { self.limit = limit; self.finish = finish }
    }

    final class StreamTransfer {
        var onResponse: ((Result<HTTPURLResponse, Error>) -> Void)?
        var onData: ((Data) -> Void)?
        var onComplete: ((Error?) -> Void)?
        var earlyChunks: [Data] = []
        var completed = false, responseDelivered = false, handlersAttached = false
        var completedError: Error?
    }

    init(pin: Data) { self.pin = pin }

    func registerBuffered(_ id: Int, limit: Int, finish: @escaping (Result<(Data, HTTPURLResponse), Error>) -> Void) {
        stateLock.withLock { buffered[id] = BufferedTransfer(limit: limit, finish: finish) }
    }

    func registerStream(_ id: Int, onResponse: @escaping (Result<HTTPURLResponse, Error>) -> Void) {
        let t = StreamTransfer(); t.onResponse = onResponse
        stateLock.withLock { streams[id] = t }
    }

    func attachStreamHandlers(_ id: Int, onData: @escaping (Data) -> Void, onComplete: @escaping (Error?) -> Void) {
        let (early, done, err): ([Data], Bool, Error?) = stateLock.withLock {
            guard let t = streams[id] else { return ([], true, nil) }
            t.handlersAttached = true
            t.onData = onData; t.onComplete = onComplete
            let chunks = t.earlyChunks; t.earlyChunks = []
            let finished = t.completed, error = t.completedError
            if finished { streams.removeValue(forKey: id) }
            return (chunks, finished, error)
        }
        for c in early { onData(c) }
        if done { onComplete(err) }
    }

    func removeStream(_ id: Int) { _ = stateLock.withLock { streams.removeValue(forKey: id) } }

    /// Testable entry points mirroring URLSession callbacks (used by unit tests without sockets).
    func deliverStreamResponse(_ id: Int, response: HTTPURLResponse) {
        let responder: ((Result<HTTPURLResponse, Error>) -> Void)? = stateLock.withLock {
            guard let t = streams[id], !t.responseDelivered else { return nil }
            t.responseDelivered = true; let cb = t.onResponse; t.onResponse = nil; return cb
        }
        responder?(.success(response))
    }

    func deliverStreamData(_ id: Int, data: Data) {
        let handler: ((Data) -> Void)? = stateLock.withLock {
            guard let t = streams[id] else { return nil }
            if let cb = t.onData { return cb }
            t.earlyChunks.append(data); return nil
        }
        handler?(data)
    }

    func deliverStreamComplete(_ id: Int, error: Error?) {
        let (responder, completer): (((Result<HTTPURLResponse, Error>) -> Void)?, ((Error?) -> Void)?) = stateLock.withLock {
            guard let t = streams[id] else { return (nil, nil) }
            t.completed = true; t.completedError = error
            let r = t.responseDelivered ? nil : t.onResponse
            t.onResponse = nil; t.responseDelivered = true
            let c = t.onComplete; t.onComplete = nil
            // Keep completed stream metadata until attachStreamHandlers or removeStream claims earlyChunks
            // (prevents a fast 401 body from being lost before the caller attaches handlers).
            if !t.handlersAttached && r == nil { return (nil, nil) }
            streams.removeValue(forKey: id)
            return (r, c)
        }
        responder?(.failure(error ?? ApexError.offline))
        completer?(error)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust,
              let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], chain.count == 1,
              let key = SecCertificateCopyKey(chain[0]),
              let attrs = SecKeyCopyAttributes(key) as? [String: Any],
              (attrs[kSecAttrKeyType as String] as? String) == (kSecAttrKeyTypeECSECPrimeRandom as String),
              (attrs[kSecAttrKeySizeInBits as String] as? Int) == 256,
              let point = SecKeyCopyExternalRepresentation(key, nil) as Data?, point.count == 65, point.first == 0x04,
              (Wire.p256SPKIHeader + point).sha256 == pin
        else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse else { completionHandler(.cancel); return }
        if let transfer = stateLock.withLock({ buffered[dataTask.taskIdentifier] }) {
            if http.expectedContentLength > Int64(transfer.limit) { transfer.overflowed = true; completionHandler(.cancel); return }
            transfer.response = http
            if http.expectedContentLength > 0 { transfer.data.reserveCapacity(min(transfer.limit, Int(http.expectedContentLength))) }
            completionHandler(.allow)
            return
        }
        completionHandler(.allow)
        deliverStreamResponse(dataTask.taskIdentifier, response: http)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        var shouldCancel = false
        let isBuffered: Bool = stateLock.withLock {
            guard let transfer = buffered[dataTask.taskIdentifier] else { return false }
            if transfer.data.count + data.count > transfer.limit { transfer.overflowed = true; shouldCancel = true }
            else { transfer.data.append(data) }
            return true
        }
        if isBuffered {
            if shouldCancel { dataTask.cancel() }
            return
        }
        deliverStreamData(dataTask.taskIdentifier, data: data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let transfer = stateLock.withLock({ buffered.removeValue(forKey: task.taskIdentifier) }) {
            if transfer.overflowed { transfer.finish(.failure(ApexError.invalidResponse)) }
            else if let error { transfer.finish(.failure(error)) }
            else if let http = transfer.response { transfer.finish(.success((transfer.data, http))) }
            else { transfer.finish(.failure(ApexError.invalidResponse)) }
            return
        }
        deliverStreamComplete(task.taskIdentifier, error: error)
    }
}

/// Bridges chunked PinDelegate stream callbacks into an AsyncThrowingStream without ever holding
/// its NSLock across `continuation.yield`, `continuation.finish`, or `cancel()` (avoiding re-entrant
/// self-deadlock with `continuation.onTermination` on URLSession's serial delegate queue).
enum EventStreamBridge {
    static func makeStream(
        taskId: Int,
        delegate: PinDelegate,
        bufferingLimit: Int = 2_000,
        recordTransport: @escaping @Sendable (Error) -> Void,
        cancelTask: @escaping @Sendable () -> Void
    ) -> AsyncThrowingStream<EventLine, Error> {
        AsyncThrowingStream(bufferingPolicy: .bufferingOldest(bufferingLimit)) { continuation in
            final class StreamState: @unchecked Sendable {
                let lock = NSLock(), decoder = JSONDecoder()
                var framing = EventFraming(), finished = false
            }
            let state = StreamState()
            continuation.onTermination = { _ in
                state.lock.withLock { state.finished = true }
                delegate.removeStream(taskId)
                cancelTask()
            }
            delegate.attachStreamHandlers(taskId, onData: { chunk in
                let parsed: Result<[EventLine], Error>? = state.lock.withLock {
                    guard !state.finished else { return nil }
                    do {
                        let lines = try state.framing.append(contentsOf: chunk)
                        return .success(try lines.map { try state.decoder.decode(EventLine.self, from: $0) })
                    } catch {
                        state.finished = true
                        return .failure(error)
                    }
                }
                guard let parsed else { return }
                switch parsed {
                case .failure(let error):
                    recordTransport(error)
                    cancelTask()
                    continuation.finish(throwing: error)
                case .success(let items):
                    for item in items {
                        if case .dropped = continuation.yield(item) {
                            let shouldFinish = state.lock.withLock {
                                guard !state.finished else { return false }
                                state.finished = true
                                return true
                            }
                            if shouldFinish {
                                cancelTask()
                                continuation.finish(throwing: ApexError.server(0, "overflow"))
                            }
                            return
                        }
                    }
                }
            }, onComplete: { error in
                enum Completion { case ignore, finish, fail(Error), last(EventLine) }
                let action: Completion = state.lock.withLock {
                    guard !state.finished else { return .ignore }
                    state.finished = true
                    if let error { return .fail(error) }
                    if let line = state.framing.remainder {
                        do { return .last(try state.decoder.decode(EventLine.self, from: line)) }
                        catch { return .fail(error) }
                    }
                    return .finish
                }
                switch action {
                case .ignore: break
                case .finish: continuation.finish()
                case .fail(let error):
                    recordTransport(error)
                    continuation.finish(throwing: error)
                case .last(let item):
                    continuation.yield(item)
                    continuation.finish()
                }
            })
        }
    }
}

final class ApexClient: @unchecked Sendable {
    struct Response { var status: Int; var data: Data; var headers: [AnyHashable: Any] }

    let info: PairingInfo
    let keys: DeviceKeys
    private let pin: Data
    private let lock = NSLock()
    private var _delegate, _streamDelegate: PinDelegate
    private var _session, _streamSession: URLSession
    private var _epoch = ""
    private var _offset: Double = 0
    private var _lastTransportError: String?
    private var _lastURLErrorCode: URLError.Code?
    private var _helloTask: Task<String, Error>?

    var lastTransportError: String? { lock.withLock { _lastTransportError } }
    var lastURLErrorCode: URLError.Code? { lock.withLock { _lastURLErrorCode } }
    var epoch: String { lock.withLock { _epoch } }
    private var base: String { "https://\(info.host):\(info.port)" }

    func recordTransport(_ error: Error) {
        let urlCode = (error as? URLError)?.code
        let text = urlCode.map { "URLError \($0.rawValue)" } ?? { let n = error as NSError; return "\(n.domain) \(n.code)" }()
        lock.withLock { _lastTransportError = text; _lastURLErrorCode = urlCode }
    }

    private static func makeTransport(pin: Data, timeout: TimeInterval) -> (URLSession, PinDelegate) {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = timeout; c.timeoutIntervalForResource = 3600
        c.requestCachePolicy = .reloadIgnoringLocalCacheData; c.urlCache = nil
        c.httpCookieStorage = nil; c.httpShouldSetCookies = false
        c.tlsMinimumSupportedProtocolVersion = .TLSv13; c.waitsForConnectivity = false
        // Well under Mac server.ts MAX_PER_NODE (8) so retiring sessions during resetConnections never hit 429.
        c.httpMaximumConnectionsPerHost = 4
        let del = PinDelegate(pin: pin)
        return (URLSession(configuration: c, delegate: del, delegateQueue: nil), del)
    }

    private func currentTransport() -> (URLSession, PinDelegate) { lock.withLock { (_session, _delegate) } }
    private func currentStreamTransport() -> (URLSession, PinDelegate) { lock.withLock { (_streamSession, _streamDelegate) } }

    init(info: PairingInfo, keys: DeviceKeys) {
        self.info = info; self.keys = keys
        let pin = Data(base64URL: info.pin) ?? Data()
        self.pin = pin
        let (s, d) = Self.makeTransport(pin: pin, timeout: 40)
        let (ss, sd) = Self.makeTransport(pin: pin, timeout: 55)
        _session = s; _delegate = d
        _streamSession = ss; _streamDelegate = sd
    }

    /// Replaces the stream URLSession immediately and retires the request URLSession cleanly
    /// (`finishTasksAndInvalidate` so in-flight user mutations are never aborted) to flush stale
    /// Tailscale sockets, negative DNS entries, or wedged TLS sessions after a network change.
    func resetConnections(cancelRequests: Bool = false) {
        let (oldReq, oldStream, oldHello): (URLSession, URLSession, Task<String, Error>?) = lock.withLock {
            let prevReq = _session, prevStream = _streamSession
            let (s, d) = Self.makeTransport(pin: pin, timeout: 40)
            let (ss, sd) = Self.makeTransport(pin: pin, timeout: 55)
            _session = s; _delegate = d
            _streamSession = ss; _streamDelegate = sd
            // `/v1/hello` is a read-only GET: always drop a wedged hello task so the new session never joins it.
            let prevHello = _helloTask
            _helloTask = nil
            return (prevReq, prevStream, prevHello)
        }
        oldHello?.cancel()
        if cancelRequests { oldReq.invalidateAndCancel() } else { oldReq.finishTasksAndInvalidate() }
        oldStream.invalidateAndCancel()
    }

    func invalidate() {
        let (oldReq, oldStream): (URLSession, URLSession) = lock.withLock {
            _helloTask?.cancel(); _helloTask = nil
            return (_session, _streamSession)
        }
        oldReq.invalidateAndCancel()
        oldStream.invalidateAndCancel()
    }

    static func jsonObject(_ data: Data) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] }
    static func header(_ name: String, in headers: [AnyHashable: Any]) -> String? {
        headers.first { String(describing: $0.key).lowercased() == name }?.value as? String
    }

    // MARK: hello and clock

    @discardableResult
    func hello() async throws -> String {
        let task: Task<String, Error> = lock.withLock {
            if let existing = _helloTask { return existing }
            let t = Task<String, Error> { [weak self] in
                guard let self else { throw ApexError.offline }
                var req = URLRequest(url: URL(string: self.base + "/v1/hello")!)
                req.httpShouldHandleCookies = false
                req.timeoutInterval = 12
                let (data, resp): (Data, HTTPURLResponse)
                do {
                    (data, resp) = try await self.send(req)
                } catch ApexError.offline where self.lastURLErrorCode == .networkConnectionLost {
                    (data, resp) = try await self.send(req)
                }
                guard resp.statusCode == 200, let obj = Self.jsonObject(data),
                      let epoch = obj["epoch"] as? String, let serverTime = obj["serverTime"] as? Double else { throw ApexError.invalidResponse }
                self.lock.withLock { self._epoch = epoch; self._offset = serverTime - Date().timeIntervalSince1970 * 1000 }
                return epoch
            }
            _helloTask = t
            return t
        }
        defer { lock.withLock { if _helloTask == task { _helloTask = nil } } }
        return try await task.value
    }

    private func nowMs() -> Int64 { lock.withLock { Int64(Date().timeIntervalSince1970 * 1000 + _offset) } }

    /// Handles a 401 JSON body (epoch rotation, clock skew, or revocation). Returns true to retry.
    private func handle401(_ data: Data, mutation: Bool, canRetry: Bool) async throws -> Bool {
        let obj = Self.jsonObject(data)
        switch obj?["error"] as? String {
        case "epoch":
            try await hello()
            if mutation { throw ApexError.epochChanged }
            if canRetry { return true }
            throw ApexError.server(401, "epoch")
        case "clock":
            if let serverTime = obj?["serverTime"] as? Double { lock.withLock { _offset = serverTime - Date().timeIntervalSince1970 * 1000 } }
            if canRetry { return true }
            throw ApexError.server(401, "clock")
        default:
            throw ApexError.unpaired
        }
    }

    // MARK: signed requests

    private func send(_ req: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (session, del) = currentTransport()
        let media = req.url?.path.contains("/image/") == true || req.url?.path.contains("/media/") == true
        let limit = media ? 8 * 1024 * 1024 : 16 * 1024 * 1024
        final class CancelBox: @unchecked Sendable {
            let lock = NSLock()
            var task: URLSessionDataTask?
            var cancelled = false
        }
        let box = CancelBox()
        do {
            return try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { continuation in
                    let dataTask = session.dataTask(with: req)
                    del.registerBuffered(dataTask.taskIdentifier, limit: limit) { continuation.resume(with: $0) }
                    let alreadyCancelled: Bool = box.lock.withLock {
                        box.task = dataTask
                        return box.cancelled
                    }
                    if alreadyCancelled { dataTask.cancel() } else { dataTask.resume() }
                }
            } onCancel: {
                let t: URLSessionDataTask? = box.lock.withLock {
                    box.cancelled = true
                    return box.task
                }
                t?.cancel()
            }
        } catch is CancellationError { throw ApexError.offline }
        catch let e as ApexError { throw e }
        catch let u as URLError where u.code == .cancelled { throw ApexError.offline }
        catch { recordTransport(error); throw ApexError.offline }
    }

    /// Builds the signed request. For a sensitive request, Face ID happens BEFORE the timestamp.
    private func signedRequest(_ method: String, _ target: String, body: Data, bodySHA256: String? = nil, contentType: String, sensitive: SensitiveAuthorization?, keyId: String? = nil, prefix: String = "APEX-REQ-1") throws -> URLRequest {
        var req = URLRequest(url: URL(string: base + target)!)
        req.httpMethod = method; req.httpShouldHandleCookies = false
        let epoch = self.epoch
        let fields = Wire.Fields(pin: info.pin, epoch: epoch, deviceId: keyId ?? info.deviceId, method: method, target: target,
                                 bodySHA256: bodySHA256 ?? body.sha256.hex, time: String(nowMs()), nonce: Data.random(16).base64URL)
        for (h, v) in [("X-Apex-Device", fields.deviceId), ("X-Apex-Epoch", epoch), ("X-Apex-Time", fields.time), ("X-Apex-Nonce", fields.nonce),
                       ("X-Apex-Body-SHA256", fields.bodySHA256), ("X-Apex-Sig", try keys.signUse(Wire.signedString(prefix, fields)).base64URL)] {
            req.setValue(v, forHTTPHeaderField: h)
        }
        if let sensitive {
            req.setValue(try keys.signSensitive(Wire.signedString("APEX-SENS-1", fields), with: sensitive).base64URL, forHTTPHeaderField: "X-Apex-Sig-Sens")
        }
        if method == "POST" { req.httpBody = body; req.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        return req
    }

    /// Sends a signed request. Reads retry once after epoch/clock correction or stale keep-alive drop;
    /// mutations never auto-retry or re-sign under a different epoch.
    func request(_ method: String, _ target: String, json: [String: Any]? = nil, raw: Data? = nil, contentType: String = "application/json",
                 sensitive: SensitiveAuthorization? = nil, timeout: TimeInterval? = nil,
                 expectedEpoch: String? = nil, preflight: RequestGate? = nil) async throws -> Response {
        try await ensureEpoch()
        let readCalls = ["/v1/call/setActive", "/v1/call/refresh", "/v1/call/accounts", "/v1/call/aiSearch", "/v1/call/search"]
        let mutation = (target.hasPrefix("/v1/call/") && !readCalls.contains(where: target.hasPrefix)) || target == "/v1/lease"
        let idempotentRead = (method == "GET" || target == "/v1/call/setActive") && !mutation && sensitive == nil
        let body = try raw ?? (json.map { try JSONSerialization.data(withJSONObject: $0) } ?? Data())
        let bodySHA256 = body.sha256.hex
        var attempt = 0
        var retriedStaleSocket = false
        while true {
            attempt += 1
            let auth = attempt == 1 ? sensitive : nil
            try Task.checkCancellation()
            var req: URLRequest
            if preflight != nil || auth != nil {
                // Checking foreground ownership and signing happen in one main-actor turn, after every suspension.
                req = try await MainActor.run {
                    try preflight?.signing(auth != nil)
                    if let expectedEpoch, expectedEpoch != epoch { throw ApexError.epochChanged }
                    return try signedRequest(method, target, body: body, bodySHA256: bodySHA256, contentType: contentType, sensitive: auth)
                }
            } else {
                // Read-only GET / background signing runs off MainActor to avoid Secure Enclave UI hitches.
                if let expectedEpoch, expectedEpoch != epoch { throw ApexError.epochChanged }
                req = try signedRequest(method, target, body: body, bodySHA256: bodySHA256, contentType: contentType, sensitive: nil)
            }
            if let timeout { req.timeoutInterval = timeout }
            try await preflight?.dispatch()
            let (data, resp): (Data, HTTPURLResponse)
            do {
                (data, resp) = try await send(req)
            } catch ApexError.offline where idempotentRead && !retriedStaleSocket && lastURLErrorCode == .networkConnectionLost && !Task.isCancelled {
                // Stale keep-alive socket closed by the Mac right as a read/heartbeat was written: one clean retry with a fresh nonce.
                retriedStaleSocket = true
                attempt -= 1
                continue
            }
            if resp.statusCode == 401 {
                if try await handle401(data, mutation: mutation, canRetry: attempt == 1 && sensitive == nil) { continue }
            }
            guard (200..<300).contains(resp.statusCode) else {
                throw ApexError.server(resp.statusCode, Self.jsonObject(data)?["error"] as? String ?? "failed")
            }
            return Response(status: resp.statusCode, data: data, headers: resp.allHeaderFields)
        }
    }

    func get<T: Decodable>(_ type: T.Type, _ target: String, timeout: TimeInterval? = nil) async throws -> T {
        let r = try await request("GET", target, timeout: timeout)
        do { return try JSONDecoder().decode(T.self, from: r.data) } catch { throw ApexError.invalidResponse }
    }

    @discardableResult
    func call(_ method: String, _ body: [String: Any], sensitive: SensitiveAuthorization? = nil, preflight: RequestGate? = nil) async throws -> [String: Any] {
        try await ensureEpoch()
        return try await perform(try prepare(method, body), sensitive: sensitive, preflight: preflight)
    }

    func ensureEpoch() async throws { if epoch.isEmpty { try await hello() } }

    func prepare(_ method: String, _ json: [String: Any], operationId: String = Data.random(16).base64URL) throws -> PreparedMutation {
        var b = json; b["operationId"] = operationId; b["issuedEpoch"] = epoch
        let target = method == "lease" ? Wire.target(["lease"]) : Wire.target(["call", method])
        return PreparedMutation(method: method, target: target, body: try JSONSerialization.data(withJSONObject: b, options: [.sortedKeys]), operationId: operationId, epoch: epoch)
    }

    @discardableResult
    func perform(_ m: PreparedMutation, sensitive: SensitiveAuthorization? = nil, preflight: RequestGate? = nil) async throws -> [String: Any] {
        guard m.epoch == epoch else { throw ApexError.epochChanged }
        let r = try await request("POST", m.target, raw: m.body, sensitive: sensitive, expectedEpoch: m.epoch, preflight: preflight)
        guard let obj = Self.jsonObject(r.data) else { throw ApexError.invalidResponse }
        if m.method == "start", (obj["conversationId"] as? String)?.isEmpty != false { throw ApexError.invalidResponse }
        return obj
    }

    @discardableResult
    func plainCall(_ method: String, _ body: [String: Any], timeout: TimeInterval? = nil, preflight: RequestGate? = nil) async throws -> [String: Any] {
        Self.jsonObject((try await request("POST", Wire.target(["call", method]), json: body, timeout: timeout, preflight: preflight)).data) ?? [:]
    }

    func openLease(_ auth: SensitiveAuthorization, preflight: RequestGate? = nil) async throws -> String {
        // Fresh epoch first: `auth` is single-use, a stale epoch would waste it.
        try await hello()
        let obj = try await perform(try prepare("lease", [:]), sensitive: auth, preflight: preflight)
        guard let id = obj["leaseId"] as? String else { throw ApexError.invalidResponse }
        return id
    }

    /// Complete approval, accepted only if its bytes hash to the digest the Mac announced.
    func approvalDetail(conversationId: String, approvalId: String) async throws -> (ApprovalDetail, String) {
        let r = try await request("GET", Wire.target(["conv", conversationId, "request", approvalId]))
        let digest = r.data.sha256.hex
        guard Self.header("x-apex-digest", in: r.headers) == digest,
              let detail = try? JSONDecoder().decode(ApprovalDetail.self, from: r.data) else { throw ApexError.invalidResponse }
        return (detail, digest)
    }

    // MARK: event stream

    /// Opens `/v1/events` and yields each line until the stream ends or fails, reading raw network chunks.
    func events(since: Int?, deltas: Bool = false) async throws -> AsyncThrowingStream<EventLine, Error> {
        try await ensureEpoch()
        var query: [(String, String)] = []
        if let since { query.append(("since", String(since))) }
        if deltas { query.append(("deltas", "1")) }
        let req = try signedRequest("GET", Wire.target(["events"], query: query), body: Data(), contentType: "application/json", sensitive: nil)
        let (streamSession, streamDelegate) = currentStreamTransport()
        let dataTask = streamSession.dataTask(with: req), taskId = dataTask.taskIdentifier
        final class HandshakeBox: @unchecked Sendable {
            let lock = NSLock()
            var timedOut = false
        }
        let handshake = HandshakeBox()
        let handshakeTimer = Task {
            try? await Task.sleep(for: .seconds(15))
            guard !Task.isCancelled else { return }
            handshake.lock.withLock { handshake.timedOut = true }
            dataTask.cancel()
        }
        let http: HTTPURLResponse
        do {
            http = try await withTaskCancellationHandler {
                try await withCheckedThrowingContinuation { cont in
                    streamDelegate.registerStream(taskId) { cont.resume(with: $0) }
                    if Task.isCancelled { dataTask.cancel() } else { dataTask.resume() }
                }
            } onCancel: { dataTask.cancel() }
            handshakeTimer.cancel()
        } catch {
            handshakeTimer.cancel()
            streamDelegate.removeStream(taskId); dataTask.cancel()
            let timedOut = handshake.lock.withLock { handshake.timedOut }
            recordTransport(timedOut ? URLError(.timedOut) : error)
            throw ApexError.offline
        }
        if http.statusCode == 401 {
            let body: Data = await withTaskCancellationHandler {
                await withCheckedContinuation { cont in
                    let box = NSLock(); var acc = Data(); var resumed = false
                    streamDelegate.attachStreamHandlers(taskId, onData: { chunk in
                        box.withLock { if acc.count < 512 { acc.append(chunk.prefix(512 - acc.count)) } }
                    }, onComplete: { _ in
                        let done: Data? = box.withLock { guard !resumed else { return nil }; resumed = true; return acc }
                        if let done { cont.resume(returning: done) }
                    })
                }
            } onCancel: { dataTask.cancel() }
            streamDelegate.removeStream(taskId); dataTask.cancel()
            _ = try await handle401(body, mutation: false, canRetry: false)
        }
        guard http.statusCode == 200 else {
            streamDelegate.removeStream(taskId); dataTask.cancel(); throw ApexError.server(http.statusCode, "stream")
        }
        // Bounded: if the app falls behind, the stream ends and reconnects with `since` (no loss).
        return EventStreamBridge.makeStream(
            taskId: taskId,
            delegate: streamDelegate,
            recordTransport: { [weak self] error in self?.recordTransport(error) },
            cancelTask: { dataTask.cancel() }
        )
    }

    // MARK: pairing (before a device id exists)

    static func pair(code: PairingCode, keys: DeviceKeys, name: String, auth: SensitiveAuthorization, preflight: RequestGate) async throws -> (deviceId: String, codeToCompare: String, pollStatus: () async throws -> String?, close: () -> Void) {
        defer { auth.invalidate() }
        let client = ApexClient(info: PairingInfo(host: code.host, port: code.port, pin: code.pin, deviceId: code.pid, pairedAt: 0), keys: keys)
        do { return try await pairSteps(client: client, code: code, keys: keys, name: name, auth: auth, preflight: preflight) }
        catch { client.invalidate(); throw error }
    }

    private static func pairSteps(client: ApexClient, code: PairingCode, keys: DeviceKeys, name: String, auth: SensitiveAuthorization, preflight: RequestGate) async throws -> (deviceId: String, codeToCompare: String, pollStatus: () async throws -> String?, close: () -> Void) {
        try await preflight.dispatch()
        try await client.hello()
        let body = try JSONSerialization.data(withJSONObject: ["v": Wire.version, "pid": code.pid, "name": name, "kUse": keys.useSPKI.base64URL, "kSens": keys.sensSPKI.base64URL, "nonce": Data.random(16).base64URL], options: [.sortedKeys])
        let signed = Wire.pairMacString(body)
        var req = URLRequest(url: URL(string: client.base + "/v1/pair")!)
        req.httpMethod = "POST"; req.httpBody = body
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(Data(HMAC<SHA256>.authenticationCode(for: signed, using: SymmetricKey(data: code.psk))).base64URL, forHTTPHeaderField: "X-Apex-Pair-Mac")
        let (sigUse, sigSens) = try await MainActor.run {
            try preflight.signing(true)
            return (try keys.signUse(signed), try keys.signSensitive(signed, with: auth))
        }
        req.setValue(sigUse.base64URL, forHTTPHeaderField: "X-Apex-Pair-Sig-Use")
        req.setValue(sigSens.base64URL, forHTTPHeaderField: "X-Apex-Pair-Sig-Sens")
        var answer: (Data, HTTPURLResponse)?
        for attempt in 0..<3 {
            do { try await preflight.dispatch(); answer = try await client.send(req); break }
            catch ApexError.offline where attempt < 2 { try await Task.sleep(nanoseconds: 1_500_000_000) }
        }
        guard let (data, resp) = answer else { throw ApexError.offline }
        guard resp.statusCode == 200, let obj = Self.jsonObject(data),
              obj["pid"] as? String == code.pid, let h = obj["H"] as? String, h == body.sha256.hex, let nMac = obj["nMac"] as? String
        else { throw ApexError.server(resp.statusCode, "pair") }
        let sas = Wire.shortAuthString(psk: code.psk, pin: code.pin, pid: code.pid, bodyHash: h, nMac: nMac)
        let poll: () async throws -> String? = {
            let target = Wire.target(["pair", "status"], query: [("i", code.pid)])
            let req = try await MainActor.run {
                try preflight.signing(false)
                return try client.signedRequest("GET", target, body: Data(), contentType: "application/json", sensitive: nil, keyId: code.pid, prefix: "APEX-PAIR-STATUS-1")
            }
            try await preflight.dispatch()
            let (data, resp) = try await client.send(req)
            guard resp.statusCode == 200, let obj = Self.jsonObject(data) else { throw ApexError.server(resp.statusCode, "status") }
            switch obj["state"] as? String {
            case "allowed":
                guard obj["pid"] as? String == code.pid, obj["H"] as? String == h, let id = obj["deviceId"] as? String, Data(base64URL: id)?.count == 16 else { throw ApexError.invalidResponse }
                client.invalidate(); return id
            case "refused": client.invalidate(); throw ApexError.server(403, "refused")
            default: return nil
            }
        }
        return (code.pid, sas, poll, { client.invalidate() })
    }
}

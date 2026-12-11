@preconcurrency import AVFoundation
import Foundation
import FluidAudio
import Speech

// Local only: the network stays off for every mode. Only --install-models turns it on,
// inside ModelInstaller.install.
ModelHub.offlineMode = true
AppLogger.minimumLevel = .error
AppLogger.mirrorsToConsole = false
signal(SIGPIPE, SIG_IGN)

let arguments = Array(CommandLine.arguments.dropFirst())

func option(_ name: String) -> String? {
    guard let index = arguments.firstIndex(of: name), index + 1 < arguments.count else { return nil }
    return arguments[index + 1]
}

func usage() -> Never {
    Diag.log("usage: apex-voice --version | --self-test | --verify-models <dir> | --transcribe-file <audio> --models-dir <dir> [--engine parakeet|apple] | --pipeline-file <audio> --models-dir <dir> [--engine parakeet|apple] [--vad-silence s] [--vad-threshold t] [--stall-ms n] [--queue n] [--fast] | --install-models <dir> | --serve")
    exit(2)
}

/// Keeps the main run loop alive so main-actor work, timers and AppKit/AVFoundation callbacks run.
func runMainLoop() -> Never {
    let keepAlive = Timer(timeInterval: 3600, repeats: true) { _ in }
    RunLoop.main.add(keepAlive, forMode: .default)
    while true { _ = RunLoop.main.run(mode: .default, before: .distantFuture) }
}

/// Runs an async mode on the main actor, then exits with its status.
func runAsync(_ body: @escaping @MainActor () async -> Int32) -> Never {
    Task { @MainActor in
        let status = await body()
        exit(status)
    }
    runMainLoop()
}

func selfTestFields() async -> [String: Any] {
    [
        "speech": SpeechTranscriber.isAvailable ? "available" : "unavailable",
        "localeInstalled": await AppleSpeech.localeInstalled(),
        "model": Brain.available ? "available" : "unavailable",
    ]
}

// MARK: - File modes

@MainActor
func transcribeFileMode() async -> Int32 {
    guard let audio = option("--transcribe-file") else { usage() }
    let engine = option("--engine") ?? "parakeet"
    let url = URL(fileURLWithPath: audio)
    if engine == "apple" {
        let started = ContinuousClock.now
        do {
            let text = try await AppleSpeech.transcribeFile(url)
            Out.emit(["type": "transcript", "text": text, "loadSeconds": 0, "transcribeSeconds": seconds(started.duration(to: .now))])
            return 0
        } catch let error as AppleSpeechError {
            Out.error(error.code, error.errorDescription)
        } catch {
            Out.error("speechUnavailable", error.localizedDescription)
        }
        return 1
    }
    guard engine == "parakeet", let modelsDir = option("--models-dir") else { usage() }
    let root = URL(fileURLWithPath: modelsDir, isDirectory: true)
    do {
        try ModelVerifier.verifyAll(root)
    } catch {
        Out.error("modelMissing", error.localizedDescription)
        return 1
    }
    do {
        let started = ContinuousClock.now
        let asr = try await LocalModels.loadParakeet(root)
        let loaded = ContinuousClock.now
        var decoder = try TdtDecoderState()
        let result = try await asr.transcribe(url, decoderState: &decoder, language: .french)
        Out.emit(["type": "transcript", "text": result.text.trimmingCharacters(in: .whitespacesAndNewlines),
                  "loadSeconds": seconds(started.duration(to: loaded)),
                  "transcribeSeconds": seconds(loaded.duration(to: .now))])
        return 0
    } catch {
        Out.error("modelMissing", "load or transcription failed: \(type(of: error))")
        return 1
    }
}

/// Simulates the live path from a file: same intake queue, same consumer, same processor.
@MainActor
func pipelineFileMode() async -> Int32 {
    guard let audio = option("--pipeline-file") else { usage() }
    let engine = option("--engine") ?? "parakeet"
    let silence = Double(option("--vad-silence") ?? "") ?? 0.512
    let threshold = option("--vad-threshold").flatMap(Float.init)
    let stallMs = Int(option("--stall-ms") ?? "") ?? 0
    let capacity = Int(option("--queue") ?? "") ?? 64
    let fast = arguments.contains("--fast")

    let processor: SpeechProcessor
    if engine == "apple" {
        do { processor = try await AppleProcessor.make() } catch let error as AppleSpeechError {
            Out.error(error.code, error.errorDescription)
            return 1
        } catch {
            Out.error("speechUnavailable", error.localizedDescription)
            return 1
        }
    } else {
        guard engine == "parakeet", let modelsDir = option("--models-dir") else { usage() }
        let root = URL(fileURLWithPath: modelsDir, isDirectory: true)
        do { try ModelVerifier.verifyAll(root) } catch {
            Out.error("modelMissing", error.localizedDescription)
            return 1
        }
        do {
            let vad = try LocalModels.loadVad(root, threshold: threshold)
            let asr = try await LocalModels.loadParakeet(root)
            processor = await ParakeetProcessor(vad: vad, asr: asr, vadSilence: silence)
        } catch {
            Out.error("modelMissing", "load failed: \(type(of: error))")
            return 1
        }
    }

    let samples: [Float]
    do { samples = try AudioConverter().resampleAudioFile(URL(fileURLWithPath: audio)) } catch {
        Out.error("audioFailed", "cannot read audio file")
        return 1
    }
    let source = samples + [Float](repeating: 0, count: Int(intakeSampleRate))  // ~1 s of trailing silence

    let queue = IntakeQueue(capacity: capacity)
    let consumer = Task.detached { await runIntakeConsumer(queue: queue, processor: processor, stallMs: stallMs, flushAtEnd: true) }
    let producer = Task.detached {
        let block = 2048
        let base = nowMs()
        let clock = ContinuousClock()
        let origin = clock.now
        for offset in stride(from: 0, to: source.count, by: block) {
            let chunk = Array(source[offset..<min(offset + block, source.count)])
            let startMs = base + Double(offset) / intakeSampleRate * 1000
            if fast {
                await queue.offerWaiting(chunk, startMs: startMs)
            } else {
                // Real-time pace: a buffer is delivered once its audio would have been recorded.
                let due = origin + .milliseconds(Int(Double(offset + chunk.count) / intakeSampleRate * 1000))
                try? await clock.sleep(until: due)
                queue.offer(chunk, startMs: startMs)
            }
        }
        queue.close()
    }
    await producer.value
    await consumer.value
    Out.emit(["type": "stats", "drops": queue.drops, "rebuilds": 0])
    return 0
}

// MARK: - Serve mode

/// One listening session: capture, intake queue, consumer and call monitoring.
@MainActor
final class LiveSession {
    let options: Request.StartOptions
    let queue = IntakeQueue(capacity: 64)
    let stats = VoiceStats()
    let capture: AudioCapture
    let processor: SpeechProcessor
    private var consumer: Task<Void, Never>?
    private var callTimer: Timer?
    private var statsTimer: Timer?
    private var busyApps: [String] = []
    private var busy = false
    private var callCheckReported = false
    private(set) var listening = false
    var onEnded: (() -> Void)?

    init(options: Request.StartOptions, processor: SpeechProcessor) {
        self.options = options
        self.processor = processor
        self.capture = AudioCapture(queue: queue, stats: stats)
    }

    func begin() {
        let queue = self.queue
        let processor = self.processor
        consumer = Task.detached { await runIntakeConsumer(queue: queue, processor: processor, flushAtEnd: false) }
        capture.onFatal = { [weak self] detail in
            Out.error("audioFailed", "rebuild failed: \(detail)")
            self?.end()
        }
        // First call check happens before the microphone is opened.
        let apps = checkCalls()
        if let apps, !apps.isEmpty {
            busy = true
            busyApps = apps
            Out.emit(["type": "micBusy", "busy": true, "apps": apps])
        }
        if busy, options.pauseDuringCalls {
            Out.emit(["type": "listening", "on": false])
        } else {
            do { try capture.start() } catch {
                Out.error("audioFailed", "start: \(error.localizedDescription)")
                end()
                return
            }
            setListening(true)
        }
        callTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.callTick() }
        }
        statsTimer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.emitStats() }
        }
    }

    private func setListening(_ on: Bool) {
        listening = on
        Out.emit(["type": "listening", "on": on])
    }

    private func emitStats() {
        guard listening else { return }
        Out.emit(["type": "stats", "drops": queue.drops, "rebuilds": stats.rebuilds])
    }

    /// nil when CoreAudio cannot be queried (reported once, listening continues).
    private func checkCalls() -> [String]? {
        do { return try CallDetector.capturingApps() } catch {
            if !callCheckReported {
                callCheckReported = true
                Out.error("audioFailed", "callCheck")
            }
            return nil
        }
    }

    private func callTick() {
        guard let apps = checkCalls() else { return }
        let nowBusy = !apps.isEmpty
        let changed = nowBusy != busy || (nowBusy && apps != busyApps)
        guard changed else { return }
        let wasBusy = busy
        busy = nowBusy
        busyApps = apps
        guard options.pauseDuringCalls else {
            Out.emit(["type": "micBusy", "busy": nowBusy, "apps": apps])
            return
        }
        if nowBusy, !wasBusy {
            capture.stop()
            queue.markGap()
            Out.emit(["type": "micBusy", "busy": true, "apps": apps])
            if listening { setListening(false) }
        } else if nowBusy {
            Out.emit(["type": "micBusy", "busy": true, "apps": apps])
        } else {
            queue.markGap()
            do { try capture.start() } catch {
                Out.emit(["type": "micBusy", "busy": false, "apps": [String]()])
                Out.error("audioFailed", "restart after call: \(error.localizedDescription)")
                end()
                return
            }
            Out.emit(["type": "micBusy", "busy": false, "apps": [String]()])
            setListening(true)
        }
    }

    /// Stops audio and releases the microphone. Safe to call twice.
    func end() {
        callTimer?.invalidate()
        callTimer = nil
        statsTimer?.invalidate()
        statsTimer = nil
        capture.stop()
        queue.cancel()
        consumer = nil
        if listening { setListening(false) }
        let callback = onEnded
        onEnded = nil
        callback?()
    }
}

@MainActor
final class Server {
    private let mouth = Mouth()
    private let brain = BrainQueue()
    private var session: LiveSession?
    private var generation = 0
    private var microphoneDenied = false

    func run() {
        Task { @MainActor in
            var ready: [String: Any] = ["type": "ready", "protocol": protocolVersion, "engine": "parakeet"]
            for (key, value) in await selfTestFields() { ready[key] = value }
            Out.emit(ready)
            LineReader(
                onLine: { data in DispatchQueue.main.async { MainActor.assumeIsolated { self.handle(data) } } },
                onOversized: { Out.error("badRequest", "line too long") },
                onEnd: { DispatchQueue.main.async { MainActor.assumeIsolated { self.shutdown() } } }
            ).start()
        }
    }

    private func handle(_ data: Data) {
        let request: Request
        do { request = try Request.parse(data) } catch Request.ParseError.bad(let detail) {
            Out.error("badRequest", detail)
            return
        } catch {
            Out.error("badRequest", nil)
            return
        }
        switch request {
        case .start(let options): start(options)
        case .stop: stopSession()
        case .speak(let id, let text, let voice): mouth.speak(id: id, text: text, voice: voice)
        case .cancelSpeech: mouth.cancelAll()
        case .sound(let name): mouth.playSound(name)
        case .summarize(let id, let text): Task { await brain.enqueue(id: id, text: text) }
        case .interpret(let id, let text): Task { await brain.enqueueInterpretation(id: id, text: text) }
        case .unknown: break
        }
    }

    private func stopSession() {
        generation += 1
        let current = session
        session = nil
        current?.end()
    }

    private func start(_ options: Request.StartOptions) {
        stopSession()
        mouth.prepareNaturalVoice(modelsDir: options.modelsDir)
        let token = generation
        Task { @MainActor in
            if options.engine == "apple" {
                let status = await withCheckedContinuation { continuation in
                    SFSpeechRecognizer.requestAuthorization { continuation.resume(returning: $0) }
                }
                guard token == generation else { return }
                guard status == .authorized else { Out.error("speechDenied"); return }
                guard SpeechTranscriber.isAvailable else { Out.error("speechUnavailable"); return }
                guard await AppleSpeech.localeInstalled() else { Out.error("localeMissing"); return }
            }
            guard await requestMicrophone() else { Out.error("microphoneDenied"); return }
            guard token == generation else { return }

            let processor: SpeechProcessor
            if options.engine == "apple" {
                do { processor = try await AppleProcessor.make() } catch let error as AppleSpeechError {
                    Out.error(error.code, error.errorDescription)
                    return
                } catch {
                    Out.error("speechUnavailable", error.localizedDescription)
                    return
                }
            } else {
                let root = URL(fileURLWithPath: options.modelsDir, isDirectory: true)
                let loaded: Result<SpeechProcessor, ModelError> = await Task.detached {
                    do { try ModelVerifier.verifyAll(root) } catch let error as ModelError { return .failure(error) } catch {
                        return .failure(ModelError(detail: "verify failed"))
                    }
                    do {
                        let vad = try LocalModels.loadVad(root, threshold: options.vadThreshold)
                        let asr = try await LocalModels.loadParakeet(root)
                        return .success(await ParakeetProcessor(vad: vad, asr: asr, vadSilence: options.vadSilence))
                    } catch {
                        return .failure(ModelError(detail: "load failed: \(type(of: error))"))
                    }
                }.value
                switch loaded {
                case .success(let value): processor = value
                case .failure(let error):
                    Out.error("modelMissing", error.detail)
                    return
                }
            }
            guard token == generation else {
                await processor.discard()
                return
            }
            let live = LiveSession(options: options, processor: processor)
            session = live
            live.onEnded = { [weak live] in
                guard let live, self.session === live else { return }
                self.session = nil
            }
            live.begin()
        }
    }

    /// Microphone permission only. A denial is never retried in this process.
    private func requestMicrophone() async -> Bool {
        if microphoneDenied { return false }
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: return true
        case .denied, .restricted:
            microphoneDenied = true
            return false
        default:
            let granted = await AVCaptureDevice.requestAccess(for: .audio)
            if !granted { microphoneDenied = true }
            return granted
        }
    }

    /// stdin closed: release the microphone and exit within 1 s.
    private func shutdown() {
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.8) { exit(0) }
        stopSession()
        mouth.cancelAll()
        exit(0)
    }
}

// MARK: - Dispatch

guard let mode = arguments.first else { usage() }
switch mode {
case "--version":
    Out.emit(["name": "apex-voice", "protocol": protocolVersion])
    exit(0)
case "--self-test":
    runAsync {
        var fields = await selfTestFields()
        fields["type"] = "selfTest"
        fields["voices"] = Mouth.frenchVoiceCount()
        Out.emit(fields)
        return 0
    }
case "--interpret-text":
    guard let text = option("--interpret-text"), text.count <= 2000 else { usage() }
    runAsync {
        let result = await Brain.interpret(text)
        Out.emit(["type":"interpretation", "isCommand":result?.isCommand ?? false,
                  "command":String((result?.command ?? "").prefix(2000))])
        return 0
    }
case "--synthesize-file":
    guard let rootPath = option("--synthesize-file"), let outputPath = option("--output") else { usage() }
    runAsync {
        do {
            let root = URL(fileURLWithPath: rootPath, isDirectory: true)
            let voiceDir = root.appendingPathComponent(ModelManifest.voiceFolder, isDirectory: true)
            try ModelVerifier.verifyFolder(voiceDir, manifest: ModelManifest.voice, label: ModelManifest.voiceFolder)
            let manager = Supertonic3Manager(directory: root)
            try await manager.initialize()
            let style = try Supertonic3VoiceStyle.load(from: voiceDir.appendingPathComponent("voice_styles/M1.json"))
            let result = try await manager.synthesize(text: "Bonjour. La conversation est prête.", language: "fr", style: style)
            let audio = try AudioWAV.data(from: result.samples, sampleRate: 44_100)
            try audio.write(to: URL(fileURLWithPath: outputPath), options: .atomic)
            Out.emit(["type":"synthesisTest", "bytes":audio.count])
            return 0
        } catch {
            Out.error("audioFailed", "voice synthesis failed: \(type(of: error))")
            return 1
        }
    }
case "--verify-models":
    guard arguments.count == 2 else { usage() }
    do {
        try ModelVerifier.verifyAll(URL(fileURLWithPath: arguments[1], isDirectory: true))
        Out.emit(["type": "verify", "ok": true])
        exit(0)
    } catch {
        Out.emit(["type": "verify", "ok": false, "detail": error.localizedDescription])
        exit(1)
    }
case "--transcribe-file":
    runAsync { await transcribeFileMode() }
case "--pipeline-file":
    runAsync { await pipelineFileMode() }
case "--install-models":
    guard arguments.count == 2 else { usage() }
    let root = URL(fileURLWithPath: arguments[1], isDirectory: true)
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let signalQueue = DispatchQueue(label: "apex-voice.signals")
    let signalSources = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
        let source = DispatchSource.makeSignalSource(signal: number, queue: signalQueue)
        source.setEventHandler { InstallState.shared.interrupt() }
        source.resume()
        return source
    }
    runAsync {
        let result = await ModelInstaller.install(root: root)
        var done: [String: Any] = ["type": "installDone", "ok": result.ok]
        if let detail = result.detail { done["detail"] = detail }
        Out.emit(done)
        withExtendedLifetime(signalSources) {}
        return result.ok ? 0 : 1
    }
case "--install-voice":
    guard arguments.count == 2 else { usage() }
    let root = URL(fileURLWithPath: arguments[1], isDirectory: true)
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let signalQueue = DispatchQueue(label: "apex-voice.tts-signals")
    let signalSources = [SIGTERM, SIGINT].map { number -> DispatchSourceSignal in
        let source = DispatchSource.makeSignalSource(signal: number, queue: signalQueue)
        source.setEventHandler { InstallState.shared.interrupt() }
        source.resume()
        return source
    }
    runAsync {
        let result = await NaturalVoiceInstaller.install(root: root)
        var done: [String: Any] = ["type":"installDone", "ok":result.ok]
        if let detail = result.detail { done["detail"] = detail }
        Out.emit(done)
        withExtendedLifetime(signalSources) {}
        return result.ok ? 0 : 1
    }
case "--serve":
    MainActor.assumeIsolated {
        let server = Server()
        server.run()
        withExtendedLifetime(server) { runMainLoop() }
    }
default:
    usage()
}

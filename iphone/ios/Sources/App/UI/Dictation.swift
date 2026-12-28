// Dictation. On the iPhone first: iOS 26's on-device speech model (SpeechAnalyzer) transcribes live.
// The AAC recording then goes to the user's own Mac, whose engine and dictionary write names and technical
// words better; the iPhone's text stays on screen meanwhile and is kept when the Mac is away, slow or worse
// (Settings > Dictation turns this off). If the local model is unavailable or fails, the Mac transcribes alone,
// whatever that setting. Calls pause capture; leaving the composer or backgrounding retains
// recoverable audio in its protected draft.

import AVFoundation
import Observation
import Speech
import SwiftUI
import UIKit

enum DictationError: Error { case unavailable }

private func normalizedMeterLevel(db: Float) -> Float { max(0, min(1, (db + 50) / 50)) }

/// The on-device recognizer: microphone, format conversion, live results. One use per instance.
@MainActor final class LiveTranscriber {
    private let engine = AVAudioEngine()
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var resultsTask: Task<Void, Never>?
    private var recovery: DictationAudio?
    private var tapInstalled = false
    private var cancelled = false
    private var lastText = ""
    private var recognitionFailed = false
    private let audioOwner = UUID()
    private var frozenAudio: Data?
    private var frozenFrames = 0

    static let vocabulary = Distribution.dictationVocabulary

    static func supported(english: Bool) async -> Locale? {
        guard SpeechTranscriber.isAvailable else { return nil }
        return await SpeechTranscriber.supportedLocale(equivalentTo: Locale(identifier: english ? "en-US" : "fr-FR"))
    }

    func start(locale: Locale, onPreparing: @escaping @MainActor () -> Void, onText: @escaping @MainActor (String) -> Void,
               onLevel: @escaping @MainActor (Float) -> Void, onFailure: @escaping @MainActor () -> Void,
               onDiagnostic: @escaping @MainActor (String) -> Void) async throws {
        let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            onPreparing(); try await request.downloadAndInstall()
        }
        try checkCaptureAllowed()
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { throw DictationError.unavailable }
        try checkCaptureAllowed()
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let context = AnalysisContext(); context.contextualStrings[.general] = Self.vocabulary
        try? await analyzer.setContext(context)
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream(bufferingPolicy: .bufferingOldest(64))
        self.analyzer = analyzer; input = continuation
        // Prepare before accepting microphone buffers so a cold model cannot overflow the bounded input queue.
        onPreparing(); try await analyzer.prepareToAnalyze(in: format); try checkCaptureAllowed()
        let recording = try DictationAudio(format: format); recovery = recording

        let fail: @MainActor (String) -> Void = { [weak self] code in
            guard let self, !self.cancelled, !self.recognitionFailed else { return }
            self.recognitionFailed = true; onDiagnostic(code); onFailure()
        }

        resultsTask = Task { [weak self] in
            var done = ""
            do {
                for try await r in transcriber.results {
                    let t = String(r.text.characters)
                    guard self?.cancelled == false else { return }
                    if r.isFinal { done += t }
                    let current = r.isFinal ? done : done + t
                    self?.lastText = current; onText(current)
                }
            } catch {
                let e = error as NSError; fail("speech results \(e.domain) \(e.code)")
            }
        }
        try await analyzer.start(inputSequence: stream); try checkCaptureAllowed()
        try AudioSessionOwnership.activate(audioOwner, category: .playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
        let node = engine.inputNode, inFormat = node.outputFormat(forBus: 0)
        guard inFormat.sampleRate > 0, let converter = AVAudioConverter(from: inFormat, to: format) else { throw DictationError.unavailable }
        converter.primeMethod = .none
        onDiagnostic("speech audio input \(Int(inFormat.sampleRate)) Hz, analysis \(Int(format.sampleRate)) Hz")
        node.installTap(onBus: 0, bufferSize: 2048, format: inFormat) { buffer, _ in
            if let ch = buffer.floatChannelData?[0], buffer.frameLength > 0 {
                var sum: Float = 0
                for i in 0..<Int(buffer.frameLength) { sum += ch[i] * ch[i] }
                let level = normalizedMeterLevel(db: 20 * log10(max(sqrtf(sum / Float(buffer.frameLength)), 1e-6)))
                Task { @MainActor in onLevel(level) }
            }
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / inFormat.sampleRate) + 64
            guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
            var fed = false, error: NSError?
            converter.convert(to: out, error: &error) { _, status in
                if fed { status.pointee = .noDataNow; return nil }
                fed = true; status.pointee = .haveData; return buffer
            }
            if error == nil, out.frameLength > 0 {
                recording.append(out)
                if case .dropped = continuation.yield(AnalyzerInput(buffer: out)) {
                    continuation.finish(); Task { @MainActor in fail("speech input queue full") }
                }
            } else if let error {
                Task { @MainActor in fail("speech conversion \(error.domain) \(error.code)") }
            }
        }
        tapInstalled = true; engine.prepare(); try engine.start()
    }

    private func checkCaptureAllowed() throws {
        try Task.checkCancellation()
        guard !cancelled, UIApplication.shared.applicationState == .active, UIApplication.shared.isProtectedDataAvailable else { throw CancellationError() }
    }

    func pause() { engine.pause() }

    func resume() throws {
        try checkCaptureAllowed()
        try AudioSessionOwnership.activate(audioOwner)
        try engine.start()
    }

    private func stopAudio() {
        if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
        engine.stop(); AudioSessionOwnership.deactivate(audioOwner)
    }

    /// Close and retain AAC before any analyzer wait. A new capture can own the global session now.
    func stopForFinalization() -> (audio: Data?, frames: Int) {
        stopAudio(); input?.finish()
        if let recovery { frozenFrames = recovery.frameCount; frozenAudio = recovery.finish(); self.recovery = nil }
        return (frozenAudio, frozenFrames)
    }

    func retainCapture() -> (text: String, audio: Data?) {
        let capture = stopForFinalization(); cancelled = true; resultsTask?.cancel()
        return (lastText, capture.audio)
    }

    func finish() async -> (text: String, audio: Data?, frames: Int, failed: Bool) {
        let capture = stopForFinalization()
        let timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(5)) } catch { return }
            guard let self, !self.cancelled else { return }
            self.recognitionFailed = true; await self.analyzer?.cancelAndFinishNow(); self.resultsTask?.cancel()
        }
        defer { timeout.cancel() }
        do { try await analyzer?.finalizeAndFinishThroughEndOfInput() }
        catch { recognitionFailed = true; await analyzer?.cancelAndFinishNow() }
        await resultsTask?.value
        return (lastText.trimmingCharacters(in: .whitespacesAndNewlines), capture.audio, capture.frames, recognitionFailed)
    }

    /// Synchronous ownership handoff: a late analyzer completion must not deactivate a newer mic.
    func cancelCapture() {
        guard !cancelled else { return }
        cancelled = true; stopAudio(); input?.finish()
        recovery?.cancel(); recovery = nil; frozenAudio = nil; resultsTask?.cancel()
    }

    func cancel() async { cancelCapture(); await analyzer?.cancelAndFinishNow() }
}

@MainActor @Observable
final class Dictation {
    enum State { case idle, preparing, recording, transcribing, retained, failed }
    var state: State = .idle
    var paused = false
    var level: Float = 0
    var seconds: Double = 0
    var liveText = ""
    private(set) var onDevice = false
    private var live: LiveTranscriber?
    private var startedAt: Date?
    private var pausedFor: TimeInterval = 0
    private var pausedAt: Date?
    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var observers: [NSObjectProtocol] = []
    private weak var store: AppStore?
    private var url = FileManager.default.temporaryDirectory.appendingPathComponent("apex-dictation-\(UUID().uuidString).m4a")
    /// The Mac's whisper limit is 25 MiB; 10 minutes of 32 kbit/s AAC is about 2.4 MB.
    private static let maxSeconds: Double = 600
    private var pending: Data? { didSet { didChange?() } }
    @ObservationIgnored var didChange: (() -> Void)?
    var pendingAudio: Data? { pending }
    private let audioOwner = UUID()
    private var runID = UUID()
    private var starting: Task<Void, Never>?
    private var finishing: Task<String?, Never>?
    /// The Mac is improving a text that can already be used.
    var refining = false
    private var stopRefining: (() -> Void)?

    func start(store: AppStore) {
        guard state == .idle, store.canAskFaceID, !store.locked else { return }
        self.store = store
        let id = UUID(); runID = id; state = .preparing
        AVAudioApplication.requestRecordPermission { granted in
            Task { @MainActor in
                guard self.runID == id else { return }
                guard granted else { self.state = .idle; store.show(L("Micro refusé : Réglages > Apex > Micro.", "Microphone denied: Settings > Apex > Microphone."), error: true); return }
                guard store.canAskFaceID, !store.locked else { self.cancel(); return }
                self.starting = Task { await self.begin(id: id) }
            }
        }
    }

    private func begin(id: UUID) async {
        liveText = ""; seconds = 0; level = 0; paused = false; pausedFor = 0
        if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
            await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in SFSpeechRecognizer.requestAuthorization { _ in c.resume() } }
        }
        guard canContinue(id) else { if runID == id { cancel() }; return }
        if SFSpeechRecognizer.authorizationStatus() != .denied, let locale = await LiveTranscriber.supported(english: Language.isEnglish) {
            guard canContinue(id) else { if runID == id { cancel() }; return }
            let t = LiveTranscriber(); live = t; state = .preparing; onDevice = true
            do {
                try await t.start(locale: locale,
                                  onPreparing: { [weak self] in if self?.runID == id { self?.state = .preparing } },
                                  onText: { [weak self] text in if self?.runID == id { self?.liveText = text } },
                                  onLevel: { [weak self] l in guard let self, self.runID == id, !self.paused else { return }; self.level = self.level * 0.6 + l * 0.4 },
                                  onFailure: { [weak self] in
                                      guard let self, self.runID == id else { return }
                                      self.onDevice = false
                                      self.store?.show(L("La reconnaissance locale est indisponible. L’enregistrement continue : touche Terminer pour transcrire sur le Mac.", "On-device recognition is unavailable. Recording continues: tap Done to transcribe on the Mac."))
                                  }, onDiagnostic: { [weak self] line in if self?.runID == id { self?.store?.note(line) } })
                guard live === t, canContinue(id) else { await t.cancel(); if runID == id { cancel() }; return }
                activateRecording(); return
            } catch {
                await t.cancel()
                guard live === t, canContinue(id) else { if runID == id { cancel() }; return }
                live = nil; let e = error as NSError; store?.note("on-device dictation unavailable: \(e.domain) \(e.code)")
            }
        }
        guard canContinue(id) else { if runID == id { cancel() }; return }
        beginRecording()
    }

    private func canContinue(_ id: UUID) -> Bool {
        runID == id && !Task.isCancelled && store?.canAskFaceID == true && store?.locked == false
    }

    private func activateRecording() {
        state = .recording; startedAt = Date(); Haptics.light(); observe(); startClock()
    }

    private func beginRecording() {
        onDevice = false
        do {
            try? FileManager.default.removeItem(at: url)
            url = FileManager.default.temporaryDirectory.appendingPathComponent("apex-dictation-\(UUID().uuidString).m4a")
            try AudioSessionOwnership.activate(audioOwner, category: .playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
            let r = try AVAudioRecorder(url: url, settings: [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000])
            r.isMeteringEnabled = true
            guard r.record(forDuration: Self.maxSeconds) else { throw CocoaError(.fileWriteUnknown) }
            recorder = r; activateRecording()
        } catch {
            store?.show(L("Micro indisponible.", "Microphone unavailable."), error: true); cancel()
        }
    }

    private func startClock() {
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, !self.paused, let start = self.startedAt else { return }
                self.seconds = Date().timeIntervalSince(start) - self.pausedFor
                if self.seconds >= Self.maxSeconds { self.pause(); return }
                if let r = self.recorder {
                    r.updateMeters()
                    self.level = self.level * 0.6 + normalizedMeterLevel(db: r.averagePower(forChannel: 0)) * 0.4
                }
            }
        }
    }

    private func observe() {
        let nc = NotificationCenter.default
        observers = [
            nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] n in
                let began = (n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt) == AVAudioSession.InterruptionType.began.rawValue
                MainActor.assumeIsolated { if began { self?.pause() } }
            },
            nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.pause() }
            }
        ]
    }

    func pause() {
        guard state == .recording, !paused else { return }
        if let live { live.pause() } else { recorder?.pause() }
        paused = true; pausedAt = Date(); level = 0
    }

    func resume() {
        guard state == .recording, paused, store?.canAskFaceID == true, store?.locked == false else { return }
        do {
            if let live { try live.resume() } else {
                try AudioSessionOwnership.activate(audioOwner)
                guard recorder?.record() == true else { return }
            }
            if let at = pausedAt { pausedFor += Date().timeIntervalSince(at) }
            paused = false; Haptics.light()
        } catch {}
    }

    private func teardown() {
        timer?.invalidate(); timer = nil
        observers.forEach(NotificationCenter.default.removeObserver); observers = []
        recorder?.stop(); recorder = nil; paused = false
        AudioSessionOwnership.deactivate(audioOwner)
    }

    func retainForDraft() -> String? {
        guard state == .recording || state == .preparing else { return nil }
        runID = UUID(); starting?.cancel(); starting = nil
        let transcriber = live, capture = transcriber?.retainCapture()
        teardown(); live = nil
        if let transcriber { Task { await transcriber.cancel() } }
        pending = capture?.audio ?? boundedRecording()
        try? FileManager.default.removeItem(at: url)
        let text = capture?.text ?? liveText
        liveText = ""; onDevice = false; state = pending == nil ? .idle : .retained
        return pending == nil && !text.isEmpty ? text : nil
    }

    private func boundedRecording() -> Data? {
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 0, size <= 25 * 1024 * 1024 else { return nil }
        return try? Data(contentsOf: url)
    }

    func restoreAudio(_ data: Data?) {
        guard state == .idle, let data, !data.isEmpty, data.count <= 25 * 1024 * 1024 else { return }
        pending = data; onDevice = false; state = .retained
    }

    func cancel() {
        runID = UUID(); starting?.cancel(); starting = nil; finishing?.cancel(); finishing = nil
        stopRefining?(); stopRefining = nil; refining = false
        teardown()
        if let t = live { live = nil; t.cancelCapture(); Task { await t.cancel() } }
        try? FileManager.default.removeItem(at: url)
        pending = nil; liveText = ""; state = .idle
    }

    private func runFinishing(_ work: @escaping @MainActor (UUID) async -> String?) async -> String? {
        state = .transcribing
        let id = runID
        let task = Task { await work(id) }
        finishing = task
        let result = await task.value
        if runID == id { finishing = nil }
        return result
    }

    func retry(store owner: AppStore? = nil) async -> String? {
        if let owner { store = owner }
        guard state == .failed || state == .retained, let data = pending, let store, store.canAskFaceID, !store.locked else { return nil }
        return await runFinishing { await self.transcribeOnMac(data, store: store, id: $0) }
    }

    private func transcribeOnMac(_ data: Data, store: AppStore, id: UUID) async -> String? {
        guard id == runID, !Task.isCancelled else { return nil }
        state = .transcribing; Haptics.light()
        let result = await store.transcribe(data)
        guard id == runID else { return nil }
        if result == .failed || result == .cancelled {
            pending = data; state = result == .failed ? .failed : .retained; return nil
        }
        pending = nil; state = .idle
        if case .text(let text) = result { Haptics.success(); return text }
        return nil
    }

    func finish() async -> String? {
        guard state == .recording else { return nil }
        return await runFinishing { await self.finishRecording(id: $0) }
    }

    private func refined(_ local: String, audio: Data?, id: UUID) async -> String {
        guard let audio, let store, AppStore.refinesDictation, store.online else { return local }
        let limit = DictationRefinement.budget(seconds: seconds)
        liveText = local; refining = true
        // Whichever comes first: the Mac's text, the time limit, "Use this text" or a cancelled dictation.
        let (answers, wait) = AsyncStream<String?>.makeStream()
        let request = Task { wait.yield(await store.refineTranscription(audio, within: limit)); wait.finish() }
        let deadline = Task { try? await Task.sleep(for: .seconds(limit)); wait.finish() }
        let stop = { request.cancel(); deadline.cancel(); wait.finish() }
        stopRefining = stop
        var mac: String?
        for await answer in answers { mac = answer; break }
        stop()
        if id == runID { stopRefining = nil; refining = false }
        return DictationRefinement.best(local: local, mac: mac)
    }

    /// "Use this text": stop waiting for the Mac.
    func keepLocalText() { stopRefining?() }

    private func finishRecording(id: UUID) async -> String? {
        guard id == runID, !Task.isCancelled else { return nil }
        if let t = live {
            state = .transcribing; teardown()
            pending = t.stopForFinalization().audio
            let result = await t.finish()
            guard id == runID else { return nil }
            live = nil; liveText = ""
            store?.note("dictation local frames \(result.frames), text \(result.text.isEmpty ? "empty" : "present"), failed \(result.failed)")
            if !result.failed, !result.text.isEmpty {
                let text = await refined(result.text, audio: result.audio, id: id)
                guard id == runID else { return nil }
                liveText = ""; pending = nil; state = .idle; Haptics.success(); return text
            }
            if let audio = result.audio, let store {
                onDevice = false; store.note("dictation fallback to Mac, audio bytes \(audio.count)")
                let text = await transcribeOnMac(audio, store: store, id: id)
                // The Mac heard nothing: what the iPhone caught before it failed is still worth keeping.
                return text ?? (id == runID && state == .idle && !result.text.isEmpty ? result.text : nil)
            }
            state = .idle
            if !result.text.isEmpty { return result.text }
            store?.show(result.frames == 0
                ? L("Aucun audio reçu du micro. Réessaie la dictée.", "No microphone audio received. Try dictation again.")
                : L("La reconnaissance vocale a échoué. Réessaie la dictée.", "Speech recognition failed. Try dictation again."), error: true)
            return nil
        }
        let duration = seconds; teardown()
        defer { try? FileManager.default.removeItem(at: url) }
        guard duration > 0.4, let data = boundedRecording(), !data.isEmpty, let store else { state = .idle; return nil }
        pending = data
        return await transcribeOnMac(data, store: store, id: id)
    }
}

struct DictationBar: View {
    @Environment(AppStore.self) private var store
    let dictation: Dictation
    let done: (String?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 12) {
                Button { dictation.cancel() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                    .accessibilityLabel(L("Annuler la dictée", "Cancel dictation"))
                    .accessibilityIdentifier("dictation.cancel")
                switch dictation.state {
                case .failed:
                    Text(L("La transcription a échoué. Ton audio est gardé.", "Transcription failed. Your audio is kept.")).font(.footnote).foregroundStyle(Theme.danger).lineLimit(2)
                case .retained:
                    Text(L("Audio gardé dans ce brouillon.", "Audio kept in this draft.")).font(.footnote).foregroundStyle(Theme.muted).lineLimit(2)
                case .transcribing:
                    ProgressView().controlSize(.small)
                    Text(dictation.refining ? L("Relecture par ton Mac…", "Your Mac is improving it…") : dictation.onDevice ? L("Finalisation sur l’iPhone…", "Finishing on the iPhone…") : L("Transcription sur le Mac…", "Transcribing on the Mac…")).font(.footnote).foregroundStyle(Theme.muted).lineLimit(1).layoutPriority(1)
                case .preparing:
                    ProgressView().controlSize(.small)
                    Text(L("Préparation du micro et de la dictée…", "Preparing the microphone and dictation…")).font(.footnote).foregroundStyle(Theme.muted).lineLimit(2)
                default:
                    if dictation.paused {
                        Button { dictation.resume() } label: { Label(L("En pause, reprendre", "Paused, resume"), systemImage: "mic.fill").font(.footnote).frame(minHeight: 44) }
                    } else {
                        Circle().fill(Theme.danger).frame(width: 8, height: 8)
                        Capsule().fill(Theme.accent.opacity(0.5)).frame(width: 30 + CGFloat(dictation.level) * 120, height: 6)
                            .animation(.linear(duration: 0.1), value: dictation.level)
                        Text(String(format: "%d:%02d", Int(dictation.seconds) / 60, Int(dictation.seconds) % 60)).font(.footnote.monospacedDigit()).foregroundStyle(Theme.muted)
                    }
                }
                Spacer()
                Button {
                    if dictation.refining { dictation.keepLocalText(); return }
                    Task { done(dictation.state == .failed || dictation.state == .retained ? await dictation.retry(store: store) : await dictation.finish()) }
                } label: {
                    Text(dictation.refining ? L("Garder ce texte", "Use this text") : dictation.state == .retained ? L("Transcrire", "Transcribe") : dictation.state == .failed ? L("Réessayer", "Retry") : L("Terminer", "Done"))
                        .font(.footnote.weight(.semibold)).lineLimit(1).fixedSize().frame(minHeight: 44)
                }
                .disabled(!dictation.refining && (dictation.state == .transcribing || dictation.state == .preparing))
                .accessibilityIdentifier("dictation.done")
            }
            if dictation.onDevice || dictation.refining, !dictation.liveText.isEmpty {
                Text(dictation.liveText).font(.body).foregroundStyle(Theme.text).lineLimit(4).truncationMode(.head)
                    .frame(maxWidth: .infinity, alignment: .leading).contentTransition(.opacity)
                    .animation(.easeOut(duration: 0.12), value: dictation.liveText)
            }
        }
        .foregroundStyle(Theme.text).frame(minHeight: 30)
    }
}

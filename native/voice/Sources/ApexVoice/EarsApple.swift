@preconcurrency import AVFoundation
import Foundation
import Speech

enum AppleSpeech {
    static let locale = Locale(identifier: "fr-FR")

    static func localeInstalled() async -> Bool {
        await SpeechTranscriber.installedLocales.contains { $0.identifier(.bcp47) == "fr-FR" }
    }

    static func makeTranscriber(volatile: Bool) -> SpeechTranscriber {
        SpeechTranscriber(locale: locale, transcriptionOptions: [],
                          reportingOptions: volatile ? [.volatileResults] : [], attributeOptions: [])
    }

    /// File transcription with the on-device SpeechTranscriber. Never downloads assets.
    static func transcribeFile(_ url: URL) async throws -> String {
        guard SpeechTranscriber.isAvailable else { throw AppleSpeechError.unavailable }
        guard await localeInstalled() else { throw AppleSpeechError.localeMissing }
        let transcriber = makeTranscriber(volatile: false)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let file = try AVAudioFile(forReading: url)
        let results = Task { () throws -> String in
            var text = ""
            for try await result in transcriber.results where result.isFinal {
                text += String(result.text.characters)
            }
            return text
        }
        try await analyzer.start(inputAudioFile: file, finishAfterFile: true)
        return try await results.value.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

enum AppleSpeechError: LocalizedError {
    case unavailable
    case localeMissing
    case format
    var code: String {
        switch self {
        case .unavailable, .format: "speechUnavailable"
        case .localeMissing: "localeMissing"
        }
    }
    var errorDescription: String? {
        switch self {
        case .unavailable: "SpeechTranscriber unavailable"
        case .localeMissing: "fr-FR speech model not installed"
        case .format: "no compatible audio format"
        }
    }
}

/// Throttles partial lines to at most 7 per second. Suppressed text is not lost: the latest
/// one is sent when the interval ends, unless a final result arrived first.
final class PartialThrottle: @unchecked Sendable {
    private let lock = NSLock()
    private let interval = 1000.0 / 7.0
    private var last = 0.0
    private var pending: String?
    private var flushScheduled = false

    func submit(_ text: String) {
        lock.lock()
        let now = nowMs()
        if now - last >= interval {
            last = now
            pending = nil
            lock.unlock()
            Out.emit(["type": "partial", "text": text])
            return
        }
        pending = text
        let schedule = !flushScheduled
        flushScheduled = true
        let delay = interval - (now - last)
        lock.unlock()
        if schedule {
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(Int(delay.rounded(.up)))) { [weak self] in self?.flush() }
        }
    }

    /// A final result supersedes any pending partial.
    func clear() { lock.lock(); pending = nil; lock.unlock() }

    private func flush() {
        lock.lock()
        flushScheduled = false
        guard let text = pending else { lock.unlock(); return }
        pending = nil
        last = nowMs()
        lock.unlock()
        Out.emit(["type": "partial", "text": text])
    }
}

/// Apple SpeechAnalyzer engine fed from the same 16 kHz intake as Parakeet.
/// Final results become utterances, volatile results become throttled partials.
final class AppleProcessor: SpeechProcessor {
    private final class Run {
        let analyzer: SpeechAnalyzer
        let input: AsyncStream<AnalyzerInput>.Continuation
        let results: Task<Void, Never>
        let baseMs: Double
        init(analyzer: SpeechAnalyzer, input: AsyncStream<AnalyzerInput>.Continuation, results: Task<Void, Never>, baseMs: Double) {
            self.analyzer = analyzer
            self.input = input
            self.results = results
            self.baseMs = baseMs
        }
    }

    private let format: AVAudioFormat
    private let intakeFormat: AVAudioFormat
    private var converter: AVAudioConverter?
    private var run: Run?
    private let throttle = PartialThrottle()

    private init(format: AVAudioFormat) {
        self.format = format
        self.intakeFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: intakeSampleRate, channels: 1, interleaved: false)!
        if format != intakeFormat { converter = AVAudioConverter(from: intakeFormat, to: format) }
    }

    static func make() async throws -> AppleProcessor {
        guard SpeechTranscriber.isAvailable else { throw AppleSpeechError.unavailable }
        guard await AppleSpeech.localeInstalled() else { throw AppleSpeechError.localeMissing }
        let probe = AppleSpeech.makeTranscriber(volatile: true)
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [probe]) else { throw AppleSpeechError.format }
        let processor = AppleProcessor(format: format)
        if processor.format != processor.intakeFormat, processor.converter == nil { throw AppleSpeechError.format }
        return processor
    }

    private func startRun(baseMs: Double) async throws -> Run {
        let transcriber = AppleSpeech.makeTranscriber(volatile: true)
        let analyzer = SpeechAnalyzer(modules: [transcriber])
        let (stream, continuation) = AsyncStream<AnalyzerInput>.makeStream()
        try await analyzer.start(inputSequence: stream)
        let throttle = self.throttle
        let results = Task.detached {
            var inSpeech = false
            do {
                for try await result in transcriber.results {
                    if Task.isCancelled { break }
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    let start = baseMs + result.range.start.seconds * 1000
                    if !inSpeech, !text.isEmpty {
                        inSpeech = true
                        Out.emit(["type": "speechStart", "at": start.rounded()])
                    }
                    if result.isFinal {
                        throttle.clear()
                        let end = baseMs + CMTimeRangeGetEnd(result.range).seconds * 1000
                        if inSpeech { Out.emit(["type": "speechEnd", "at": end.rounded()]) }
                        inSpeech = false
                        emitUtterance(text, startedAt: start, endedAt: end)
                    } else if !text.isEmpty {
                        throttle.submit(String(text.prefix(8000)))
                    }
                }
            } catch {
                if !Task.isCancelled { Diag.log("apple results failed: \(type(of: error))") }
            }
        }
        return Run(analyzer: analyzer, input: continuation, results: results, baseMs: baseMs)
    }

    func process(_ chunk: AudioChunk) async {
        if chunk.gapBefore, let old = run {
            // Lost audio: drop the in-progress result instead of gluing words across the gap.
            run = nil
            old.input.finish()
            old.results.cancel()
            await old.analyzer.cancelAndFinishNow()
        }
        if run == nil {
            do { run = try await startRun(baseMs: chunk.startMs) } catch {
                Diag.log("apple analyzer start failed: \(type(of: error))")
                return
            }
        }
        guard let run, let buffer = convert(chunk.samples) else { return }
        run.input.yield(AnalyzerInput(buffer: buffer))
    }

    private func convert(_ samples: [Float]) -> AVAudioPCMBuffer? {
        guard let source = AVAudioPCMBuffer(pcmFormat: intakeFormat, frameCapacity: AVAudioFrameCount(samples.count)) else { return nil }
        source.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        guard let converter else { return source }
        let capacity = AVAudioFrameCount(Double(samples.count) * format.sampleRate / intakeSampleRate) + 64
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        converter.convert(to: output, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return source
        }
        guard error == nil, output.frameLength > 0 else { return nil }
        return output
    }

    func finish() async {
        guard let run else { return }
        self.run = nil
        run.input.finish()
        do { try await run.analyzer.finalizeAndFinishThroughEndOfInput() } catch {
            Diag.log("apple finalize failed: \(type(of: error))")
        }
        await run.results.value
    }

    func discard() async {
        guard let run else { return }
        self.run = nil
        run.input.finish()
        run.results.cancel()
        await run.analyzer.cancelAndFinishNow()
    }
}

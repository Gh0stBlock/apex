import Foundation
import FluidAudio

/// Emits an utterance line. Empty transcripts are skipped. Text never goes to stderr.
func emitUtterance(_ text: String, startedAt: Double, endedAt: Double) {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    // Skip empty or punctuation-only results.
    guard clean.unicodeScalars.contains(where: { CharacterSet.alphanumerics.contains($0) }) else { return }
    let echo = EchoLedger.shared.overlaps(start: startedAt, end: endedAt)
    Out.emit([
        "type": "utterance",
        "id": UUID().uuidString.lowercased(),
        "text": String(clean.prefix(8000)),
        "startedAt": startedAt.rounded(),
        "endedAt": endedAt.rounded(),
        "echo": echo,
    ])
}

/// Serial Parakeet worker so VAD keeps consuming audio while a segment is transcribed.
final class ParakeetTranscriber: @unchecked Sendable {
    private struct Job {
        let samples: [Float]
        let startedAt: Double
        let endedAt: Double
    }

    private let continuation: AsyncStream<Job>.Continuation
    private let task: Task<Void, Never>

    init(asr: AsrManager) {
        let (stream, continuation) = AsyncStream<Job>.makeStream()
        self.continuation = continuation
        task = Task.detached {
            for await job in stream {
                if Task.isCancelled { break }
                var samples = job.samples
                // Parakeet rejects very short input; pad to one second of silence.
                if samples.count < 16_000 { samples += [Float](repeating: 0, count: 16_000 - samples.count) }
                do {
                    var decoder = try TdtDecoderState()
                    let result = try await asr.transcribe(samples, decoderState: &decoder, language: .french)
                    if Task.isCancelled { break }
                    emitUtterance(result.text, startedAt: job.startedAt, endedAt: job.endedAt)
                } catch {
                    Diag.log("transcription failed: \(type(of: error))")
                }
            }
        }
    }

    func submit(_ samples: [Float], startedAt: Double, endedAt: Double) {
        continuation.yield(Job(samples: samples, startedAt: startedAt, endedAt: endedAt))
    }

    /// Waits for every submitted segment to be transcribed.
    func drain() async {
        continuation.finish()
        await task.value
    }

    func cancel() {
        continuation.finish()
        task.cancel()
    }
}

/// Silero streaming VAD + Parakeet Ultra. Used identically by the live path and --pipeline-file.
final class ParakeetProcessor: SpeechProcessor {
    static let vadChunk = 4096
    static let chunkMs = Double(vadChunk) / intakeSampleRate * 1000
    static let prerollSamples = 4800  // 300 ms
    static let maxPartSamples = 20 * 16_000

    private let vad: VadManager
    private let transcriber: ParakeetTranscriber
    private let segmentation: VadSegmentationConfig
    private var vadState: VadStreamState
    private var pending: [Float] = []
    private var pendingStartMs = 0.0
    private var preroll: [Float] = []
    private var active = false
    private var part: [Float] = []
    private var partStartMs = 0.0
    private var lastChunkEndMs = 0.0

    init(vad: VadManager, asr: AsrManager, vadSilence: Double) async {
        self.vad = vad
        self.transcriber = ParakeetTranscriber(asr: asr)
        var segmentation = VadSegmentationConfig.default
        segmentation.minSilenceDuration = vadSilence
        self.segmentation = segmentation
        self.vadState = await vad.makeStreamState()
    }

    func process(_ chunk: AudioChunk) async {
        if chunk.gapBefore { await resetAfterGap() }
        if pending.isEmpty { pendingStartMs = chunk.startMs }
        pending.append(contentsOf: chunk.samples)
        while pending.count >= Self.vadChunk {
            let samples = Array(pending.prefix(Self.vadChunk))
            pending.removeFirst(Self.vadChunk)
            let start = pendingStartMs
            pendingStartMs += Self.chunkMs
            await step(samples, startMs: start)
        }
    }

    private func step(_ samples: [Float], startMs: Double) async {
        let endMs = startMs + Self.chunkMs
        lastChunkEndMs = endMs
        let result: VadStreamResult
        do {
            result = try await vad.processStreamingChunk(samples, state: vadState, config: segmentation)
        } catch {
            Diag.log("vad failed: \(type(of: error))")
            await resetAfterGap()
            return
        }
        vadState = result.state
        if result.event?.isStart == true, !active {
            active = true
            part = preroll + samples
            partStartMs = startMs - Double(preroll.count) / intakeSampleRate * 1000
            Out.emit(["type": "speechStart", "at": partStartMs.rounded()])
        } else if active {
            part.append(contentsOf: samples)
        }
        preroll.append(contentsOf: samples)
        if preroll.count > Self.prerollSamples { preroll.removeFirst(preroll.count - Self.prerollSamples) }

        guard active else { return }
        if result.event?.isEnd == true {
            active = false
            Out.emit(["type": "speechEnd", "at": endMs.rounded()])
            if !part.isEmpty { transcriber.submit(part, startedAt: partStartMs, endedAt: endMs) }
            part = []
        } else if part.count >= Self.maxPartSamples {
            // Long speech: transcribe this part now and keep listening to the same speech.
            transcriber.submit(part, startedAt: partStartMs, endedAt: endMs)
            part = []
            partStartMs = endMs
        }
    }

    /// Lost audio: never glue words across the gap. The partial segment is discarded.
    private func resetAfterGap() async {
        if active {
            Out.emit(["type": "speechEnd", "at": lastChunkEndMs.rounded()])
        }
        active = false
        part = []
        pending = []
        preroll = []
        vadState = await vad.makeStreamState()
    }

    func finish() async {
        if !pending.isEmpty {
            let start = pendingStartMs
            let padded = pending + [Float](repeating: 0, count: Self.vadChunk - pending.count)
            pending = []
            await step(padded, startMs: start)
        }
        if active {
            active = false
            Out.emit(["type": "speechEnd", "at": lastChunkEndMs.rounded()])
            if !part.isEmpty { transcriber.submit(part, startedAt: partStartMs, endedAt: lastChunkEndMs) }
            part = []
        }
        await transcriber.drain()
    }

    func discard() async {
        active = false
        part = []
        pending = []
        transcriber.cancel()
    }
}

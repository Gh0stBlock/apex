@preconcurrency import AVFoundation
import AppKit
import Foundation

/// 16 kHz mono audio handed from the capture side to the speech side.
struct AudioChunk {
    let samples: [Float]
    /// Epoch milliseconds of the first sample.
    let startMs: Double
    /// True when audio was lost (queue overflow or engine rebuild) right before this chunk.
    let gapBefore: Bool
}

let intakeSampleRate = 16_000.0

/// Bounded hand-off between the audio thread and the speech consumer. When it is full the
/// NEW buffer is dropped and counted, and the next accepted buffer is flagged as following
/// a gap so the consumer never glues words across lost audio. It never finishes on overflow.
final class IntakeQueue: @unchecked Sendable {
    private let lock = NSLock()
    private let capacity: Int
    private var items: [AudioChunk] = []
    private var waiter: CheckedContinuation<AudioChunk?, Never>?
    private var closed = false
    private var pendingGap = false
    private var dropCount = 0

    init(capacity: Int) { self.capacity = max(1, capacity) }

    var drops: Int { lock.lock(); defer { lock.unlock() }; return dropCount }

    /// Non-blocking. Returns false when the buffer was dropped.
    @discardableResult
    func offer(_ samples: [Float], startMs: Double) -> Bool {
        lock.lock()
        if closed { lock.unlock(); return false }
        if waiter == nil, items.count >= capacity {
            dropCount += 1
            pendingGap = true
            lock.unlock()
            return false
        }
        let chunk = AudioChunk(samples: samples, startMs: startMs, gapBefore: pendingGap)
        pendingGap = false
        if let waiter {
            self.waiter = nil
            lock.unlock()
            waiter.resume(returning: chunk)
        } else {
            items.append(chunk)
            lock.unlock()
        }
        return true
    }

    /// Back-pressured variant used by the --fast file simulation.
    func offerWaiting(_ samples: [Float], startMs: Double) async {
        while true {
            if !isFull() { offer(samples, startMs: startMs); return }
            try? await Task.sleep(for: .milliseconds(2))
        }
    }

    private func isFull() -> Bool {
        lock.lock(); defer { lock.unlock() }
        return !closed && waiter == nil && items.count >= capacity
    }

    /// Marks a discontinuity (engine rebuild, capture restart).
    func markGap() { lock.lock(); pendingGap = true; lock.unlock() }

    func next() async -> AudioChunk? {
        await withCheckedContinuation { (continuation: CheckedContinuation<AudioChunk?, Never>) in
            lock.lock()
            if !items.isEmpty {
                let chunk = items.removeFirst()
                lock.unlock()
                continuation.resume(returning: chunk)
            } else if closed {
                lock.unlock()
                continuation.resume(returning: nil)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }

    /// Ends the consumer after the queued buffers are drained.
    func close() {
        lock.lock()
        closed = true
        let pending = waiter
        waiter = nil
        lock.unlock()
        pending?.resume(returning: nil)
    }

    /// Ends the consumer now, discarding queued audio.
    func cancel() {
        lock.lock()
        closed = true
        items.removeAll()
        let pending = waiter
        waiter = nil
        lock.unlock()
        pending?.resume(returning: nil)
    }
}

/// Counters reported in `stats` lines.
final class VoiceStats: @unchecked Sendable {
    private let lock = NSLock()
    private var rebuildCount = 0
    func addRebuild() { lock.lock(); rebuildCount += 1; lock.unlock() }
    var rebuilds: Int { lock.lock(); defer { lock.unlock() }; return rebuildCount }
}

/// Intervals during which Jarvis itself was speaking, used to flag echo utterances.
final class EchoLedger: @unchecked Sendable {
    static let shared = EchoLedger()
    static let tailMs = 400.0
    private let lock = NSLock()
    private var intervals: [(key: String, start: Double, end: Double?)] = []

    func began(_ key: String, at start: Double) {
        lock.lock(); defer { lock.unlock() }
        let horizon = start - 10 * 60 * 1000
        intervals.removeAll { ($0.end ?? .infinity) < horizon }
        intervals.append((key, start, nil))
    }

    func ended(_ key: String, at end: Double) {
        lock.lock(); defer { lock.unlock() }
        if let index = intervals.lastIndex(where: { $0.key == key && $0.end == nil }) { intervals[index].end = end }
    }

    /// True when [start, end] overlaps any [speakStart, speakEnd + 400 ms], including speech still playing.
    func overlaps(start: Double, end: Double) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return intervals.contains { start <= ($0.end ?? .infinity) + Self.tailMs && end >= $0.start }
    }
}

/// Anything that consumes the 16 kHz intake stream.
protocol SpeechProcessor: AnyObject {
    func process(_ chunk: AudioChunk) async
    /// Flushes pending speech at the end of a file simulation.
    func finish() async
    /// Drops in-progress speech without emitting it (stop).
    func discard() async
}

/// Pulls buffers from the intake queue and hands them to the processor, one at a time.
func runIntakeConsumer(queue: IntakeQueue, processor: SpeechProcessor, stallMs: Int = 0, flushAtEnd: Bool) async {
    while let chunk = await queue.next() {
        if stallMs > 0 { try? await Task.sleep(for: .milliseconds(stallMs)) }
        await processor.process(chunk)
    }
    if flushAtEnd { await processor.finish() } else { await processor.discard() }
}

/// Converts input-node buffers to 16 kHz mono Float. Used only from the tap's serial callback.
final class TapConverter: @unchecked Sendable {
    private let converter: AVAudioConverter
    private let output: AVAudioFormat

    init?(input: AVAudioFormat) {
        guard let output = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: intakeSampleRate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: input, to: output) else { return nil }
        self.output = output
        self.converter = converter
        converter.primeMethod = .none
    }

    func samples(_ buffer: AVAudioPCMBuffer) -> [Float]? {
        let capacity = AVAudioFrameCount(Double(buffer.frameLength) * output.sampleRate / buffer.format.sampleRate) + 64
        guard let converted = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: capacity) else { return nil }
        var supplied = false
        var error: NSError?
        converter.convert(to: converted, error: &error) { _, status in
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return buffer
        }
        guard error == nil, let channel = converted.floatChannelData?[0], converted.frameLength > 0 else { return nil }
        return Array(UnsafeBufferPointer(start: channel, count: Int(converted.frameLength)))
    }
}

/// Timestamp of the last input buffer, written from the audio thread.
final class BufferClock: @unchecked Sendable {
    private let lock = NSLock()
    private var last = Date.distantPast
    func touch() { lock.lock(); last = Date(); lock.unlock() }
    var lastBuffer: Date { lock.lock(); defer { lock.unlock() }; return last }
}

enum CaptureError: LocalizedError {
    case noInput
    case converter
    var errorDescription: String? {
        switch self {
        case .noInput: "no audio input device"
        case .converter: "cannot convert input audio"
        }
    }
}

/// Microphone capture with automatic rebuilds. Main thread only.
/// Plain input tap: no voice processing, no AGC, no ducking.
final class AudioCapture {
    private let queue: IntakeQueue
    private let stats: VoiceStats
    private let clock = BufferClock()
    /// Called once when rebuilding keeps failing. Capture is already stopped.
    var onFatal: ((String) -> Void)?

    private var engine: AVAudioEngine?
    private var configObserver: NSObjectProtocol?
    private var wakeObserver: NSObjectProtocol?
    private var watchdog: Timer?
    private var lastRebuild = Date()
    private var failures: [Date] = []
    private(set) var running = false

    init(queue: IntakeQueue, stats: VoiceStats) {
        self.queue = queue
        self.stats = stats
    }

    /// Opens the microphone. Throws if the engine cannot start.
    func start() throws {
        guard !running else { return }
        try buildEngine()
        running = true
        lastRebuild = Date()
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            self?.rebuild(reason: "wake")
        }
        watchdog = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.checkWatchdog() }
    }

    /// Releases the microphone.
    func stop() {
        running = false
        watchdog?.invalidate()
        watchdog = nil
        if let wakeObserver { NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver) }
        wakeObserver = nil
        teardownEngine()
    }

    private func buildEngine() throws {
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw CaptureError.noInput }
        guard let converter = TapConverter(input: format) else { throw CaptureError.converter }
        let queue = self.queue
        let clock = self.clock
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { buffer, _ in
            clock.touch()
            guard let samples = converter.samples(buffer), !samples.isEmpty else { return }
            let duration = Double(samples.count) / intakeSampleRate * 1000
            queue.offer(samples, startMs: nowMs() - duration)
        }
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            self?.rebuild(reason: "configuration")
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
            configObserver = nil
            throw error
        }
        self.engine = engine
    }

    private func teardownEngine() {
        if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
        configObserver = nil
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
    }

    private func checkWatchdog() {
        guard running else { return }
        let reference = max(clock.lastBuffer, lastRebuild)
        if Date().timeIntervalSince(reference) > 5 { rebuild(reason: "watchdog") }
    }

    private func rebuild(reason: String) {
        guard running else { return }
        let heardSinceLastRebuild = clock.lastBuffer > lastRebuild
        stats.addRebuild()
        Diag.log("rebuilding audio engine (\(reason))")
        teardownEngine()
        queue.markGap()
        lastRebuild = Date()
        do {
            try buildEngine()
            if reason == "watchdog", !heardSinceLastRebuild { recordFailure("no input after rebuild") }
        } catch {
            recordFailure(error.localizedDescription)
        }
    }

    private func recordFailure(_ detail: String) {
        let now = Date()
        failures.append(now)
        failures.removeAll { now.timeIntervalSince($0) > 60 }
        if failures.count > 3 {
            stop()
            onFatal?(detail)
        }
    }
}

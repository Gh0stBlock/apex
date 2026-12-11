// A compressed recovery copy of the same microphone buffers sent to SpeechAnalyzer. No second
// microphone session. The temporary file is protected on iOS and deleted on finish/cancellation.

import AVFoundation
import Foundation

final class DictationAudio: @unchecked Sendable {
    let url: URL
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var frames = 0
    private var writeFailed = false
    private let frameLimit: Int

    init(format: AVAudioFormat, directory: URL = FileManager.default.temporaryDirectory) throws {
        url = directory.appendingPathComponent("apex-dictation-\(UUID().uuidString).m4a")
        frameLimit = Int(format.sampleRate * 600)
        do {
            file = try AVAudioFile(forWriting: url, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: format.sampleRate,
                AVNumberOfChannelsKey: format.channelCount, AVEncoderBitRateKey: 32_000
            ], commonFormat: format.commonFormat, interleaved: format.isInterleaved)
            #if os(iOS)
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: url.path)
            #endif
        } catch {
            file = nil
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    var frameCount: Int { lock.withLock { frames } }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.withLock {
            guard let file, !writeFailed, buffer.frameLength > 0,
                  frames + Int(buffer.frameLength) <= frameLimit else { return }
            do { try file.write(from: buffer); frames += Int(buffer.frameLength) }
            catch { writeFailed = true }
        }
    }

    /// Closing the encoder must precede reading: otherwise an M4A can have no final audio metadata.
    func finish() -> Data? {
        lock.withLock {
            guard file != nil else { return nil }
            file = nil
            defer { try? FileManager.default.removeItem(at: url) }
            guard !writeFailed, frames > 0,
                  let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size > 0, size <= 25 * 1024 * 1024 else { return nil }
            return try? Data(contentsOf: url)
        }
    }

    func cancel() {
        lock.withLock {
            file = nil
            try? FileManager.default.removeItem(at: url)
        }
    }

    deinit { try? FileManager.default.removeItem(at: url) }
}

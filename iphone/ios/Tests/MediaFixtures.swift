// Synthetic local fixtures for the isolated media UI/decoder checks. No network or personal media.
import AVFoundation
import QuickLook
import SwiftUI
import UIKit

@MainActor enum MediaFixtures {
    static func prepare(_ store: AppStore, scenario: String) async throws -> [[String: Any]] {
        MediaCache.wipe()
        MediaCache.bind("isolated-layout-probe-media-only")
        let epoch = MediaCache.epoch
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("synthetic-media-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.complete])
        defer { try? FileManager.default.removeItem(at: folder) }
        let jpeg = UIGraphicsImageRenderer(size: CGSize(width: 640, height: 360)).image { ctx in
            UIColor.systemTeal.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 640, height: 360))
            UIColor.white.setFill(); ctx.fill(CGRect(x: 60, y: 60, width: 200, height: 140))
            NSString(string: "Synthetic preview").draw(at: CGPoint(x: 60, y: 240), withAttributes: [.font: UIFont.systemFont(ofSize: 28), .foregroundColor: UIColor.white])
        }.jpegData(compressionQuality: 0.85)!
        let movie = folder.appendingPathComponent("clip.mp4"), audio = folder.appendingPathComponent("silent.wav")
        try await video(movie); try wave(audio)
        let movieData = try Data(contentsOf: movie), audioData = try Data(contentsOf: audio)
        let text = Data("Synthetic document preview\n\nThis file contains generated test data only.\n".utf8)
        let refs = [
            ConversationMedia(id: Data(repeating: 1, count: 16).base64URL, name: "Generated preview.jpg", kind: .image, mediaType: "image/jpeg", size: jpeg.count, width: 640, height: 360, available: true),
            ConversationMedia(id: Data(repeating: 2, count: 16).base64URL, name: "Generated clip.mp4", kind: .video, mediaType: "video/mp4", size: movieData.count, available: true),
            ConversationMedia(id: Data(repeating: 3, count: 16).base64URL, name: "Generated silent.wav", kind: .audio, mediaType: "audio/wav", size: audioData.count, available: true),
            ConversationMedia(id: Data(repeating: 4, count: 16).base64URL, name: "Generated report.txt", kind: .document, mediaType: "text/plain", size: text.count, available: true)
        ]
        let byScenario = ["media-image": 0, "media-video": 1, "media-audio": 2, "media-document": 3]
        let selected = byScenario[scenario].map { [refs[$0]] } ?? refs
        for (ref, bytes) in zip(refs, [jpeg, movieData, audioData, text]) {
            let part = try MediaCache.begin("parent", ref: ref, epoch: epoch)
            try bytes.write(to: part, options: [.completeFileProtection])
            _ = try MediaCache.commit(part, conversation: "parent", ref: ref, epoch: epoch)
        }
        try MediaCache.savePreview(jpeg, conversation: "parent", ref: refs[0], epoch: epoch)
        let body = "Voici les fichiers générés pour ce test :\n\n![Image](./generated.jpg)\n[Vidéo](./clip.mp4)\n[Audio](./silent.wav)\n[Document](./report.txt)"
        if scenario != "media-oldmac" { try MediaCache.saveManifest(selected, conversation: "parent", item: "media-answer", text: body, epoch: epoch) }
        store.supportsConversationMedia = scenario != "media-oldmac"
        store.online = false // The fixtures exercise native offline rendering, never a fake live server.
        store.connecting = false
        let model = store.conv("parent")
        model.loaded = true
        model.items = [ChatItem(id: "media-user", kind: "user", text: "Affiche les fichiers de démonstration dans la conversation."),
                       ChatItem(id: "media-answer", kind: "text", text: body, phase: "final")]
        model.revision += 1; store.phase = .ready
        var result: [[String: Any]] = []
        func check(_ ok: Bool, _ name: String) { result.append(["passed": ok, "name": name]) }
        let decoded = try await store.mediaPreview("parent", ref: refs[0])
        check(decoded.size.width > 0 && decoded.size.height > 0, "native JPEG preview decodes from the protected cache")
        let asset = AVURLAsset(url: MediaCache.file("parent", refs[1])!)
        check(try await asset.load(.isPlayable), "generated MP4 is playable by native AVFoundation")
        check(try await asset.load(.duration).seconds > 1, "generated video duration is preserved")
        let frame = try await AVAssetImageGenerator(asset: asset).image(at: .zero).image
        check(frame.width == 320 && frame.height == 180, "native decoder reads an actual generated video frame")
        check(try await AVURLAsset(url: MediaCache.file("parent", refs[2])!).load(.isPlayable), "generated audio is playable by native AVFoundation")
        check(QLPreviewController.canPreview(MediaCache.file("parent", refs[3])! as NSURL), "native Quick Look accepts the generated document")
        let attrs = try FileManager.default.attributesOfItem(atPath: MediaCache.file("parent", refs[1])!.path)
        let protection = (attrs[.protectionKey] as? FileProtectionType)?.rawValue ?? (attrs[.protectionKey] as? String)
        result.append(["name": "cached video retains Complete file protection", "passed": protection == FileProtectionType.complete.rawValue,
                       "supported": protection != nil, "observed": protection ?? "not reported by this simulator filesystem"])
        return result
    }

    private static func video(_ url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 320, AVVideoHeightKey: 180])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: 320, kCVPixelBufferHeightKey as String: 180])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? ConversationMediaError.invalidDownload }
        writer.startSession(atSourceTime: .zero)
        for index in 0..<20 {
            let deadline = Date().addingTimeInterval(20)
            while !input.isReadyForMoreMediaData {
                guard writer.status == .writing, Date() < deadline else { throw writer.error ?? ConversationMediaError.invalidDownload }
                try await Task.sleep(for: .milliseconds(5))
            }
            var pixel: CVPixelBuffer?
            guard let pool = adaptor.pixelBufferPool, CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixel) == kCVReturnSuccess, let pixel else { throw ConversationMediaError.invalidDownload }
            CVPixelBufferLockBaseAddress(pixel, [])
            if let address = CVPixelBufferGetBaseAddress(pixel), let ctx = CGContext(data: address, width: 320, height: 180, bitsPerComponent: 8, bytesPerRow: CVPixelBufferGetBytesPerRow(pixel), space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue) {
                ctx.setFillColor(UIColor.systemTeal.cgColor); ctx.fill(CGRect(x: 0, y: 0, width: 320, height: 180))
                ctx.setFillColor(UIColor.white.cgColor); ctx.fill(CGRect(x: CGFloat(10 + index * 8), y: 60, width: 40, height: 40))
            }
            CVPixelBufferUnlockBaseAddress(pixel, [])
            guard adaptor.append(pixel, withPresentationTime: CMTime(value: Int64(index), timescale: 10)) else { throw writer.error ?? ConversationMediaError.invalidDownload }
        }
        input.markAsFinished()
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? ConversationMediaError.invalidDownload }
    }

    private static func wave(_ url: URL) throws {
        let format = AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1)!
        let file = try AVAudioFile(forWriting: url, settings: [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 16_000, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false])
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 32_000)!
        buffer.frameLength = 32_000
        buffer.floatChannelData?[0].initialize(repeating: 0, count: 32_000)
        try file.write(from: buffer)
    }
}

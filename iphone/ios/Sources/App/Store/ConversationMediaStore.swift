// Media reads use only the existing paired, pinned client. No Mac path or external URL is accepted.
import Foundation
import UIKit

@MainActor extension AppStore {
    private func isMediaAlive(_ client: ApexClient, gen: Int, requireActive: Bool = false) -> Bool {
        self.client === client && generation == gen && !locked && !Task.isCancelled && (!requireActive || canAskFaceID)
    }

    func conversationMedia(_ conversation: String, item: String, handle known: String?, text: String) async throws -> [ConversationMedia] {
        guard supportsConversationMedia, let client, !locked else { throw ConversationMediaError.unavailable }
        let gen = generation, epoch = MediaCache.epoch
        let handle = known != nil ? known : await self.handle(of: item, in: conversation)
        guard isMediaAlive(client, gen: gen), let handle else { throw CancellationError() }
        let response = try await mediaRead(client, gen: gen, target: Wire.target(["conv", conversation, "item", handle, "media"]))
        let manifest = try JSONDecoder().decode(ConversationMediaManifest.self, from: response.data)
        guard isMediaAlive(client, gen: gen) else { throw CancellationError() }
        guard manifest.isValid else { throw ConversationMediaError.invalidDownload }
        let serverEpoch = client.epoch.isEmpty ? nil : client.epoch
        try await Task.detached(priority: .utility) { try MediaCache.saveManifest(manifest.items, conversation: conversation, item: item, text: text, epoch: epoch, serverEpoch: serverEpoch) }.value
        return manifest.items
    }

    func mediaPreview(_ conversation: String, ref: ConversationMedia, maxPixels: Int = 960) async throws -> UIImage {
        guard !locked, ref.isValid else { throw ConversationMediaError.unavailable }
        let memKey = "\(conversation):\(ref.id):\(maxPixels)" as NSString
        if let hit = mediaPreviewMemory.object(forKey: memKey) { return hit }
        let gen = generation, epoch = MediaCache.epoch
        if let data = await Task.detached(priority: .userInitiated, operation: { MediaCache.preview(conversation, ref) }).value,
           !locked, generation == gen, !Task.isCancelled,
           let image = await Task.detached(priority: .userInitiated, operation: { UIImage.downsampled(from: data, maxPixels: maxPixels) }).value {
            mediaPreviewMemory.setObject(image, forKey: memKey, cost: image.memoryCost)
            return image
        }
        guard let client else { throw ConversationMediaError.unavailable }
        let response = try await mediaRead(client, gen: gen, target: Wire.target(["conv", conversation, "media", ref.id, "preview"]))
        guard isMediaAlive(client, gen: gen) else { throw CancellationError() }
        guard ApexClient.header("content-type", in: response.headers)?.hasPrefix("image/") == true,
              let image = await Task.detached(priority: .userInitiated, operation: { UIImage.downsampled(from: response.data, maxPixels: maxPixels) }).value else { throw ConversationMediaError.unavailable }
        guard isMediaAlive(client, gen: gen) else { throw CancellationError() }
        Task.detached(priority: .utility) { try? MediaCache.savePreview(response.data, conversation: conversation, ref: ref, epoch: epoch) }
        mediaPreviewMemory.setObject(image, forKey: memKey, cost: image.memoryCost)
        return image
    }

    func mediaFile(_ conversation: String, ref: ConversationMedia, progress: @escaping @MainActor (Double) -> Void) async throws -> URL {
        guard !locked, ref.isValid, ref.available else { throw ref.reason == "too_large" ? ConversationMediaError.tooLarge : .unavailable }
        if let existing = MediaCache.file(conversation, ref) { return existing }
        guard let client else { throw ConversationMediaError.unavailable }
        let gen = generation, epoch = MediaCache.epoch, length = MediaTransfer.chunkBytes
        let writer = try MediaDownloadWriter(conversation: conversation, ref: ref, epoch: epoch)
        var throttled = false
        var lastFetchStart: UInt64 = 0

        func fetchChunk(_ offset: Int, chunkIndex: Int) async throws -> Data {
            if chunkIndex >= MediaTransfer.burstChunks || throttled {
                let now = DispatchTime.now().uptimeNanoseconds
                let elapsed = now >= lastFetchStart ? (now - lastFetchStart) : MediaTransfer.steadyIntervalNanoseconds
                if elapsed < MediaTransfer.steadyIntervalNanoseconds {
                    try await Task.sleep(nanoseconds: MediaTransfer.steadyIntervalNanoseconds - elapsed)
                }
            }
            lastFetchStart = DispatchTime.now().uptimeNanoseconds
            let response = try await mediaRead(client, gen: gen, target: Wire.target(["conv", conversation, "media", ref.id], query: [("offset", String(offset)), ("length", String(length))]), onRateLimit: {
                throttled = true
            })
            guard MediaTransfer.acceptsChunk(ref, offset: offset, count: response.data.count,
                offsetHeader: ApexClient.header("x-apex-media-offset", in: response.headers),
                sizeHeader: ApexClient.header("x-apex-media-size", in: response.headers),
                typeHeader: ApexClient.header("content-type", in: response.headers)) else { throw ConversationMediaError.invalidDownload }
            return response.data
        }
        do {
            var offset = 0, chunkIndex = 0
            var prefetched: (offset: Int, task: Task<Data, Error>)? = nil
            defer { prefetched?.task.cancel() }
            while offset < ref.size {
                guard isMediaAlive(client, gen: gen, requireActive: true) else { throw CancellationError() }
                let currentTask: Task<Data, Error>
                if let p = prefetched, p.offset == offset { currentTask = p.task; prefetched = nil }
                else {
                    prefetched?.task.cancel(); prefetched = nil
                    let start = offset, idx = chunkIndex
                    currentTask = Task { try await fetchChunk(start, chunkIndex: idx) }
                }
                let nextOffset = offset + length
                let canPrefetch = !throttled && chunkIndex + 1 < MediaTransfer.burstChunks && nextOffset < ref.size
                if canPrefetch {
                    let nextIdx = chunkIndex + 1
                    prefetched = (nextOffset, Task { try await fetchChunk(nextOffset, chunkIndex: nextIdx) })
                }
                let data = try await currentTask.value
                guard isMediaAlive(client, gen: gen, requireActive: true) else { throw CancellationError() }
                try await writer.append(data)
                offset += data.count
                chunkIndex += 1
                progress(Double(offset) / Double(ref.size))
            }
            guard isMediaAlive(client, gen: gen) else { throw CancellationError() }
            return try await writer.finish(conversation: conversation, ref: ref, epoch: epoch)
        } catch {
            await writer.cancel()
            throw Task.isCancelled ? CancellationError() : error
        }
    }

    private func mediaRead(_ client: ApexClient, gen: Int, target: String, onRateLimit: (@MainActor () -> Void)? = nil) async throws -> ApexClient.Response {
        for attempt in 0...MediaTransfer.maxRateLimitRetries {
            guard isMediaAlive(client, gen: gen) else { throw CancellationError() }
            do { return try await client.request("GET", target, timeout: 60) }
            catch ApexError.server(429, _) where attempt < MediaTransfer.maxRateLimitRetries {
                onRateLimit?()
                try await Task.sleep(nanoseconds: MediaTransfer.retryDelayNanoseconds(attempt: attempt))
            }
            catch ApexError.server(410, _) { throw ConversationMediaError.changed }
            catch ApexError.server(413, _) { throw ConversationMediaError.tooLarge }
        }
        throw ConversationMediaError.unavailable
    }
}

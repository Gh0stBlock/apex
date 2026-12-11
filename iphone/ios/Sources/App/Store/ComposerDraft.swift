// A draft belongs to one conversation, not to the lifetime of a SwiftUI view.
import Observation
import PhotosUI
import SwiftUI
import UIKit

@MainActor @Observable
final class ComposerDraft {
    struct PhotoSelection { var load: () async throws -> Data? }
    var text = "" { didSet { if text != oldValue { changed() } } }
    var images: [String] = [] { didSet { if images != oldValue { changed() } } }
    var thumbs: [UIImage] = []
    var sending = false
    let dictation = Dictation()
    private(set) var photoImporting = false
    private(set) var photoImportError: String?
    private var photoTask: Task<Void, Never>?
    private var photoRun = UUID()
    private var failedPhotos: [PhotoSelection] = []
    private(set) var revision: UInt64 = 1
    private var inFlight: ComposerContent?
    @ObservationIgnored var didChange: (() -> Void)?

    init(snapshot: ComposerSnapshot? = nil, consumed: UInt64 = 0) {
        if let snapshot {
            let recovered = snapshot.recover(consumed: consumed)
            revision = recovered.revision; text = recovered.content.text
            let photos = recovered.content.images.compactMap { v in Data(base64Encoded: v).flatMap { UIImage.downsampled(from: $0, maxPixels: 180) }.map { (v, $0) } }
            images = photos.map(\.0); thumbs = photos.map(\.1)
            if photos.count != recovered.content.images.count {
                photoImportError = L("Certaines images du brouillon sont illisibles. Rattache-les ou continue sans.", "Some draft images cannot be read. Reattach them or continue without them.")
            }
            dictation.restoreAudio(recovered.content.audio)
        } else { revision = max(1, consumed + 1) }
        dictation.didChange = { [weak self] in self?.changed() }
    }

    private func changed() { revision &+= 1; didChange?() }
    var snapshot: ComposerSnapshot { ComposerSnapshot(content: ComposerContent(revision: revision, text: text, images: images, audio: dictation.pendingAudio), inFlight: inFlight) }
    func beginSend() -> UInt64 { inFlight = snapshot.content; didChange?(); return revision }
    func finishSend() { inFlight = nil; changed() }
    func retainVoice() { if let value = dictation.retainForDraft(), !value.isEmpty { text += (text.isEmpty ? "" : " ") + value } }

    func importPhotos(_ items: [PhotosPickerItem]) {
        importPhotoBatch(items.map { item in PhotoSelection { try await item.loadTransferable(type: Data.self) } })
    }

    func importPhotoBatch(_ items: [PhotoSelection]) {
        guard !photoImporting, !sending, !items.isEmpty, images.count < 4 else { return }
        let selected = Array(items.prefix(4 - images.count)), run = UUID()
        photoRun = run; photoImporting = true; photoImportError = nil; failedPhotos = []
        photoTask = Task { [weak self] in
            guard let self else { return }
            var failed: [PhotoSelection] = []
            for item in selected {
                guard run == self.photoRun, !Task.isCancelled else { return }
                do {
                    guard let data = try await item.load() else { failed.append(item); continue }
                    let prepared = await Task.detached(priority: .userInitiated) { Self.prepare(data) }.value
                    guard run == self.photoRun, !Task.isCancelled else { return }
                    if let prepared, self.images.count < 4 { self.images.append(prepared.0); self.thumbs.append(prepared.1) }
                    else { failed.append(item) }
                } catch {
                    guard run == self.photoRun, !Task.isCancelled else { return }
                    failed.append(item)
                }
            }
            guard run == self.photoRun else { return }
            self.photoImporting = false; self.failedPhotos = failed; self.photoTask = nil
            self.photoImportError = failed.isEmpty ? nil : L("\(failed.count) image(s) non importée(s). Réessaie ou continue sans.", "\(failed.count) image(s) were not imported. Retry or continue without them.")
        }
    }

    func retryPhotos() { importPhotoBatch(failedPhotos) }
    func dismissPhotoError() { failedPhotos = []; photoImportError = nil }

    func removePhoto(_ index: Int) {
        guard images.indices.contains(index), thumbs.indices.contains(index) else { return }
        images.remove(at: index); thumbs.remove(at: index)
    }

    func cancelPhotoImport() {
        photoRun = UUID(); photoTask?.cancel(); photoTask = nil; photoImporting = false; dismissPhotoError()
    }

    nonisolated private static func prepare(_ data: Data) -> (String, UIImage)? {
        guard let scaled = UIImage.downsampled(from: data, maxPixels: 2000) else { return nil }
        var quality: CGFloat = 0.82, jpeg = scaled.jpegData(compressionQuality: quality)
        while let current = jpeg, current.count > 4_800_000, quality > 0.3 {
            quality -= 0.15; jpeg = scaled.jpegData(compressionQuality: quality)
        }
        guard let jpeg, jpeg.count <= 5_000_000 else { return nil }
        return (jpeg.base64EncodedString(), UIImage.downsampled(from: jpeg, maxPixels: 180) ?? scaled)
    }
}

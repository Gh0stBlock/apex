// Native, conversation-scoped media. Images preview inline; playback/open is an explicit tap.
import AVKit
import Photos
import QuickLook
import SwiftUI
import UIKit

private let mediaWillPlay = Notification.Name("ApexConversationMediaWillPlay")

/// A presenting view keeps its lease while Quick Look or another full-screen viewer covers it.
@MainActor final class MediaRotation {
    private static var viewers = 0
    static var orientations: UIInterfaceOrientationMask { viewers == 0 ? .portrait : .allButUpsideDown }

    init() { Self.viewers += 1; if Self.viewers == 1 { Self.updateOrientation() } }
    isolated deinit { Self.viewers -= 1; if Self.viewers == 0 { Self.updateOrientation() } }

    private static func updateOrientation() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            var controller = scene.keyWindow?.rootViewController
            while let current = controller {
                current.setNeedsUpdateOfSupportedInterfaceOrientations()
                controller = current.presentedViewController
            }
            if viewers == 0 && scene.effectiveGeometry.interfaceOrientation.isLandscape {
                scene.requestGeometryUpdate(.iOS(interfaceOrientations: .portrait))
            }
        }
    }
}

private struct MediaRotationModifier: ViewModifier {
    let active: Bool
    @State private var rotation: MediaRotation?
    func body(content: Content) -> some View {
        content.onChange(of: active, initial: true) { _, active in
            if active && rotation == nil { rotation = MediaRotation() }
            if !active { rotation = nil }
        }
    }
}

extension View {
    func allowsMediaRotation(while active: Bool) -> some View { modifier(MediaRotationModifier(active: active)) }
}

/// Remembers heuristic media probes that returned no files on the Mac so scrolling never repeats them.
@MainActor private enum MediaEmptyLookup {
    static var keys: Set<String> = []
    static func remember(_ key: String) { if keys.count >= 500 { keys.removeAll() }; keys.insert(key) }
}

struct ConversationMediaGallery: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let conversation: String; let item: String; let handle: String?; let text: String
    /// True when the Mac explicitly flagged `hasMedia`; false for heuristic filename hints.
    var explicitMedia = false
    @State private var refs: [ConversationMedia]?; @State private var visible = false
    @State private var attempt = 0; @State private var failure: String?

    private var lookupKey: String { "\(conversation):\(item):\(handle ?? ""):\(text.utf8.count):\(text.hashValue)" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let refs, !refs.isEmpty {
                ForEach(refs) { ConversationMediaCard(conversation: conversation, ref: $0) }
            } else if !store.supportsConversationMedia {
                if explicitMedia {
                    Label(L("Les aperçus seront disponibles après la prochaine mise à jour d’Apex sur le Mac.", "Previews will be available after the next Apex update on the Mac."), systemImage: "photo.on.rectangle")
                        .font(.caption).foregroundStyle(Theme.muted).accessibilityIdentifier("media.requires-mac-update")
                }
            } else if let failure {
                VStack(alignment: .leading, spacing: 4) {
                    Text(failure).font(.caption).foregroundStyle(Theme.muted)
                    Button { attempt += 1 } label: { Text(L("Réessayer", "Retry")).font(.caption.weight(.semibold)).frame(minHeight: 44) }
                }
            } else if refs == nil && explicitMedia {
                HStack(spacing: 8) { ProgressView().controlSize(.small); Text(L("Chargement des médias…", "Loading media…")).font(.caption).foregroundStyle(Theme.muted) }.frame(minHeight: 44)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        .task(id: "\(visible)-\(scenePhase)-\(attempt)-\(store.online)-\(store.supportsConversationMedia)-\(lookupKey)") {
            guard visible, scenePhase == .active, !store.locked else { return }
            if !explicitMedia && attempt == 0 && MediaEmptyLookup.keys.contains(lookupKey) { refs = []; return }
            if refs == nil { refs = await Task.detached { MediaCache.manifest(conversation, item: item, text: text) }.value }
            guard store.supportsConversationMedia, store.online else { return }
            failure = nil
            do {
                let value = try await store.conversationMedia(conversation, item: item, handle: handle, text: text)
                guard !Task.isCancelled else { return }
                refs = value
                if value.isEmpty {
                    if explicitMedia { failure = L("Le média n’est plus disponible sur le Mac, ou son format n’est pas pris en charge.", "The media is no longer available on the Mac, or its format is not supported.") }
                    else { MediaEmptyLookup.remember(lookupKey) }
                }
            } catch {
                if !Task.isCancelled, refs?.isEmpty != false && explicitMedia { failure = store.message(error) }
            }
        }
    }
}

private struct ConversationMediaCard: View {
    private enum FileAction { case preview, play, saveVideo }
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let conversation: String; let ref: ConversationMedia
    @State private var image: UIImage?; @State private var visible = false
    @State private var previewFailed = false; @State private var previewAttempt = 0
    @State private var presentedImage: PresentedImage?; @State private var document: URL?
    @State private var player: AVPlayer?; @State private var observation: NSKeyValueObservation?
    @State private var download: Task<Void, Never>?; @State private var progress: Double?
    @State private var writingToPhotos = false; @State private var videoSaved = false
    @State private var failure: String?; @State private var hasPlayed = false; @State private var audioOwner: UUID?

    private var symbol: String { ref.kind == .image ? "photo" : ref.kind == .video ? "play.rectangle" : ref.kind == .audio ? "waveform" : "doc.text" }
    private var height: CGFloat { min(280, max(120, 320 / max(ref.aspect, 0.2))) }
    private var recording: Bool { let s = store.composerDraft(store.selected).dictation.state; return s == .preparing || s == .recording || s == .transcribing }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: symbol).foregroundStyle(Theme.accent)
                Text(ref.name).font(.caption.weight(.medium)).lineLimit(2).foregroundStyle(Theme.text)
                Spacer(minLength: 8)
                Text(ref.byteLabel).font(.caption2).foregroundStyle(Theme.faint)
            }
            .padding(12)
            if !ref.available {
                Text(ConversationMediaError.tooLarge.errorDescription ?? "").font(.caption).foregroundStyle(Theme.muted).padding([.horizontal, .bottom], 12)
            } else if ref.kind == .image {
                if let image {
                    Button { presentedImage = PresentedImage(image: image) } label: {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxWidth: .infinity).frame(height: height).background(Theme.code)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(L("Agrandir l’image \(ref.name)", "Enlarge image \(ref.name)"))
                    .accessibilityIdentifier("media.image.\(ref.id)")
                } else if previewFailed {
                    VStack(spacing: 8) {
                        Image(systemName: "photo").font(.title2).foregroundStyle(Theme.faint)
                        Text(L("Aperçu indisponible", "Preview unavailable")).font(.caption).foregroundStyle(Theme.muted)
                        Button { previewAttempt += 1 } label: { Text(L("Réessayer", "Retry")).font(.caption).frame(minHeight: 44) }
                    }.frame(maxWidth: .infinity).frame(height: height).background(Theme.code)
                } else {
                    Theme.code.frame(height: height).overlay(ProgressView())
                }
            } else if let player {
                VideoPlayer(player: player).frame(height: ref.kind == .video ? 220 : 100).accessibilityIdentifier("media.player.\(ref.id)")
            } else {
                Button { open(ref.kind == .document ? .preview : .play) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: ref.kind == .document ? "doc.text.magnifyingglass" : "play.circle.fill").font(.title2)
                        Text(ref.kind == .document ? L("Ouvrir le document", "Open document") : ref.kind == .audio ? L("Écouter", "Listen") : L("Lire la vidéo", "Play video")).font(.subheadline.weight(.medium))
                        Spacer()
                    }
                    .frame(minHeight: hasPlayed ? (ref.kind == .video ? 220 : 100) : 52).padding(.horizontal, 12).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(Theme.accent).disabled(download != nil).accessibilityIdentifier("media.open.\(ref.id)")
            }
            if let progress {
                HStack(spacing: 8) {
                    ProgressView(value: progress).tint(Theme.accent)
                    Text("\(Int(progress * 100)) %").font(.caption.monospacedDigit()).foregroundStyle(Theme.muted)
                    Button { download?.cancel() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                        .accessibilityLabel(L("Annuler le téléchargement", "Cancel download"))
                }.padding(.horizontal, 12)
            }
            if let failure { Text(failure).font(.caption).foregroundStyle(Theme.danger).padding(12) }
            if ref.available {
                HStack {
                    Button { open(.preview) } label: { Label(L("Ouvrir le fichier", "Open file"), systemImage: "arrow.up.right.square").font(.caption).frame(minHeight: 44) }
                        .accessibilityIdentifier("media.file.\(ref.id)")
                    Spacer()
                    if ref.kind == .video {
                        Button { open(.saveVideo) } label: {
                            Label(videoSaved ? L("Enregistrée dans Photos", "Saved to Photos") : writingToPhotos ? L("Enregistrement…", "Saving…") : L("Enregistrer dans Photos", "Save to Photos"),
                                  systemImage: videoSaved ? "checkmark" : "square.and.arrow.down").font(.caption).frame(minHeight: 44)
                        }
                        .disabled(videoSaved).accessibilityIdentifier("media.saveVideo.\(ref.id)")
                    }
                }.padding(.horizontal, 12).disabled(download != nil)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 12))
        .cardSurface(radius: 12)
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0; if !$0 { stopPlayer() } }
        .task(id: "\(visible)-\(scenePhase)-\(previewAttempt)") {
            guard visible, scenePhase == .active, ref.available, ref.kind == .image, image == nil else { return }
            previewFailed = false
            do {
                let value = try await store.mediaPreview(conversation, ref: ref)
                if !Task.isCancelled { image = value }
            } catch { if !Task.isCancelled { previewFailed = true } }
        }
        .fullScreenCover(item: $presentedImage) { ImageViewer(image: $0.image, loadOriginal: { try await store.mediaFile(conversation, ref: ref) { _ in } }) }
        .quickLookPreview($document)
        .allowsMediaRotation(while: presentedImage != nil || document != nil || (ref.kind == .video && player != nil))
        .onChange(of: scenePhase) { _, phase in
            if phase == .inactive && writingToPhotos { player?.pause() }
            else if phase != .active { stopPlayer(); download?.cancel() }
        }
        .onChange(of: recording) { _, active in if active { stopPlayer() } }
        .onReceive(NotificationCenter.default.publisher(for: mediaWillPlay)) { note in
            if let current = player, (note.object as? AVPlayer) !== current { stopPlayer() }
        }
        .onDisappear { stopPlayer(); download?.cancel() }
    }

    private func stopPlayer() {
        player?.pause(); player?.replaceCurrentItem(with: nil); player = nil
        observation?.invalidate(); observation = nil
        if let owner = audioOwner { AudioSessionOwnership.deactivate(owner); audioOwner = nil }
    }

    private func open(_ action: FileAction) {
        guard download == nil, !store.locked else { return }
        if action == .play && recording { failure = L("Termine ou annule la dictée avant de lire le média.", "Finish or cancel dictation before playing media."); return }
        if action == .saveVideo && (ref.kind != .video || videoSaved) { return }
        failure = nil; progress = 0; let gen = store.generation
        download = Task {
            defer { progress = nil; writingToPhotos = false; download = nil }
            do {
                let url = try await store.mediaFile(conversation, ref: ref) { progress = $0 }
                guard !Task.isCancelled, !store.locked, store.generation == gen else { return }
                switch action {
                case .saveVideo:
                    progress = nil; writingToPhotos = true; await saveVideo(url, generation: gen)
                case .preview:
                    stopPlayer(); document = url
                case .play:
                    guard !recording else { return }
                    let owner = UUID(); audioOwner = owner
                    try AudioSessionOwnership.activate(owner, category: .playback, mode: ref.kind == .video ? .moviePlayback : .default)
                    let item = AVPlayerItem(url: url), next = AVPlayer(playerItem: item)
                    observation?.invalidate()
                    observation = item.observe(\.status, options: [.new]) { value, _ in
                        if value.status == .failed {
                            Task { @MainActor in
                                guard player?.currentItem === value else { return }
                                failure = L("Ce format ne peut pas être lu ici. Essaie « Ouvrir le fichier ».", "This format cannot play here. Try Open file.")
                                stopPlayer()
                            }
                        }
                    }
                    NotificationCenter.default.post(name: mediaWillPlay, object: next)
                    hasPlayed = true; player = next; next.play()
                }
            } catch {
                if action == .play { stopPlayer() }
                if !Task.isCancelled { failure = store.message(error) }
            }
        }
    }

    private func saveVideo(_ url: URL, generation: Int) async {
        let status = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard !Task.isCancelled, !store.locked, store.generation == generation,
              UIApplication.shared.applicationState != .background, UIApplication.shared.isProtectedDataAvailable else { return }
        switch status {
        case .authorized, .limited:
            let filename = ref.name
            do {
                try await PHPhotoLibrary.shared().performChanges {
                    let options = PHAssetResourceCreationOptions(); options.originalFilename = filename
                    PHAssetCreationRequest.forAsset().addResource(with: .video, fileURL: url, options: options)
                }
                videoSaved = true
            } catch {
                failure = L("Photos n’a pas pu enregistrer cette vidéo. Tu peux aussi utiliser « Ouvrir le fichier ».", "Photos could not save this video. You can also use Open file.")
            }
        case .denied:
            failure = L("Pour enregistrer cette vidéo, autorise Apex à ajouter des vidéos dans Réglages > Apps > Apex > Photos.", "To save this video, allow Apex to add videos in Settings > Apps > Apex > Photos.")
        default:
            failure = L("L’ajout de vidéos à Photos est indisponible sur cet iPhone.", "Adding videos to Photos is unavailable on this iPhone.")
        }
    }
}

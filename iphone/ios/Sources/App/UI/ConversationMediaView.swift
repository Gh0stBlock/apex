// Native, conversation-scoped media. Images preview inline (in a 2-column grid when 2+ appear
// together); videos use native AVPlayerViewController with poster/aspect ratio and full-screen
// landscape playback; documents open in Quick Look. Explicit tap for downloads/playback.
import AVFoundation
import AVKit
import Photos
import QuickLook
import SwiftUI
import UIKit

private let mediaWillPlay = Notification.Name("ApexConversationMediaWillPlay")

/// A presenting view keeps its lease while Quick Look or another full-screen viewer covers it.
@MainActor final class MediaRotation {
    private static var viewers = 0
    private static var settleTask: Task<Void, Never>?
    private var active = true
    static var orientations: UIInterfaceOrientationMask { viewers == 0 ? .portrait : .allButUpsideDown }

    init() {
        Self.settleTask?.cancel(); Self.settleTask = nil
        Self.viewers += 1
        if Self.viewers == 1 { Self.updateOrientation() }
    }

    func release() {
        guard active else { return }
        active = false
        Self.viewers = max(0, Self.viewers - 1)
        if Self.viewers == 0 {
            Self.updateOrientation()
            // Modal dismiss transitions (fullScreenCover, Quick Look) can drop an immediate geometry update;
            // re-assert portrait after the transition finishes if the scene is still sideways.
            Self.settleTask?.cancel()
            Self.settleTask = Task { @MainActor in
                for ms in [150, 450, 900] {
                    try? await Task.sleep(for: .milliseconds(ms))
                    guard !Task.isCancelled, Self.viewers == 0 else { return }
                    Self.updateOrientation()
                }
            }
        }
    }

    isolated deinit { release() }

    private static func updateOrientation() {
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes {
            for window in scene.windows {
                var controller = window.rootViewController
                while let current = controller {
                    current.setNeedsUpdateOfSupportedInterfaceOrientations()
                    controller = current.presentedViewController
                }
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
        content
            .onChange(of: active, initial: true) { _, active in
                if active && rotation == nil { rotation = MediaRotation() }
                if !active { rotation?.release(); rotation = nil }
            }
            .onDisappear { rotation?.release(); rotation = nil }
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
    private var showUpdateHint: Bool { explicitMedia || MediaHints.containsExplicitLink(text) }
    private var liveServerEpoch: String? {
        guard store.online, let ep = store.client?.epoch, !ep.isEmpty else { return nil }
        return ep
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let refs, !refs.isEmpty {
                ForEach(MediaGallerySection.group(refs)) { section in
                    switch section {
                    case .imageGrid(let images):
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                            ForEach(images) { ref in
                                ConversationImageTile(conversation: conversation, ref: ref)
                            }
                        }
                    case .single(let ref):
                        ConversationMediaCard(conversation: conversation, ref: ref)
                    }
                }
            } else if !store.supportsConversationMedia {
                if showUpdateHint {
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
        // Keep a 1 pt height before the manifest resolves so onScrollVisibilityChange actually fires.
        .frame(maxWidth: .infinity, minHeight: refs == nil ? 1 : 0, alignment: .leading)
        .onScrollVisibilityChange(threshold: 0.01) { visible = $0 }
        // Instant local cache check (zero network) so cached media appears at its real height right away.
        .task(id: "\(lookupKey)-\(liveServerEpoch ?? "")") {
            guard !store.locked, refs == nil else { return }
            let serverEpoch = liveServerEpoch
            if let cached = await Task.detached { MediaCache.manifest(conversation, item: item, text: text, serverEpoch: serverEpoch) }.value, !Task.isCancelled {
                refs = cached
            }
        }
        .task(id: "\(visible)-\(scenePhase)-\(attempt)-\(store.online)-\(store.supportsConversationMedia)-\(liveServerEpoch ?? "")-\(lookupKey)") {
            guard visible, scenePhase == .active, !store.locked else { return }
            if !explicitMedia && attempt == 0 && MediaEmptyLookup.keys.contains(lookupKey) { refs = []; return }
            let serverEpoch = liveServerEpoch
            if refs == nil { refs = await Task.detached { MediaCache.manifest(conversation, item: item, text: text, serverEpoch: serverEpoch) }.value }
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

/// Compact grid tile used when an answer includes 2+ images together.
private struct ConversationImageTile: View {
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let conversation: String; let ref: ConversationMedia
    @State private var image: UIImage?; @State private var visible = false
    @State private var previewFailed = false; @State private var previewAttempt = 0
    @State private var presentedImage: PresentedImage?

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            if let image {
                Button { presentedImage = PresentedImage(image: image) } label: {
                    Image(uiImage: image).resizable().scaledToFill()
                        .frame(maxWidth: .infinity).frame(height: 152).clipped()
                }
                .buttonStyle(.plain)
                .accessibilityLabel(L("Agrandir l’image \(ref.name)", "Enlarge image \(ref.name)"))
                .accessibilityIdentifier("media.image.\(ref.id)")
            } else if previewFailed {
                VStack(spacing: 6) {
                    Image(systemName: "photo").font(.title3).foregroundStyle(Theme.faint)
                    Button { previewAttempt += 1 } label: { Text(L("Réessayer", "Retry")).font(.caption2.weight(.semibold)) }
                }
                .frame(maxWidth: .infinity).frame(height: 152).background(Theme.code)
            } else {
                Theme.code.frame(maxWidth: .infinity).frame(height: 152).overlay(ProgressView().controlSize(.small))
            }
            Text(ref.name)
                .font(.caption2.weight(.medium)).foregroundStyle(.white).lineLimit(1)
                .padding(.horizontal, 8).padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(LinearGradient(colors: [.black.opacity(0.65), .clear], startPoint: .bottom, endPoint: .top))
                .allowsHitTesting(false)
        }
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(Theme.border, lineWidth: 0.75))
        .onScrollVisibilityChange(threshold: 0.01) {
            visible = $0
            if !$0 && presentedImage == nil { image = nil }
        }
        .onChange(of: presentedImage?.id) { _, current in
            if current == nil && !visible { image = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            if presentedImage == nil { image = nil }
        }
        .task(id: "\(visible)-\(scenePhase)-\(previewAttempt)") {
            guard visible, scenePhase == .active, ref.available, image == nil else { return }
            previewFailed = false
            do {
                let value = try await store.mediaPreview(conversation, ref: ref)
                if !Task.isCancelled { image = value }
            } catch { if !Task.isCancelled { previewFailed = true } }
        }
        .fullScreenCover(item: $presentedImage) {
            ImageViewer(image: $0.image, loadOriginal: { try await store.mediaFile(conversation, ref: ref) { _ in } })
        }
        .allowsMediaRotation(while: presentedImage != nil)
    }
}

private struct VideoMetadata: Sendable {
    let poster: UIImage?
    let aspect: CGFloat?
    let duration: String?

    func withoutPoster() -> VideoMetadata { VideoMetadata(poster: nil, aspect: aspect, duration: duration) }
}

private func loadVideoMetadata(from url: URL) async -> VideoMetadata {
    let asset = AVURLAsset(url: url)
    var aspect: CGFloat?
    if let track = try? await asset.loadTracks(withMediaType: .video).first,
       let size = try? await track.load(.naturalSize),
       let transform = try? await track.load(.preferredTransform) {
        let transformed = size.applying(transform)
        let w = abs(transformed.width), h = abs(transformed.height)
        if w > 0, h > 0 { aspect = w / h }
    }
    var durationText: String?
    if let dur = try? await asset.load(.duration), dur.isNumeric, dur.seconds.isFinite, dur.seconds > 0 {
        let total = Int(dur.seconds.rounded())
        let h = total / 3600, m = (total % 3600) / 60, s = total % 60
        durationText = h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
    let gen = AVAssetImageGenerator(asset: asset)
    gen.appliesPreferredTrackTransform = true
    gen.maximumSize = CGSize(width: 720, height: 720)
    let poster = (try? await gen.image(at: .zero).image).map { UIImage(cgImage: $0) }
    return VideoMetadata(poster: poster, aspect: aspect, duration: durationText)
}

/// Wraps AVPlayerViewController natively so fullscreen, scrubbing, rotation and lifecycle behave cleanly.
private struct NativePlayerController: UIViewControllerRepresentable {
    let player: AVPlayer
    @Binding var isNativeFullscreen: Bool

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let vc = AVPlayerViewController()
        vc.player = player
        vc.showsPlaybackControls = true
        vc.allowsPictureInPicturePlayback = false
        vc.updatesNowPlayingInfoCenter = false
        vc.delegate = context.coordinator
        vc.view.backgroundColor = .black
        return vc
    }

    func updateUIViewController(_ vc: AVPlayerViewController, context: Context) {
        context.coordinator.parent = self
        if vc.player !== player { vc.player = player }
    }

    @MainActor final class Coordinator: NSObject, AVPlayerViewControllerDelegate {
        var parent: NativePlayerController
        init(_ parent: NativePlayerController) { self.parent = parent }

        func playerViewController(_ playerViewController: AVPlayerViewController, willBeginFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
            parent.isNativeFullscreen = true
        }

        func playerViewController(_ playerViewController: AVPlayerViewController, willEndFullScreenPresentationWithAnimationCoordinator coordinator: UIViewControllerTransitionCoordinator) {
            coordinator.animate(alongsideTransition: nil) { [weak self] _ in
                Task { @MainActor in self?.parent.isNativeFullscreen = false }
            }
        }
    }
}

/// Dedicated full-screen rotatable player sharing the live AVPlayer without interrupting playback.
private struct FullscreenVideoPlayer: View {
    @Environment(\.dismiss) private var dismiss
    let player: AVPlayer
    let title: String
    @State private var nestedFullscreen = false

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            NativePlayerController(player: player, isNativeFullscreen: $nestedFullscreen)
                .ignoresSafeArea()
            HStack {
                Text(title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .background(.black.opacity(0.45), in: Capsule())
                Spacer()
                Button { dismiss() } label: {
                    Image(systemName: "xmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 44, height: 44)
                        .background(.white.opacity(0.2), in: Circle())
                }
                .accessibilityLabel(L("Fermer", "Close"))
                .accessibilityIdentifier("media.fullscreen.close")
            }
            .padding(16)
        }
        .statusBarHidden()
    }
}

private struct ConversationMediaCard: View {
    private enum FileAction { case preview, play, saveVideo }
    private enum FullscreenModal: Identifiable {
        case image(PresentedImage)
        case video(AVPlayer)
        var id: String {
            switch self {
            case .image(let p): "img-\(p.id.uuidString)"
            case .video(let p): "vid-\(ObjectIdentifier(p))"
            }
        }
    }
    @Environment(AppStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let conversation: String; let ref: ConversationMedia
    @State private var image: UIImage?; @State private var visible = false
    @State private var previewFailed = false; @State private var previewAttempt = 0
    @State private var modal: FullscreenModal?; @State private var document: URL?
    @State private var player: AVPlayer?; @State private var observation: NSKeyValueObservation?
    @State private var isNativeFullscreen = false
    @State private var videoMeta: VideoMetadata?
    @State private var download: Task<Void, Never>?; @State private var progress: Double?
    @State private var writingToPhotos = false; @State private var videoSaved = false
    @State private var failure: String?; @State private var hasPlayed = false; @State private var audioOwner: UUID?

    private var presentingFullscreen: Bool {
        if case .video = modal { return true }
        return false
    }

    private var symbol: String { ref.kind == .image ? "photo" : ref.kind == .video ? "play.rectangle" : ref.kind == .audio ? "waveform" : "doc.text" }
    private var height: CGFloat { min(280, max(120, 320 / max(ref.aspect, 0.2))) }
    private var videoPlayerHeight: CGFloat {
        guard let aspect = videoMeta?.aspect, aspect > 0 else { return 220 }
        return min(380, max(190, 340 / max(aspect, 0.45)))
    }
    private var recording: Bool { let s = store.composerDraft(store.selected).dictation.state; return s == .preparing || s == .recording || s == .transcribing }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: symbol).foregroundStyle(Theme.accent)
                Text(ref.name).font(.caption.weight(.medium)).lineLimit(2).foregroundStyle(Theme.text)
                Spacer(minLength: 8)
                if ref.kind == .video, let player {
                    Button {
                        Haptics.selection()
                        modal = .video(player)
                    } label: {
                        Label(L("Plein écran", "Full screen"), systemImage: "arrow.up.left.and.arrow.down.right")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.accentText)
                            .padding(.horizontal, 8).padding(.vertical, 5)
                            .background(Theme.code, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("media.fullscreen.\(ref.id)")
                } else {
                    if let dur = videoMeta?.duration, ref.kind == .video {
                        Text(dur).font(.caption2.monospacedDigit()).foregroundStyle(Theme.muted)
                    }
                    Text(ref.byteLabel).font(.caption2).foregroundStyle(Theme.faint)
                }
            }
            .padding(12)
            if !ref.available {
                Text(ConversationMediaError.tooLarge.errorDescription ?? "").font(.caption).foregroundStyle(Theme.muted).padding([.horizontal, .bottom], 12)
            } else if ref.kind == .image {
                if let image {
                    Button { modal = .image(PresentedImage(image: image)) } label: {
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
                if presentingFullscreen {
                    Color.black
                        .frame(height: ref.kind == .video ? videoPlayerHeight : 96)
                        .accessibilityIdentifier("media.player.\(ref.id)")
                } else {
                    NativePlayerController(player: player, isNativeFullscreen: $isNativeFullscreen)
                        .frame(height: ref.kind == .video ? videoPlayerHeight : 96)
                        .accessibilityIdentifier("media.player.\(ref.id)")
                }
            } else if ref.kind == .video {
                Button { open(.play) } label: {
                    ZStack {
                        if let poster = videoMeta?.poster {
                            Image(uiImage: poster)
                                .resizable()
                                .scaledToFill()
                                .frame(maxWidth: .infinity)
                                .frame(height: min(260, videoPlayerHeight))
                                .clipped()
                                .overlay(Color.black.opacity(0.28))
                        } else {
                            Theme.code.frame(maxWidth: .infinity).frame(height: videoMeta?.aspect != nil ? min(260, videoPlayerHeight) : (hasPlayed ? videoPlayerHeight : 140))
                        }
                        VStack(spacing: 8) {
                            Image(systemName: "play.fill")
                                .font(.title2)
                                .foregroundStyle(.white)
                                .frame(width: 52, height: 52)
                                .background(Theme.accent.opacity(0.92), in: Circle())
                                .shadow(color: .black.opacity(0.25), radius: 8, y: 3)
                            Text(L("Lire la vidéo", "Play video"))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(videoMeta?.poster != nil ? .white : Theme.text)
                                .padding(.horizontal, 10).padding(.vertical, 3)
                                .background((videoMeta?.poster != nil ? Color.black.opacity(0.45) : Color.clear), in: Capsule())
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(download != nil)
                .accessibilityIdentifier("media.open.\(ref.id)")
            } else {
                Button { open(ref.kind == .document ? .preview : .play) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: ref.kind == .document ? "doc.text.magnifyingglass" : "play.circle.fill").font(.title2)
                        Text(ref.kind == .document ? L("Ouvrir le document", "Open document") : L("Écouter", "Listen")).font(.subheadline.weight(.medium))
                        Spacer()
                    }
                    .frame(minHeight: hasPlayed ? 96 : 52).padding(.horizontal, 12).contentShape(Rectangle())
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
                HStack(spacing: 12) {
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
        .onScrollVisibilityChange(threshold: 0.01) {
            visible = $0
            if !$0 && !isNativeFullscreen && !presentingFullscreen {
                stopPlayer()
                if modal == nil { image = nil }
                if player == nil { videoMeta = videoMeta?.withoutPoster() }
            }
        }
        .onChange(of: modal?.id) { _, current in
            if current == nil && !visible { image = nil }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            if modal == nil { image = nil }
            if player == nil && !isNativeFullscreen && !presentingFullscreen { videoMeta = videoMeta?.withoutPoster() }
        }
        .task(id: "\(visible)-\(scenePhase)-\(previewAttempt)") {
            guard visible, scenePhase == .active, ref.available, ref.kind == .image, image == nil else { return }
            previewFailed = false
            do {
                let value = try await store.mediaPreview(conversation, ref: ref)
                if !Task.isCancelled { image = value }
            } catch { if !Task.isCancelled { previewFailed = true } }
        }
        // If a video is already cached on the iPhone, load its poster frame, true aspect ratio and duration.
        .task(id: "\(ref.id)-\(visible)") {
            guard visible, ref.kind == .video, videoMeta?.poster == nil, let cachedURL = MediaCache.file(conversation, ref) else { return }
            let meta = await loadVideoMetadata(from: cachedURL)
            if !Task.isCancelled { videoMeta = meta }
        }
        .fullScreenCover(item: $modal) { item in
            switch item {
            case .image(let presented):
                ImageViewer(image: presented.image, loadOriginal: { try await store.mediaFile(conversation, ref: ref) { _ in } })
            case .video(let activePlayer):
                FullscreenVideoPlayer(player: activePlayer, title: ref.name)
            }
        }
        .quickLookPreview($document)
        .allowsMediaRotation(while: modal != nil || document != nil || isNativeFullscreen || (ref.kind == .video && player != nil))
        .onChange(of: scenePhase) { _, phase in
            if phase == .inactive {
                // Pause gently on brief overlays (Control Center, Face ID, Photos prompt) without killing playback or downloads.
                player?.pause()
            } else if phase == .background {
                modal = nil
                isNativeFullscreen = false
                stopPlayer()
                download?.cancel()
            }
        }
        .onChange(of: recording) { _, active in if active { stopPlayer() } }
        .onReceive(NotificationCenter.default.publisher(for: mediaWillPlay)) { note in
            if let current = player, (note.object as? AVPlayer) !== current { stopPlayer() }
        }
        .onDisappear {
            if !presentingFullscreen && !isNativeFullscreen {
                stopPlayer()
                download?.cancel()
            }
        }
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
                if ref.kind == .video && videoMeta == nil {
                    let meta = await loadVideoMetadata(from: url)
                    if !Task.isCancelled { videoMeta = meta }
                }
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

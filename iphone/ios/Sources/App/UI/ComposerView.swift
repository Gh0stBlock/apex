// The composer: text, photos, dictation, account settings and conversation controls.

import PhotosUI
import SwiftUI

struct ComposerView: View {
    @Environment(AppStore.self) private var store
    let conversationId: String?
    @Bindable var draft: ComposerDraft
    @State private var photos: [PhotosPickerItem] = []
    @State private var showConfig = false
    @FocusState private var focused: Bool

    private var working: Bool { conversationId.map { store.conv($0).isWorking } ?? false }
    private var summary: Summary? { store.summary(conversationId) }
    /// Sending while an answer runs is allowed: Apex queues the message, as on the Mac.
    private var canSend: Bool {
        !draft.sending && !draft.photoImporting && draft.photoImportError == nil && photos.isEmpty &&
            draft.dictation.state == .idle && (!draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !draft.images.isEmpty)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !draft.thumbs.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(draft.thumbs.enumerated()), id: \.offset) { i, img in
                            Image(uiImage: img).resizable().scaledToFill().frame(width: 56, height: 56).clipShape(RoundedRectangle(cornerRadius: 10))
                                .overlay(alignment: .topTrailing) {
                                    Button { draft.removePhoto(i) } label: {
                                        Image(systemName: "xmark.circle.fill").foregroundStyle(.white, .black.opacity(0.5)).frame(width: 44, height: 44)
                                    }
                                    .offset(x: 6, y: -6)
                                    .accessibilityLabel(L("Retirer l’image \(i + 1)", "Remove image \(i + 1)"))
                                    .accessibilityIdentifier("composer.photo.remove.\(i)")
                                }
                        }
                    }
                    .padding(.top, 6)
                }
            }
            if draft.photoImporting {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(L("Import des images…", "Importing images…")).font(.caption).foregroundStyle(Theme.muted)
                    Spacer()
                    Button { draft.cancelPhotoImport() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                        .accessibilityLabel(L("Annuler l’import", "Cancel import"))
                }
                .accessibilityIdentifier("composer.photos.loading")
            }
            if let error = draft.photoImportError {
                VStack(alignment: .leading, spacing: 4) {
                    Text(error).font(.caption).foregroundStyle(Theme.danger)
                    HStack(spacing: 16) {
                        Button { draft.retryPhotos() } label: { Text(L("Réessayer", "Retry")).frame(minHeight: 44) }.accessibilityIdentifier("composer.photos.retry")
                        Button { draft.dismissPhotoError() } label: { Text(L("Continuer sans", "Continue without")).frame(minHeight: 44) }.accessibilityIdentifier("composer.photos.dismiss")
                    }
                    .font(.caption.weight(.semibold)).frame(minHeight: 44)
                }
            }
            if draft.dictation.state != .idle {
                DictationBar(dictation: draft.dictation) { result in
                    if let result, !result.isEmpty { draft.text += (draft.text.isEmpty ? "" : " ") + result }
                }
            } else {
                TextField(conversationId == nil ? L("Que veux-tu faire ?", "What do you want to do?") : L("Répondre…", "Reply…"), text: $draft.text, axis: .vertical)
                    .lineLimit(1...8).font(.body).focused($focused).foregroundStyle(Theme.text).submitLabel(.return)
                    .accessibilityIdentifier("composer.input")
            }
            if let id = summary?.scheduledAccountId, let account = store.account(id) {
                Text(L("Prochain compte · \(account.label)", "Next account · \(account.label)")).font(.caption).foregroundStyle(Theme.muted)
            }
            if summary?.pendingConfiguration == true {
                Text(L("Les réglages s’appliqueront à la prochaine réponse.", "Settings take effect on the next response.")).font(.caption).foregroundStyle(Theme.muted)
            }
            HStack(spacing: 10) {
                PhotosPicker(selection: $photos, maxSelectionCount: max(1, 4 - draft.images.count), matching: .images) {
                    Image(systemName: "plus").font(.body.weight(.medium)).frame(width: 44, height: 44)
                }
                .accessibilityLabel(L("Ajouter des photos", "Add photos")).accessibilityIdentifier("composer.photos.add")
                .disabled(draft.photoImporting || draft.photoImportError != nil || draft.sending || draft.images.count >= 4)
                ConfigChip(conversationId: conversationId) { showConfig = true }.frame(maxWidth: .infinity, alignment: .leading)
                if draft.dictation.state == .idle && !draft.sending {
                    Button { draft.dictation.start(store: store) } label: { Image(systemName: "mic").font(.body).frame(width: 44, height: 44) }
                        .accessibilityLabel(L("Dicter", "Dictate")).accessibilityIdentifier("composer.dictate")
                }
                if working {
                    Button { Task { await store.interrupt() } } label: {
                        Image(systemName: "stop.fill").font(.footnote).foregroundStyle(.white)
                            .frame(width: 32, height: 32).background(Theme.text, in: Circle()).frame(width: 44, height: 44)
                    }
                    .accessibilityLabel(L("Arrêter", "Stop")).accessibilityIdentifier("composer.stop")
                }
                if !working || !draft.text.isEmpty || !draft.images.isEmpty {
                    Button { send() } label: {
                        Image(systemName: "arrow.up").font(.body.weight(.semibold)).foregroundStyle(.white)
                            .frame(width: 32, height: 32).background(canSend ? Theme.accent : Theme.accent.opacity(0.35), in: Circle()).frame(width: 44, height: 44)
                    }
                    .disabled(!canSend).accessibilityLabel(L("Envoyer", "Send")).accessibilityIdentifier("composer.send")
                }
            }
            .foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .cardSurface(stroke: focused ? Theme.borderStrong : Theme.border, radius: 22)
        .shadow(color: .black.opacity(0.05), radius: 6, y: 2)
        .padding(.horizontal, 12).padding(.bottom, 6)
        .onChange(of: store.restoredDraft, initial: true) {
            guard conversationId == nil, let d = store.restoredDraft else { return }
            store.restoredDraft = nil
            draft.text = draft.text.isEmpty ? d.text : draft.text + "\n" + d.text
            let restored = d.images.compactMap { b64 in Data(base64Encoded: b64).flatMap { UIImage.downsampled(from: $0, maxPixels: 180) }.map { (b64, $0) } }
            draft.images = Array((draft.images + restored.map(\.0)).prefix(4))
            draft.thumbs = Array((draft.thumbs + restored.map(\.1)).prefix(4))
        }
        .onDisappear { draft.retainVoice() }
        .onChange(of: photos) {
            guard !photos.isEmpty else { return }
            let selection = photos; photos = []; draft.importPhotos(selection)
        }
        .sheet(isPresented: $showConfig) {
            ConfigSheet(conversationId: conversationId).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
        }
    }

    private func send() {
        guard canSend else { return }
        let t = draft.text, imgs = draft.images, th = draft.thumbs, destination = conversationId, owner = draft
        let revision = owner.beginSend()
        owner.sending = true; owner.text = ""; owner.images = []; owner.thumbs = []
        Task {
            if await store.send(text: t, images: imgs, to: destination, composerRevision: revision) == .notSent {
                owner.text = owner.text.isEmpty ? t : t + "\n" + owner.text
                owner.images = Array((imgs + owner.images).prefix(4))
                owner.thumbs = Array((th + owner.thumbs).prefix(4))
            }
            owner.finishSend(); owner.sending = false
        }
    }
}

private struct ConfigChip: View {
    @Environment(AppStore.self) private var store
    let conversationId: String?; let action: () -> Void

    var body: some View {
        let s = store.summary(conversationId)
        let account = store.account(conversationId == nil ? store.newDraft.accountId : s?.accountId)
        let model = ModelNames.label(conversationId == nil ? store.newDraft.model : s?.model, account: account)
        let effort = conversationId == nil ? store.newDraft.effort : s?.effort
        Button(action: action) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    AccountBadge(account: account, size: 16)
                    Text(model).lineLimit(1)
                    if let effort { Text("·"); Text(Efforts.label(effort)).lineLimit(1) }
                    Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                }.fixedSize(horizontal: true, vertical: false)
                HStack(spacing: 6) {
                    AccountBadge(account: account, size: 16)
                    Text(model).lineLimit(1).truncationMode(.tail)
                    Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
                }
            }
            .font(.footnote).foregroundStyle(Theme.muted).frame(minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(L("Compte et modèle", "Account and model"))
        .accessibilityValue([account?.label, model, effort.map(Efforts.label)].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("composer.config")
    }
}

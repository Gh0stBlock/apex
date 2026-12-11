import Foundation
import FluidAudio

/// Installs a pinned local French synthesis model in a separate staging directory.
enum NaturalVoiceInstaller {
    static func install(root: URL) async -> (ok: Bool, detail: String?) {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let destination = root.appendingPathComponent(ModelManifest.voiceFolder, isDirectory: true)
            if (try? ModelVerifier.verifyFolder(destination, manifest: ModelManifest.voice, label: ModelManifest.voiceFolder)) != nil {
                return (true, "reused")
            }
            let staging = root.appendingPathComponent(".voice-install-\(UUID().uuidString)", isDirectory: true)
            try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
            InstallState.shared.setStaging(staging)
            defer { try? fm.removeItem(at: staging); InstallState.shared.setStaging(nil); ModelHub.offlineMode = true }
            ModelHub.offlineMode = false
            ModelRegistry.baseURL = "https://huggingface.co"
            ModelRegistry.repoOverrides = [:]
            ModelRegistry.revisionOverrides = [ModelManifest.voiceRepo: ModelManifest.voiceRevision]
            let voiceDir = try await Supertonic3ResourceDownloader.ensureModels(directory: staging, veVariant: "ane-int4")
            _ = try await Supertonic3ResourceDownloader.downloadVoiceStyle(.m1, directory: staging)
            ModelHub.offlineMode = true
            try ModelVerifier.prune(voiceDir, manifest: ModelManifest.voice)
            try ModelVerifier.verifyFolder(voiceDir, manifest: ModelManifest.voice, label: ModelManifest.voiceFolder)
            let manager = Supertonic3Manager(directory: staging)
            try await manager.initialize()
            let style = try Supertonic3VoiceStyle.load(from: voiceDir.appendingPathComponent("voice_styles/M1.json"))
            _ = try await manager.synthesize(text: "Bonjour.", language: "fr", style: style)
            guard InstallState.shared.beginCommit() else { return (false, "interrupted") }
            var previous: URL?
            do {
                if fm.fileExists(atPath: destination.path) {
                    let backup = root.appendingPathComponent(".voice-previous-\(UUID().uuidString)")
                    try fm.moveItem(at: destination, to: backup)
                    previous = backup
                }
                try fm.moveItem(at: voiceDir, to: destination)
                if let previous { try? fm.removeItem(at: previous) }
            } catch {
                if let previous, !fm.fileExists(atPath: destination.path) { try? fm.moveItem(at: previous, to: destination) }
                _ = InstallState.shared.endCommit()
                throw error
            }
            if InstallState.shared.endCommit() { return (false, "interrupted") }
            return (true, nil)
        } catch {
            return (false, String(error.localizedDescription.prefix(300)))
        }
    }
}

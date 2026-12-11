import CoreML
import CryptoKit
import Foundation
import FluidAudio

/// Compiled manifest of the two local models. A model folder must contain exactly these
/// files (plus their parent directories) and nothing else: FluidAudio loads optional files
/// such as a CTC head when they are present, so an extra file would change behaviour.
enum ModelManifest {
    static let parakeetFolder = "parakeet-ultra"
    static let vadFolder = "silero-vad"
    static let vadBundle = "silero-vad-unified-256ms-v6.2.1.mlmodelc"

    /// Hugging Face commits the hashes below were recorded from.
    static let parakeetRepo = "FluidInference/parakeet-ultra-coreml"
    static let parakeetRevision = "95eaa59a39d4394f047a4dc5cce480388a60d1b6"
    static let vadRepo = "FluidInference/silero-vad-coreml"
    static let vadRevision = "b419383c55c110e2c9271fa6ee0ea83d03c70d96"
    static let voiceFolder = "supertonic-3"
    static let voiceRepo = "FluidInference/supertonic-3-coreml"
    static let voiceRevision = "2b5b939dfa1bca362c5212dcafeb8aadde90b1bc"

    /// Supertonic 3 French synthesis assets, fixed ANE int4 variant and M1 voice.
    static let voice: [String: String] = [
        "DurationPredictor.mlmodelc/analytics/coremldata.bin": "b836b72b388c2bc009a13bcc495cd08278a1742b1a866cdaf7faab7d80786bcb",
        "DurationPredictor.mlmodelc/coremldata.bin": "3ee71b864377bd54479f6b07d141ed37c9fc49718aba6dba21c56cc5cb975be0",
        "DurationPredictor.mlmodelc/model.mil": "e87f25d43a28b967628e6c0089535390687203e54520e7e3223c771b26fbc0bd",
        "DurationPredictor.mlmodelc/weights/weight.bin": "7f709c544087966d6b2538ac50b7a4014d6e1049e21d713cf3bc71c4c5b9307c",
        "TextEncoder.mlmodelc/analytics/coremldata.bin": "b39c208b46f180dcbf4cfcd3b4437eeb93371fb77d6d636b99ca3ddff5327253",
        "TextEncoder.mlmodelc/coremldata.bin": "4349aa84bb4a4731e3be09eb235e1816a3d0c88500b151479e08fe15662a446c",
        "TextEncoder.mlmodelc/model.mil": "6ef23a27a343f540bee78f5b2e85bbd83443c960c151d0e3bd57ffe5c6082ed1",
        "TextEncoder.mlmodelc/weights/weight.bin": "7c7afa5d02426a8a363c9cef0e27ce64a5c57a67d1a59f60aac0ac58ffb9877f",
        "VectorEstimatorVariants/VectorEstimator_L128_int4.mlmodelc/analytics/coremldata.bin": "7bc35092cc1cf49dd0d636872b834a8af7163cff04f2d4971d694da59cdf1e0c",
        "VectorEstimatorVariants/VectorEstimator_L128_int4.mlmodelc/coremldata.bin": "f2ef040d1fa25f7a4bffcb7e1932fed6c3a216c28809fb6f60c24174aa5176d0",
        "VectorEstimatorVariants/VectorEstimator_L128_int4.mlmodelc/model.mil": "a78dffeaa0f087d574789f4b42c10a35862d6cc59cb09fce187108a11c612d7a",
        "VectorEstimatorVariants/VectorEstimator_L128_int4.mlmodelc/weights/weight.bin": "1ef6a7d8fefe4b785cbb96532ce2c1bf479471bbeabcec04c2e893550ea8e2a3",
        "VectorEstimatorVariants/VectorEstimator_L256_int4.mlmodelc/analytics/coremldata.bin": "5e154dc53fb21bc33d0ac10a9a5ce9ca2d45172d87c258dd6772a2cc8bfd7536",
        "VectorEstimatorVariants/VectorEstimator_L256_int4.mlmodelc/coremldata.bin": "f9629c8cc85e15853f2edde4ec36e7abc4eae5b6707dd95eedbeb19fb2c9382a",
        "VectorEstimatorVariants/VectorEstimator_L256_int4.mlmodelc/model.mil": "35ddb3cd2ba5de724cd30e7465bc4eae9b7bf2bbbc030b312203c7e76a88142f",
        "VectorEstimatorVariants/VectorEstimator_L256_int4.mlmodelc/weights/weight.bin": "71ca80054430e290efa804aa88a3c862d6edb901367af8dd7db5a70f49ae623c",
        "VectorEstimatorVariants/VectorEstimator_L512_int4.mlmodelc/analytics/coremldata.bin": "981debe92ec0b3a942dc275155da876272a9137ada8e78dcc60d8c25f3248776",
        "VectorEstimatorVariants/VectorEstimator_L512_int4.mlmodelc/coremldata.bin": "6abedfe4ae4d4cffb5ad29f20bb1fd5516113ce275e3556c9a711fdc4215ef84",
        "VectorEstimatorVariants/VectorEstimator_L512_int4.mlmodelc/model.mil": "f3813c0220c72bb7b039decdcaaa89dac8cab188a2d3e5847b8fb17f09dca2df",
        "VectorEstimatorVariants/VectorEstimator_L512_int4.mlmodelc/weights/weight.bin": "fd60d308e99c5be4796981f54bff2e0fe6983706bd31b48f331ddcd3239524a9",
        "Vocoder.mlmodelc/analytics/coremldata.bin": "4fe1b825137629a96dc58a1339bc4ece32041b755f99d638f21a153f2e7faed6",
        "Vocoder.mlmodelc/coremldata.bin": "dbf54fc98879ee1c9a213452e16d09367f3c34ad489b175bcae7ef5f74f8d121",
        "Vocoder.mlmodelc/model.mil": "5f57d6b16a4ee7237e046a423c265aa2c487857eb0003bba1c89fa66e577353f",
        "Vocoder.mlmodelc/weights/weight.bin": "b45e4c17a45cc4de30dcedae9f662548aa35f8f9763632c342b8bbef3089fcee",
        "tts.json": "42078d3aef1cd43ab43021f3c54f47d2d75ceb4e75f627f118890128b06a0d09",
        "unicode_indexer.json": "9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f",
        "voice_styles/M1.json": "e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b",
    ]

    static let parakeet: [String: String] = [
        "Decoder.mlmodelc/analytics/coremldata.bin": "fe92b6cfaa012abd5248c0bc877832f19807015abffc60d87b8ccc8ccb48b3b5",
        "Decoder.mlmodelc/coremldata.bin": "3b06e66768f0df7e21795f50e2b29300e33eeb1a2579dc42c695279c2d308497",
        "Decoder.mlmodelc/model.mil": "956f600207f88396017ca5c96cfa3acd5bfee60835a5b44b762e033a8fb28955",
        "Decoder.mlmodelc/weights/weight.bin": "02a0d219f281b9665bc10c8768649403b2eebbbf4b44c627041d948e0de11bb4",
        "Encoder.mlmodelc/analytics/coremldata.bin": "d87101d824d6723cf95304da33755c3c60e762663b9ef2b0c4bd0aa166a09a0d",
        "Encoder.mlmodelc/coremldata.bin": "397a84a4062f563cbc5f56077c674f09a61d85be5090f61d2f1932afb92ac0fe",
        "Encoder.mlmodelc/model.mil": "f5d601568a4171d99a314c0fe3f6bc67715da2623732a3fb566e050ea83e5848",
        "Encoder.mlmodelc/weights/weight.bin": "315ba01f33cadbf601d43ac7f5c86208b7aa75fdaa34705c9869d5abe3521c9b",
        "JointDecisionv3.mlmodelc/analytics/coremldata.bin": "68d38ca646aebafa7a9329e2efda50f5767c49e89fdb5f77f212072bb66f97c4",
        "JointDecisionv3.mlmodelc/coremldata.bin": "5e3af5a4ce686f6c237cadbd9284e10d333bc0e1546633cd0e430e6194044bc4",
        "JointDecisionv3.mlmodelc/model.mil": "791b3c3cf3eb2079c84623fc880f6bba008d1366e5f8b03e9a8ed8bd4d7194a0",
        "JointDecisionv3.mlmodelc/weights/weight.bin": "3f310b85b82341c53ec383025ab094a4e462ee1c592e1ad7c6bfe39cff66ca25",
        "Preprocessor.mlmodelc/analytics/coremldata.bin": "c9beeb989c8d66f8be11df59bc6df277ec76cee404f6865b46243835ef562f6d",
        "Preprocessor.mlmodelc/coremldata.bin": "dbde3f2300842c1fd51ef3ff948a0bcffe65ffd2dca10707f2509f32c1d65b1d",
        "Preprocessor.mlmodelc/metadata.json": "2a98699e22d279dd37fa1d238aeb1c6db1df0d6fad687775324157689d8f3acf",
        "Preprocessor.mlmodelc/model.mil": "4b8518a956450fec57f06c2a21bdffc26973f7f1fa6842fb38fe917f896b6b93",
        "Preprocessor.mlmodelc/weights/weight.bin": "129b76e3aeafa8afa3ea76d995b964b145fe83700d579f6ff42c4c38fa0968ea",
        "parakeet_vocab.json": "7ec60e05f1b24480736ec0eed40900f4626bce1fa9a60fd700ec7e2a59198735",
    ]

    static let vad: [String: String] = [
        "\(vadBundle)/analytics/coremldata.bin": "8067594eb3126ab8318af507f0c00cabfed40d5fedb8a0ee5075dd02e903d909",
        "\(vadBundle)/coremldata.bin": "7db35a4fd995222a7fb0129713473b15d1462572ab4a2e5e4d56bcaad9e40f41",
        "\(vadBundle)/metadata.json": "2740be542c611e1ba358e1849b4e265c65cdf0b17192767e1e5de86a31ac94d6",
        "\(vadBundle)/model.mil": "c6a9d1bf22d413265da0a07a1d14151c3ea2fad296b3aa5859275b33ef1c3270",
        "\(vadBundle)/weights/weight.bin": "53ecc8b5081146140ab654c89109cf001f2183abddd7a2411c5081feeffff063",
    ]

    static let folders: [(name: String, manifest: [String: String])] = [
        (parakeetFolder, parakeet),
        (vadFolder, vad),
    ]
}

struct ModelError: LocalizedError {
    let detail: String
    var errorDescription: String? { detail }
}

enum ModelVerifier {
    /// Checks one model folder: no unexpected entry, no symlink, every manifest file present
    /// with the expected SHA-256. `label` prefixes paths in the error detail.
    static func verifyFolder(_ folder: URL, manifest: [String: String], label: String) throws {
        let fm = FileManager.default
        var isDirectory: ObjCBool = false
        guard fm.fileExists(atPath: folder.path, isDirectory: &isDirectory), isDirectory.boolValue else {
            throw ModelError(detail: "missing folder \(label)")
        }
        if let type = try? fm.attributesOfItem(atPath: folder.path)[.type] as? FileAttributeType, type == .typeSymbolicLink {
            throw ModelError(detail: "symlink not allowed: \(label)")
        }
        var allowedDirectories = Set<String>()
        for path in manifest.keys {
            var parts = path.split(separator: "/").dropLast()
            while !parts.isEmpty {
                allowedDirectories.insert(parts.joined(separator: "/"))
                parts = parts.dropLast()
            }
        }
        let entries: [String]
        do { entries = try fm.subpathsOfDirectory(atPath: folder.path) } catch {
            throw ModelError(detail: "cannot list \(label)")
        }
        for entry in entries.sorted() {
            let attributes = try? fm.attributesOfItem(atPath: folder.appendingPathComponent(entry).path)
            let type = attributes?[.type] as? FileAttributeType
            switch type {
            case .typeRegular?:
                guard manifest[entry] != nil else { throw ModelError(detail: "extra file \(label)/\(entry)") }
            case .typeDirectory?:
                guard allowedDirectories.contains(entry) else { throw ModelError(detail: "extra directory \(label)/\(entry)") }
            default:
                throw ModelError(detail: "unexpected entry \(label)/\(entry)")
            }
        }
        for path in manifest.keys.sorted() {
            let file = folder.appendingPathComponent(path)
            guard let handle = try? FileHandle(forReadingFrom: file) else {
                throw ModelError(detail: "missing file \(label)/\(path)")
            }
            defer { try? handle.close() }
            var digest = SHA256()
            do {
                while let chunk = try handle.read(upToCount: 4 * 1_048_576), !chunk.isEmpty {
                    digest.update(data: chunk)
                }
            } catch {
                throw ModelError(detail: "cannot read \(label)/\(path)")
            }
            let actual = digest.finalize().map { String(format: "%02x", $0) }.joined()
            guard actual == manifest[path] else { throw ModelError(detail: "hash mismatch \(label)/\(path)") }
        }
    }

    /// Verifies both model folders under a voice models directory.
    static func verifyAll(_ root: URL) throws {
        for (name, manifest) in ModelManifest.folders {
            try verifyFolder(root.appendingPathComponent(name, isDirectory: true), manifest: manifest, label: name)
        }
    }

    /// Deletes every file and directory of a staged download that is not part of the manifest.
    static func prune(_ folder: URL, manifest: [String: String]) throws {
        let fm = FileManager.default
        var keepDirectories = Set<String>()
        for path in manifest.keys {
            var parts = path.split(separator: "/").dropLast()
            while !parts.isEmpty {
                keepDirectories.insert(parts.joined(separator: "/"))
                parts = parts.dropLast()
            }
        }
        // Deepest paths first so files go before their directories.
        let entries = try fm.subpathsOfDirectory(atPath: folder.path).sorted { $0.count > $1.count }
        for entry in entries {
            let url = folder.appendingPathComponent(entry)
            let type = (try? fm.attributesOfItem(atPath: url.path))?[.type] as? FileAttributeType
            if type == .typeDirectory, keepDirectories.contains(entry) { continue }
            if type == .typeRegular, manifest[entry] != nil { continue }
            if fm.fileExists(atPath: url.path) || type == .typeSymbolicLink { try fm.removeItem(at: url) }
        }
    }
}

/// Loads the verified local models. Never touches the network (offline mode is on).
enum LocalModels {
    static func loadVad(_ root: URL, threshold: Float?) throws -> VadManager {
        let configuration = MLModelConfiguration()
        configuration.computeUnits = .cpuOnly
        let url = root.appendingPathComponent(ModelManifest.vadFolder).appendingPathComponent(ModelManifest.vadBundle)
        let model = try MLModel(contentsOf: url, configuration: configuration)
        var config = VadConfig.default
        config.computeUnits = .cpuOnly
        if let threshold { config.defaultThreshold = threshold }
        return VadManager(config: config, vadModel: model)
    }

    static func loadParakeet(_ root: URL) async throws -> AsrManager {
        let models = try AsrModels.loadLocal(from: root.appendingPathComponent(ModelManifest.parakeetFolder, isDirectory: true), version: .ultra)
        let manager = AsrManager()
        try await manager.loadModels(models)
        return manager
    }
}

/// State shared with the signal handler of the install mode.
final class InstallState: @unchecked Sendable {
    static let shared = InstallState()
    private let lock = NSLock()
    private var staging: URL?
    private var committing = false
    private var interrupted = false

    func setStaging(_ url: URL?) { lock.lock(); staging = url; lock.unlock() }

    /// Returns false when an interrupt already arrived.
    func beginCommit() -> Bool {
        lock.lock(); defer { lock.unlock() }
        if interrupted { return false }
        committing = true
        return true
    }

    func endCommit() -> Bool {
        lock.lock(); defer { lock.unlock() }
        committing = false
        return interrupted
    }

    /// Called from the signal source. Deletes staging and exits unless a commit is running,
    /// in which case the commit finishes first and exits afterwards.
    func interrupt() {
        lock.lock()
        interrupted = true
        let busy = committing
        let dir = staging
        lock.unlock()
        if busy { return }
        if let dir { try? FileManager.default.removeItem(at: dir) }
        Out.emit(["type": "installDone", "ok": false, "detail": "interrupted"])
        exit(1)
    }
}

enum ModelInstaller {
    /// FluidAudio's folder names may already match ours; only move when they differ.
    private static func moveStaged(_ source: URL, to destination: URL) throws {
        if source.standardizedFileURL.path == destination.standardizedFileURL.path { return }
        try FileManager.default.moveItem(at: source, to: destination)
    }

    /// The only network entry point of the helper, reachable only from --install-models.
    static func install(root: URL) async -> (ok: Bool, detail: String?) {
        let fm = FileManager.default
        do {
            try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path)
            for entry in try fm.contentsOfDirectory(atPath: root.path) where entry.hasPrefix(".install-") || entry.hasPrefix(".trash-") {
                try fm.removeItem(at: root.appendingPathComponent(entry))
            }
        } catch {
            return (false, "cannot prepare \(root.lastPathComponent): \(error.localizedDescription)")
        }

        // Reuse folders that already verify, without any network access.
        var missing: [(name: String, manifest: [String: String])] = []
        for model in ModelManifest.folders {
            let dest = root.appendingPathComponent(model.name, isDirectory: true)
            if (try? ModelVerifier.verifyFolder(dest, manifest: model.manifest, label: model.name)) == nil { missing.append(model) }
        }
        if missing.isEmpty {
            Out.emit(["type": "installProgress", "bytes": 100, "total": 100])
            return (true, "reused")
        }

        let staging = root.appendingPathComponent(".install-\(UUID().uuidString)", isDirectory: true)
        do {
            try fm.createDirectory(at: staging, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        } catch {
            return (false, "cannot create staging folder")
        }
        InstallState.shared.setStaging(staging)
        defer {
            try? fm.removeItem(at: staging)
            InstallState.shared.setStaging(nil)
        }

        do {
            ModelHub.offlineMode = false
            ModelRegistry.baseURL = "https://huggingface.co"
            ModelRegistry.repoOverrides = [:]
            ModelRegistry.revisionOverrides = [
                ModelManifest.parakeetRepo: ModelManifest.parakeetRevision,
                ModelManifest.vadRepo: ModelManifest.vadRevision,
            ]
            let progress = ProgressTracker()
            let needsParakeet = missing.contains { $0.name == ModelManifest.parakeetFolder }
            let needsVad = missing.contains { $0.name == ModelManifest.vadFolder }
            if needsParakeet {
                try await ModelHub.download(.parakeetUltra, to: staging, progressHandler: { p in
                    progress.report(min(1, p.fractionCompleted / 0.5) * 97)
                })
            }
            if needsVad {
                try await ModelHub.download(.vad, to: staging, progressHandler: { p in
                    progress.report(97 + min(1, p.fractionCompleted / 0.5))
                })
            }
            ModelHub.offlineMode = true

            // FluidAudio stores each repository under its folder name; move them to ours.
            var staged: [(name: String, url: URL)] = []
            if needsParakeet {
                let url = staging.appendingPathComponent(ModelManifest.parakeetFolder, isDirectory: true)
                try moveStaged(staging.appendingPathComponent(Repo.parakeetUltra.folderName, isDirectory: true), to: url)
                staged.append((ModelManifest.parakeetFolder, url))
            }
            if needsVad {
                let url = staging.appendingPathComponent(ModelManifest.vadFolder, isDirectory: true)
                try moveStaged(staging.appendingPathComponent(Repo.vad.folderName, isDirectory: true), to: url)
                staged.append((ModelManifest.vadFolder, url))
            }
            for item in staged {
                let manifest = ModelManifest.folders.first { $0.name == item.name }!.manifest
                try ModelVerifier.prune(item.url, manifest: manifest)
                try ModelVerifier.verifyFolder(item.url, manifest: manifest, label: item.name)
            }
            progress.report(98)

            // One full load so CoreML compiles before we report success.
            let loadRoot = staging
            let hasStagedVad = staged.contains { $0.name == ModelManifest.vadFolder }
            let hasStagedParakeet = staged.contains { $0.name == ModelManifest.parakeetFolder }
            if hasStagedVad { _ = try LocalModels.loadVad(loadRoot, threshold: nil) }
            if hasStagedParakeet { _ = try await LocalModels.loadParakeet(loadRoot) }
            progress.report(99)

            guard InstallState.shared.beginCommit() else { return (false, "interrupted") }
            var commitError: Error?
            for item in staged {
                let dest = root.appendingPathComponent(item.name, isDirectory: true)
                let manifest = ModelManifest.folders.first { $0.name == item.name }!.manifest
                if (try? ModelVerifier.verifyFolder(dest, manifest: manifest, label: item.name)) != nil { continue }
                do {
                    var trash: URL?
                    if fm.fileExists(atPath: dest.path) || (try? fm.attributesOfItem(atPath: dest.path)) != nil {
                        let t = root.appendingPathComponent(".trash-\(UUID().uuidString)")
                        try fm.moveItem(at: dest, to: t)
                        trash = t
                    }
                    try fm.moveItem(at: item.url, to: dest)
                    if let trash { try? fm.removeItem(at: trash) }
                } catch {
                    commitError = error
                    break
                }
            }
            let interrupted = InstallState.shared.endCommit()
            if let commitError { return (false, "commit failed: \(commitError.localizedDescription)") }
            if interrupted { return (false, "interrupted") }
            try ModelVerifier.verifyAll(root)
            progress.report(100)
            return (true, nil)
        } catch {
            ModelHub.offlineMode = true
            return (false, String("\(error.localizedDescription)".prefix(300)))
        }
    }
}

/// Throttled installProgress emitter (percent based, total 100).
final class ProgressTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var last = -1

    func report(_ percent: Double) {
        let value = max(0, min(100, Int(percent)))
        lock.lock()
        let changed = value > last
        if changed { last = value }
        lock.unlock()
        if changed { Out.emit(["type": "installProgress", "bytes": value, "total": 100]) }
    }
}

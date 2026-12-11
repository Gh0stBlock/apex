@preconcurrency import AVFoundation
import AppKit
import Foundation
import FluidAudio

/// Text to speech with AVSpeechSynthesizer. Requests are spoken one at a time.
/// No voice processing, no ducking: plain playback (echo strategy B).
@MainActor
final class Mouth: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    private struct Item {
        let id: String
        let text: String
        let voice: String?
    }

    private struct Current {
        let id: String
        let utterance: AVSpeechUtterance?
        var startedAt: Double?
        let generation: Int
    }

    private let synthesizer = AVSpeechSynthesizer()
    private var queue: [Item] = []
    private var current: Current?
    private var generation = 0
    private var sounds: [String: NSSound] = [:]
    private struct NaturalVoice {
        let manager: Supertonic3Manager
        let style: Supertonic3VoiceStyle
    }
    private var natural: NaturalVoice?
    private var loadingNatural = false
    private var player: AVAudioPlayer?
    private var synthesis: Task<Void, Never>?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    /// Loads only the pinned, already-installed voice. Recognition stays offline.
    func prepareNaturalVoice(modelsDir: String) {
        guard natural == nil, !loadingNatural, !modelsDir.isEmpty else { return }
        let root = URL(fileURLWithPath: modelsDir, isDirectory: true)
        let voiceDir = root.appendingPathComponent(ModelManifest.voiceFolder, isDirectory: true)
        guard FileManager.default.fileExists(atPath: voiceDir.path) else { return }
        loadingNatural = true
        Task { [weak self] in
            let loaded = await Task.detached { () -> NaturalVoice? in
                do {
                    try ModelVerifier.verifyFolder(voiceDir, manifest: ModelManifest.voice, label: ModelManifest.voiceFolder)
                    let manager = Supertonic3Manager(directory: root)
                    try await manager.initialize()
                    let style = try Supertonic3VoiceStyle.load(from: voiceDir.appendingPathComponent("voice_styles/M1.json"))
                    return NaturalVoice(manager: manager, style: style)
                } catch { return nil }
            }.value
            self?.loadingNatural = false
            self?.natural = loaded
        }
    }

    func speak(id: String, text: String, voice: String?) {
        queue.append(Item(id: id, text: text, voice: voice))
        pump()
    }

    /// Stops immediately and clears the queue.
    func cancelAll() {
        let pending = queue
        queue.removeAll()
        let now = nowMs().rounded()
        for item in pending {
            Out.emit(["type": "speaking", "id": item.id, "state": "cancelled", "startedAt": now, "endedAt": now])
        }
        if let current, current.utterance == nil {
            synthesis?.cancel()
            player?.stop()
            completeNatural(generation: current.generation, state: "cancelled")
        } else if current != nil { synthesizer.stopSpeaking(at: .immediate) }
    }

    func playSound(_ name: String) {
        let system = ["ack": "Tink", "pending": "Pop", "error": "Basso"][name] ?? "Tink"
        let sound = sounds[system] ?? NSSound(named: NSSound.Name(system))
        guard let sound else { return }
        sounds[system] = sound
        sound.stop()
        sound.play()
    }

    private func pump() {
        guard current == nil, !queue.isEmpty else { return }
        let item = queue.removeFirst()
        if let natural, item.voice == nil {
            generation += 1
            let token = generation
            current = Current(id: item.id, utterance: nil, startedAt: nil, generation: token)
            synthesis = Task { [weak self] in
                do {
                    let result = try await natural.manager.synthesize(text: item.text, language: "fr", style: natural.style)
                    try Task.checkCancellation()
                    guard let self, self.current?.generation == token else { return }
                    let audio = try AudioWAV.data(from: result.samples, sampleRate: 44_100)
                    let player = try AVAudioPlayer(data: audio)
                    player.delegate = self
                    self.player = player
                    let start = nowMs()
                    EchoLedger.shared.began(item.id, at: start)
                    guard player.play() else { throw AppleSpeechError.unavailable }
                    self.current?.startedAt = start
                    Out.emit(["type":"speaking", "id":item.id, "state":"started", "startedAt":start.rounded()])
                } catch {
                    guard let self, self.current?.generation == token else { return }
                    EchoLedger.shared.ended(item.id, at: nowMs())
                    self.player = nil
                    self.current = nil
                    self.natural = nil
                    self.queue.insert(item, at: 0)
                    self.pump()
                }
            }
            return
        }
        let utterance = AVSpeechUtterance(string: item.text)
        utterance.voice = Self.pickVoice(item.voice)
        generation += 1
        let token = generation
        current = Current(id: item.id, utterance: utterance, startedAt: nil, generation: token)
        // Conservative echo window: starts when playback is requested.
        EchoLedger.shared.began(item.id, at: nowMs())
        synthesizer.speak(utterance)
        // If the synthesizer never starts (no audio output, broken voice), do not block the queue.
        DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
            MainActor.assumeIsolated {
                guard let self, let current = self.current, current.generation == token, current.startedAt == nil else { return }
                self.synthesizer.stopSpeaking(at: .immediate)
                if let utterance = current.utterance { self.complete(ObjectIdentifier(utterance), state: "cancelled") }
            }
        }
    }

    private func complete(_ key: ObjectIdentifier, state: String) {
        guard let current, let utterance = current.utterance, ObjectIdentifier(utterance) == key else { return }
        let end = nowMs()
        EchoLedger.shared.ended(current.id, at: end)
        Out.emit(["type": "speaking", "id": current.id, "state": state,
                  "startedAt": (current.startedAt ?? end).rounded(), "endedAt": end.rounded()])
        self.current = nil
        pump()
    }

    private func completeNatural(generation token: Int, state: String) {
        guard let current, current.generation == token, current.utterance == nil else { return }
        let end = nowMs()
        EchoLedger.shared.ended(current.id, at: end)
        Out.emit(["type":"speaking", "id":current.id, "state":state,
                  "startedAt":(current.startedAt ?? end).rounded(), "endedAt":end.rounded()])
        self.current = nil
        player = nil
        synthesis = nil
        pump()
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let key = ObjectIdentifier(player)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard let active = self.player, ObjectIdentifier(active) == key, let current = self.current else { return }
                self.completeNatural(generation: current.generation, state: flag ? "finished" : "cancelled")
            }
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        let key = ObjectIdentifier(player)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard let active = self.player, ObjectIdentifier(active) == key, let current = self.current else { return }
                self.completeNatural(generation: current.generation, state: "cancelled")
            }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard var current = self.current, let utterance = current.utterance, ObjectIdentifier(utterance) == key, current.startedAt == nil else { return }
                let start = nowMs()
                current.startedAt = start
                self.current = current
                Out.emit(["type": "speaking", "id": current.id, "state": "started", "startedAt": start.rounded()])
            }
        }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        DispatchQueue.main.async { MainActor.assumeIsolated { self.complete(key, state: "finished") } }
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        DispatchQueue.main.async { MainActor.assumeIsolated { self.complete(key, state: "cancelled") } }
    }

    /// Requested voice if installed, else the best installed fr-FR voice (premium > enhanced > default).
    nonisolated static func pickVoice(_ identifier: String?) -> AVSpeechSynthesisVoice? {
        if let identifier, let voice = AVSpeechSynthesisVoice(identifier: identifier) { return voice }
        let candidates = AVSpeechSynthesisVoice.speechVoices().filter {
            $0.language == "fr-FR" && !$0.voiceTraits.contains(.isNoveltyVoice) && !$0.voiceTraits.contains(.isPersonalVoice)
        }
        func rank(_ voice: AVSpeechSynthesisVoice) -> Int {
            switch voice.quality {
            case .premium: 3
            case .enhanced: 2
            default: 1
            }
        }
        return candidates.max { rank($0) < rank($1) } ?? AVSpeechSynthesisVoice(language: "fr-FR")
    }

    nonisolated static func frenchVoiceCount() -> Int {
        AVSpeechSynthesisVoice.speechVoices().filter { $0.language.hasPrefix("fr") }.count
    }
}

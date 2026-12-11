import AppKit
import CoreAudio
import Darwin
import Foundation

/// Detects other processes capturing audio input (calls, dictation apps, recorders).
/// CoreAudio's per-process input state reports capture, not whether a person is in a call.
enum CallDetector {
    /// Apple's always-on speech daemons hold the input open and must not count as a call.
    /// Matched case-insensitively against bundle id and process name.
    static let ignoredProcessFragments = ["corespeechd", "siri", "speechrecognitioncore", "assistantd", "dictation"]

    struct QueryError: Error {}

    /// Names of other processes currently capturing input (at most 5).
    static func capturingApps() throws -> [String] {
        let system = AudioObjectID(kAudioObjectSystemObject)
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var bytes: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &bytes) == noErr,
              bytes % UInt32(MemoryLayout<AudioObjectID>.size) == 0 else { throw QueryError() }
        if bytes == 0 { return [] }
        var objects = [AudioObjectID](repeating: 0, count: Int(bytes) / MemoryLayout<AudioObjectID>.size)
        let status = objects.withUnsafeMutableBytes { buffer in
            AudioObjectGetPropertyData(system, &address, 0, nil, &bytes, buffer.baseAddress!)
        }
        guard status == noErr else { throw QueryError() }
        let ownPid = getpid()
        let parentPid = getppid()
        var names: [String] = []
        for object in objects.prefix(Int(bytes) / MemoryLayout<AudioObjectID>.size) {
            var running: UInt32 = 0
            var runningSize = UInt32(MemoryLayout<UInt32>.size)
            var runningAddress = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyIsRunningInput,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain)
            // A process that vanished between the list and this call is simply skipped.
            guard AudioObjectGetPropertyData(object, &runningAddress, 0, nil, &runningSize, &running) == noErr else { continue }
            if running == 0 { continue }
            var pid: pid_t = 0
            var pidSize = UInt32(MemoryLayout<pid_t>.size)
            var pidAddress = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyPID,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain)
            guard AudioObjectGetPropertyData(object, &pidAddress, 0, nil, &pidSize, &pid) == noErr else { continue }
            if pid == ownPid || pid == parentPid { continue }
            let bundleId = bundleIdentifier(of: object)
            let appName = NSRunningApplication(processIdentifier: pid)?.localizedName
            let haystack = [(bundleId ?? ""), (appName ?? ""), processName(pid)].joined(separator: " ").lowercased()
            if ignoredProcessFragments.contains(where: { haystack.contains($0) }) { continue }
            let name = appName ?? bundleId ?? "pid \(pid)"
            if !names.contains(name) { names.append(name) }
        }
        return Array(names.prefix(5))
    }

    private static func bundleIdentifier(of object: AudioObjectID) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &value) { pointer in
            AudioObjectGetPropertyData(object, &address, 0, nil, &size, pointer)
        }
        guard status == noErr, let value else { return nil }
        let text = value.takeRetainedValue() as String
        return text.isEmpty ? nil : text
    }

    private static func processName(_ pid: pid_t) -> String {
        var buffer = [CChar](repeating: 0, count: 256)
        let length = proc_name(pid, &buffer, UInt32(buffer.count))
        guard length > 0 else { return "" }
        return String(cString: buffer)
    }
}

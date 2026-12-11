import Foundation

/// Protocol version spoken on stdin/stdout.
let protocolVersion = 1

/// Maximum size of one JSON line, in both directions.
let maxLineBytes = 64 * 1024

/// Current time as epoch milliseconds.
func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

/// Seconds elapsed between two ContinuousClock instants.
func seconds(_ duration: Duration) -> Double {
    let c = duration.components
    return Double(c.seconds) + Double(c.attoseconds) / 1e18
}

/// stdout carries protocol JSON lines only. Writes are serialized so lines never interleave.
enum Out {
    private static let lock = NSLock()

    static func emit(_ object: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(object),
              var data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys, .withoutEscapingSlashes]) else {
            Diag.log("dropped an invalid protocol object")
            return
        }
        guard data.count < maxLineBytes else {
            Diag.log("dropped an oversized protocol line (\(data.count) bytes)")
            return
        }
        data.append(0x0A)
        lock.lock()
        defer { lock.unlock() }
        try? FileHandle.standardOutput.write(contentsOf: data)
    }

    static func error(_ code: String, _ detail: String? = nil) {
        var object: [String: Any] = ["type": "error", "code": code]
        if let detail { object["detail"] = String(detail.prefix(300)) }
        emit(object)
    }
}

/// stderr diagnostics. Callers must never pass transcript or spoken text here.
enum Diag {
    private static let lock = NSLock()

    static func log(_ message: String) {
        lock.lock()
        defer { lock.unlock() }
        try? FileHandle.standardError.write(contentsOf: Data("apex-voice: \(message)\n".utf8))
    }
}

/// Reads newline-delimited messages from stdin without ever buffering more than one
/// maximum-size line. Oversized lines are discarded up to the next newline.
final class LineReader {
    private let onLine: (Data) -> Void
    private let onOversized: () -> Void
    private let onEnd: () -> Void

    init(onLine: @escaping (Data) -> Void, onOversized: @escaping () -> Void, onEnd: @escaping () -> Void) {
        self.onLine = onLine
        self.onOversized = onOversized
        self.onEnd = onEnd
    }

    func start() {
        let thread = Thread { [self] in self.run() }
        thread.name = "apex-voice.stdin"
        thread.start()
    }

    private func run() {
        var line = Data()
        var discarding = false
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let count = buffer.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
            if count < 0 {
                if errno == EINTR { continue }
                break
            }
            if count == 0 { break }
            var start = 0
            for index in 0..<count where buffer[index] == 0x0A {
                if !discarding {
                    line.append(contentsOf: buffer[start..<index])
                    if line.count > maxLineBytes { onOversized() } else if !line.isEmpty { onLine(line) }
                }
                line.removeAll(keepingCapacity: true)
                discarding = false
                start = index + 1
            }
            if start < count, !discarding {
                line.append(contentsOf: buffer[start..<count])
                if line.count > maxLineBytes {
                    discarding = true
                    line.removeAll(keepingCapacity: false)
                    onOversized()
                }
            }
        }
        onEnd()
    }
}

/// Decoded request from the main process.
enum Request {
    case start(StartOptions)
    case stop
    case speak(id: String, text: String, voice: String?)
    case cancelSpeech
    case sound(String)
    case summarize(id: String, text: String)
    case interpret(id: String, text: String)
    case unknown

    struct StartOptions {
        var engine: String
        var locale: String
        var pauseDuringCalls: Bool
        var modelsDir: String
        var vadSilence: Double
        var vadThreshold: Float?
    }

    enum ParseError: Error { case bad(String) }

    static func parse(_ data: Data) throws -> Request {
        guard let object = try? JSONSerialization.jsonObject(with: data), let message = object as? [String: Any] else {
            throw ParseError.bad("invalid JSON object")
        }
        guard let type = message["type"] as? String else { throw ParseError.bad("missing type") }
        func string(_ key: String, max: Int, required: Bool = true) throws -> String? {
            guard let value = message[key] else {
                if required { throw ParseError.bad("missing \(key)") }
                return nil
            }
            guard let text = value as? String else { throw ParseError.bad("\(key) must be a string") }
            guard text.count <= max else { throw ParseError.bad("\(key) too long") }
            return text
        }
        switch type {
        case "start":
            let engine = try string("engine", max: 16)!
            guard engine == "parakeet" || engine == "apple" else { throw ParseError.bad("unknown engine") }
            let locale = try string("locale", max: 16, required: false) ?? "fr-FR"
            guard locale == "fr-FR" else { throw ParseError.bad("unsupported locale") }
            let modelsDir = try string("modelsDir", max: 4096, required: engine == "parakeet") ?? ""
            guard let pause = message["pauseDuringCalls"] as? Bool else { throw ParseError.bad("missing pauseDuringCalls") }
            var silence = 0.512
            if let value = message["vadSilence"] {
                guard let number = value as? NSNumber, !(value is Bool), number.doubleValue >= 0.1, number.doubleValue <= 5 else {
                    throw ParseError.bad("vadSilence out of range")
                }
                silence = number.doubleValue
            }
            var threshold: Float?
            if let value = message["vadThreshold"] {
                guard let number = value as? NSNumber, !(value is Bool), number.doubleValue > 0, number.doubleValue < 1 else {
                    throw ParseError.bad("vadThreshold out of range")
                }
                threshold = number.floatValue
            }
            return .start(StartOptions(engine: engine, locale: locale, pauseDuringCalls: pause, modelsDir: modelsDir,
                                       vadSilence: silence, vadThreshold: threshold))
        case "stop":
            return .stop
        case "speak":
            let id = try string("id", max: 64)!
            let text = try string("text", max: 600)!
            let voice = try string("voice", max: 256, required: false)
            return .speak(id: id, text: text, voice: voice)
        case "cancelSpeech":
            return .cancelSpeech
        case "sound":
            let name = try string("name", max: 16)!
            guard ["ack", "pending", "error"].contains(name) else { throw ParseError.bad("unknown sound") }
            return .sound(name)
        case "summarize":
            let id = try string("id", max: 64)!
            let text = try string("text", max: 4000)!
            return .summarize(id: id, text: text)
        case "interpret":
            let id = try string("id", max: 64)!
            let text = try string("text", max: 2000)!
            return .interpret(id: id, text: text)
        default:
            return .unknown
        }
    }
}

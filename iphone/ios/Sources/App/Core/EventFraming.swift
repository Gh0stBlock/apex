// Bounded NDJSON framing. A broken stream cannot grow an unbounded line in memory.
import Foundation

struct EventFraming {
    private var pending = Data()
    let maximumLineBytes: Int

    init(maximumLineBytes: Int = 2 * 1024 * 1024) { self.maximumLineBytes = maximumLineBytes }

    mutating func append(_ byte: UInt8) throws -> Data? {
        if byte == 10 {
            return takeLine()
        }
        guard pending.count < maximumLineBytes else { throw ApexError.invalidResponse }
        pending.append(byte)
        return nil
    }

    /// Scans a network chunk for LF-delimited JSON lines without byte-by-byte async iteration.
    mutating func append(contentsOf chunk: Data) throws -> [Data] {
        var lines: [Data] = []
        var start = chunk.startIndex
        let end = chunk.endIndex
        while start < end {
            if let nl = chunk[start..<end].firstIndex(of: 10) {
                let pieceCount = nl - start
                if pieceCount > 0 {
                    guard pending.count + pieceCount <= maximumLineBytes else { throw ApexError.invalidResponse }
                    if pending.isEmpty {
                        lines.append(Data(chunk[start..<nl]))
                    } else {
                        pending.append(chunk[start..<nl])
                        if let line = takeLine() { lines.append(line) }
                    }
                } else if let line = takeLine() {
                    lines.append(line)
                }
                start = chunk.index(after: nl)
            } else {
                let pieceCount = end - start
                guard pending.count + pieceCount <= maximumLineBytes else { throw ApexError.invalidResponse }
                pending.append(chunk[start..<end])
                break
            }
        }
        return lines
    }

    private mutating func takeLine() -> Data? {
        guard !pending.isEmpty else { return nil }
        let line = Data(pending)
        if line.count > 64 * 1024 { pending = Data() }
        else { pending.removeAll(keepingCapacity: true) }
        return line
    }

    var remainder: Data? { pending.isEmpty ? nil : pending }
}

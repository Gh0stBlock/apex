// A small Markdown block parser (no dependency): headings, paragraphs, lists, code blocks, quotes,
// tables and rules, plus Apex's rich views (```apex-view fences) and collapsible sections
// (<details><summary>, as on GitHub and the Mac). Inline styles are left to the system's
// AttributedString parser. Any other raw HTML is never interpreted: it is shown as text.

import Foundation

enum MDBlock: Hashable, Sendable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case list(ordered: Bool, items: [MDListItem])
    case code(language: String, text: String)
    case quote(String)
    case table(header: [String], rows: [[String]])
    case rule
    /// A rich view: rendered live in a sandboxed web view. `closed` is false while its fence is unfinished.
    case view(html: String, closed: Bool)
    /// A collapsible section; `summary` is plain text (tags removed), empty when the agent gave none.
    case details(summary: String, open: Bool, blocks: [MDBlock])
}

struct MDListItem: Hashable, Sendable {
    var indent: Int
    var marker: String
    var text: String
}

enum Markdown {
    static func parse(_ source: String) -> [MDBlock] {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [MDBlock] = []
        var paragraph: [String] = []
        var i = 0

        func flush() {
            let text = paragraph.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { blocks.append(.paragraph(text)) }
            paragraph.removeAll()
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            // Fenced code.
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                let fence = String(trimmed.prefix(3))
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    code.append(lines[i])
                    i += 1
                }
                if lang.split(separator: " ").first?.lowercased() == ApexViewTemplate.language {
                    blocks.append(.view(html: code.joined(separator: "\n"), closed: i < lines.count))
                } else {
                    blocks.append(.code(language: lang, text: code.joined(separator: "\n")))
                }
                i += 1
                continue
            }
            if trimmed.isEmpty {
                flush()
                i += 1
                continue
            }
            // Collapsible section.
            if opensDetails(trimmed) {
                flush()
                let section = details(lines, from: i)
                blocks.append(contentsOf: section.blocks)
                i = section.next
                continue
            }
            // Heading.
            if let level = headingLevel(trimmed) {
                flush()
                blocks.append(.heading(level: level, text: String(trimmed.dropFirst(level)).trimmingCharacters(in: .whitespaces).trimmingCharacters(in: CharacterSet(charactersIn: "#")).trimmingCharacters(in: .whitespaces)))
                i += 1
                continue
            }
            // Rule.
            if isRule(trimmed) {
                flush()
                blocks.append(.rule)
                i += 1
                continue
            }
            // Table: a header row followed by a separator row.
            if trimmed.hasPrefix("|"), i + 1 < lines.count, isTableSeparator(lines[i + 1]) {
                flush()
                let header = cells(trimmed)
                var rows: [[String]] = []
                i += 2
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    rows.append(cells(lines[i].trimmingCharacters(in: .whitespaces)))
                    i += 1
                }
                blocks.append(.table(header: header, rows: rows))
                continue
            }
            // Quote.
            if trimmed.hasPrefix(">") {
                flush()
                var quote: [String] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    quote.append(String(lines[i].trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.quote(quote.joined(separator: "\n")))
                continue
            }
            // List.
            if let first = listItem(line) {
                flush()
                var items = [first.item]
                let ordered = first.ordered
                i += 1
                while i < lines.count {
                    if let next = listItem(lines[i]) {
                        items.append(next.item)
                        i += 1
                    } else if !lines[i].trimmingCharacters(in: .whitespaces).isEmpty, lines[i].hasPrefix("  "), !items.isEmpty {
                        items[items.count - 1].text += "\n" + lines[i].trimmingCharacters(in: .whitespaces)
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.list(ordered: ordered, items: items))
                continue
            }
            paragraph.append(line)
            i += 1
        }
        flush()
        return blocks
    }

    private static let detailsToken = try! NSRegularExpression(pattern: #"<details(\s+open(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)?\s*>|</details\s*>"#, options: [.caseInsensitive])
    private static let summaryTag = try! NSRegularExpression(pattern: #"^\s*<summary\s*>([\s\S]*?)</summary\s*>"#, options: [.caseInsensitive])
    private static let anyTag = try! NSRegularExpression(pattern: #"<[^>]*>"#)

    private static func opensDetails(_ trimmed: String) -> Bool {
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("<details") else { return false }
        let next = lower.dropFirst("<details".count).first
        return next == nil || next == ">" || next!.isWhitespace
    }

    /// One <details> section starting at `start`: its content runs to the matching </details> (nested
    /// sections counted, tokens inside fenced code ignored) and is parsed recursively. An unclosed
    /// section (a draft still streaming) ends with the text; text after the closing tag follows it.
    private static func details(_ lines: [String], from start: Int) -> (blocks: [MDBlock], next: Int) {
        var i = start
        var depth = 0
        var open = false
        var fence: String?
        var content: [String] = []
        var trailing = ""
        var closed = false
        while i < lines.count, !closed {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            i += 1
            if let f = fence {
                content.append(line)
                if trimmed.hasPrefix(f) { fence = nil }
                continue
            }
            if depth > 0, trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
                content.append(line)
                continue
            }
            let ns = line as NSString
            var cursor = 0
            var kept = ""
            for match in detailsToken.matches(in: line, range: NSRange(location: 0, length: ns.length)) {
                let before = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
                let token = ns.substring(with: match.range)
                cursor = match.range.location + match.range.length
                if token.hasPrefix("</") {
                    depth -= 1
                    if depth == 0 {
                        kept += before
                        trailing = ns.substring(from: cursor)
                        closed = true
                        break
                    }
                    kept += before + token
                } else if depth == 0 {
                    depth = 1
                    open = match.range(at: 1).location != NSNotFound
                } else {
                    depth += 1
                    kept += before + token
                }
            }
            if !closed { kept += ns.substring(from: cursor) }
            if !closed || !kept.trimmingCharacters(in: .whitespaces).isEmpty { content.append(kept) }
        }
        var body = content.joined(separator: "\n")
        var summary = ""
        let all = NSRange(location: 0, length: (body as NSString).length)
        if let match = summaryTag.firstMatch(in: body, range: all) {
            let raw = (body as NSString).substring(with: match.range(at: 1))
            let plain = anyTag.stringByReplacingMatches(in: raw, range: NSRange(location: 0, length: (raw as NSString).length), withTemplate: "")
            summary = plain.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            body = (body as NSString).substring(from: match.range.location + match.range.length)
        }
        var blocks: [MDBlock] = [.details(summary: summary, open: open, blocks: parse(body))]
        if !trailing.trimmingCharacters(in: .whitespaces).isEmpty { blocks.append(contentsOf: parse(trailing)) }
        return (blocks, i)
    }

    /// Rich views numbered in document order, sections included: `ordinals[i]` is the number of views
    /// before block i (so the ordinal of its first view), `next` the count after the last block.
    static func viewOrdinals(_ blocks: [MDBlock], from start: Int = 0) -> (ordinals: [Int], next: Int) {
        var next = start
        var ordinals: [Int] = []
        for block in blocks {
            ordinals.append(next)
            switch block {
            case .view: next += 1
            case .details(_, _, let inner): next = viewOrdinals(inner, from: next).next
            default: break
            }
        }
        return (ordinals, next)
    }

    private static func headingLevel(_ s: String) -> Int? {
        var n = 0
        for ch in s {
            if ch == "#" { n += 1 } else { break }
        }
        guard (1...6).contains(n), s.count > n, s[s.index(s.startIndex, offsetBy: n)] == " " else { return nil }
        return n
    }

    private static func isRule(_ s: String) -> Bool {
        let compact = s.replacingOccurrences(of: " ", with: "")
        guard compact.count >= 3, let c = compact.first, "-*_".contains(c) else { return false }
        return compact.allSatisfy { $0 == c }
    }

    private static func isTableSeparator(_ line: String) -> Bool {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("-"), t.contains("|") else { return false }
        return t.allSatisfy { "|-: ".contains($0) }
    }

    private static func cells(_ row: String) -> [String] {
        var r = row
        if r.hasPrefix("|") { r.removeFirst() }
        if r.hasSuffix("|") { r.removeLast() }
        return r.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }

    private static func listItem(_ line: String) -> (ordered: Bool, item: MDListItem)? {
        let indent = line.prefix { $0 == " " }.count
        let rest = line.dropFirst(indent)
        if let f = rest.first, "-*+".contains(f), rest.dropFirst().first == " " {
            return (false, MDListItem(indent: indent / 2, marker: "•", text: String(rest.dropFirst(2))))
        }
        let digits = rest.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 3 {
            let after = rest.dropFirst(digits.count)
            if let d = after.first, d == "." || d == ")", after.dropFirst().first == " " {
                return (true, MDListItem(indent: indent / 2, marker: "\(digits).", text: String(after.dropFirst(2))))
            }
        }
        return nil
    }

    private final class InlineBox {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    private static let inlineCache: NSCache<NSString, InlineBox> = {
        let c = NSCache<NSString, InlineBox>()
        c.countLimit = 1500
        return c
    }()

    static func clearInlineCache() { inlineCache.removeAllObjects() }

    private static let inlineOptions = AttributedString.MarkdownParsingOptions(
        allowsExtendedAttributes: false,
        interpretedSyntax: .inlineOnlyPreservingWhitespace,
        failurePolicy: .returnPartiallyParsedIfPossible
    )

    /// True if the string contains any character that could start Markdown inline syntax.
    private static func needsInlineMarkdown(_ text: String) -> Bool {
        for b in text.utf8 {
            switch b {
            case 42, 95, 96, 91, 126, 92, 60, 38: // * _ ` [ ~ \ < &
                return true
            default:
                break
            }
        }
        return false
    }

    /// Inline styles (bold, italic, code, links) through the system parser; plain text if it fails.
    /// Fast-paths plain strings with zero Markdown syntax and caches parsed runs to avoid re-invoking cmark.
    static func inline(_ text: String) -> AttributedString {
        guard !text.isEmpty else { return AttributedString() }
        if !needsInlineMarkdown(text) { return AttributedString(text) }
        if text.utf8.count <= 4096 {
            let key = text as NSString
            if let hit = inlineCache.object(forKey: key) { return hit.value }
            let parsed = (try? AttributedString(markdown: text, options: inlineOptions)) ?? AttributedString(text)
            inlineCache.setObject(InlineBox(parsed), forKey: key)
            return parsed
        }
        return (try? AttributedString(markdown: text, options: inlineOptions)) ?? AttributedString(text)
    }
}

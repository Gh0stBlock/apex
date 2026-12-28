// Markdown block parser (no external dependency): headings, paragraphs, nested & task lists,
// arbitrary-length fenced code blocks, GFM tables with column alignments & escaped/code pipes,
// recursive blockquotes, GitHub alert callouts, rules, Apex rich views (```apex-view fences) and
// collapsible sections (<details><summary>, capped at depth 16 as on the Mac). Raw HTML stays text.

import Foundation

enum MDAlignment: Hashable, Sendable {
    case leading, center, trailing
}

enum MDCallout: String, Hashable, Sendable {
    case note, tip, important, warning, caution
}

enum MDBlock: Hashable, Sendable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case list(ordered: Bool, items: [MDListItem])
    case code(language: String, text: String)
    case quote(blocks: [MDBlock])
    case callout(kind: MDCallout, blocks: [MDBlock])
    case table(header: [String], alignments: [MDAlignment], rows: [[String]])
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
    /// `nil` for regular list items, `false` for `- [ ]`, `true` for `- [x]`.
    var task: Bool? = nil
}

enum Markdown {
    static let maxDetailsDepth = 16
    static let maxQuoteDepth = 8

    static func parse(_ source: String) -> [MDBlock] {
        parseLines(source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n"), detailsDepth: 0, quoteDepth: 0)
    }

    private static func parseLines(_ lines: [String], detailsDepth: Int, quoteDepth: Int) -> [MDBlock] {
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

            // Fenced code (supports 3+ backticks or tildes, e.g. ````apex-view or ````markdown).
            if let opener = fenceOpen(trimmed) {
                flush()
                var code: [String] = []
                i += 1
                while i < lines.count, !isFenceClose(lines[i], char: opener.char, minLength: opener.length) {
                    code.append(lines[i])
                    i += 1
                }
                let closed = i < lines.count
                if opener.lang.split(separator: " ").first?.lowercased() == ApexViewTemplate.language {
                    blocks.append(.view(html: code.joined(separator: "\n"), closed: closed))
                } else {
                    blocks.append(.code(language: opener.lang, text: code.joined(separator: "\n")))
                }
                i += 1
                continue
            }
            if trimmed.isEmpty {
                flush()
                i += 1
                continue
            }
            // Collapsible section (<details><summary>), depth-capped like Mac's remarkDetails.
            if detailsDepth < maxDetailsDepth, opensDetails(trimmed) {
                flush()
                let section = details(lines, from: i, detailsDepth: detailsDepth, quoteDepth: quoteDepth)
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
            // GFM Table: header row containing `|` followed by a valid alignment separator row.
            if trimmed.contains("|"), i + 1 < lines.count, let alignments = tableAlignments(lines[i + 1]) {
                let header = tableCells(trimmed)
                if !header.isEmpty && alignments.count == header.count {
                    flush()
                    var rows: [[String]] = []
                    i += 2
                    while i < lines.count {
                        let rowTrimmed = lines[i].trimmingCharacters(in: .whitespaces)
                        guard !rowTrimmed.isEmpty, rowTrimmed.contains("|"), !isRule(rowTrimmed) else { break }
                        rows.append(normalizedRow(tableCells(rowTrimmed), columns: header.count))
                        i += 1
                    }
                    blocks.append(.table(header: header, alignments: alignments, rows: rows))
                    continue
                }
            }
            // Blockquote (supports nested blocks and GitHub alert callouts: > [!NOTE], > [!WARNING], ...).
            if trimmed.hasPrefix(">") {
                flush()
                var quoted: [String] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    let after = lines[i].trimmingCharacters(in: .whitespaces).dropFirst()
                    let stripped = after.first == " " ? String(after.dropFirst()) : String(after)
                    quoted.append(stripped)
                    i += 1
                }
                if let first = quoted.first, let callout = calloutKind(first) {
                    let remainder = Array(quoted.dropFirst())
                    let inner: [MDBlock]
                    if quoteDepth < maxQuoteDepth {
                        inner = parseLines(remainder, detailsDepth: detailsDepth, quoteDepth: quoteDepth + 1)
                    } else {
                        let joined = remainder.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                        inner = joined.isEmpty ? [] : [.paragraph(joined)]
                    }
                    blocks.append(.callout(kind: callout, blocks: inner))
                } else if quoteDepth < maxQuoteDepth {
                    let inner = parseLines(quoted, detailsDepth: detailsDepth, quoteDepth: quoteDepth + 1)
                    blocks.append(.quote(blocks: inner))
                } else {
                    let joined = quoted.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
                    if !joined.isEmpty { blocks.append(.quote(blocks: [.paragraph(joined)])) }
                }
                continue
            }
            // List (unordered, ordered, nested, and GFM task items).
            if let first = listItem(line) {
                flush()
                var items = [first.item]
                let ordered = first.ordered
                i += 1
                while i < lines.count {
                    if let next = listItem(lines[i]) {
                        items.append(next.item)
                        i += 1
                    } else if !lines[i].trimmingCharacters(in: .whitespaces).isEmpty,
                              (lines[i].hasPrefix("  ") || lines[i].hasPrefix("\t")),
                              !items.isEmpty {
                        items[items.count - 1].text += "\n" + lines[i].trimmingCharacters(in: .whitespaces)
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.list(ordered: ordered, items: normalizeIndents(items)))
                continue
            }
            paragraph.append(line)
            i += 1
        }
        flush()
        return blocks
    }

    static func fenceOpen(_ trimmed: String) -> (char: Character, length: Int, lang: String)? {
        guard let first = trimmed.first, first == "`" || first == "~" else { return nil }
        let count = trimmed.prefix { $0 == first }.count
        guard count >= 3 else { return nil }
        let rest = String(trimmed.dropFirst(count)).trimmingCharacters(in: .whitespaces)
        // CommonMark: backtick info strings cannot contain backticks (prevents inline code lines from opening a fence).
        if first == "`" && rest.contains("`") { return nil }
        return (first, count, rest)
    }

    static func isFenceClose(_ line: String, char: Character, minLength: Int) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        guard trimmed.count >= minLength else { return false }
        return trimmed.allSatisfy { $0 == char }
    }

    private static let detailsToken = try! NSRegularExpression(pattern: #"<details(\s+open(?:\s*=\s*(?:"[^"]{0,64}"|'[^']{0,64}'|[^\s>]{1,64}))?)?\s*>|</details\s*>"#, options: [.caseInsensitive])
    private static let summaryTag = try! NSRegularExpression(pattern: #"^\s*<summary\s*>([\s\S]{0,2000}?)</summary\s*>"#, options: [.caseInsensitive])
    private static let anyTag = try! NSRegularExpression(pattern: #"<[^>]*>"#)

    private static func opensDetails(_ trimmed: String) -> Bool {
        let lower = trimmed.lowercased()
        guard lower.hasPrefix("<details") else { return false }
        let next = lower.dropFirst("<details".count).first
        return next == nil || next == ">" || next!.isWhitespace
    }

    /// One <details> section starting at `start`: its content runs to the matching </details> (nested
    /// sections counted, tokens inside fenced code ignored) and is parsed recursively up to `maxDetailsDepth`.
    private static func details(_ lines: [String], from start: Int, detailsDepth: Int, quoteDepth: Int) -> (blocks: [MDBlock], next: Int) {
        var i = start
        var depth = 0
        var open = false
        var fence: (char: Character, length: Int)?
        var content: [String] = []
        var trailing = ""
        var closed = false
        while i < lines.count, !closed {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            i += 1
            if let f = fence {
                content.append(line)
                if isFenceClose(line, char: f.char, minLength: f.length) { fence = nil }
                continue
            }
            if depth > 0, let opener = fenceOpen(trimmed) {
                fence = (opener.char, opener.length)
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
        let bodyLines = body.components(separatedBy: "\n")
        var blocks: [MDBlock] = [.details(summary: summary, open: open, blocks: parseLines(bodyLines, detailsDepth: detailsDepth + 1, quoteDepth: quoteDepth))]
        if !trailing.trimmingCharacters(in: .whitespaces).isEmpty {
            blocks.append(contentsOf: parseLines(trailing.components(separatedBy: "\n"), detailsDepth: detailsDepth, quoteDepth: quoteDepth))
        }
        return (blocks, i)
    }

    /// Rich views numbered in document order, sections and quotes included: `ordinals[i]` is the number
    /// of views before block i (so the ordinal of its first view), `next` the count after the last block.
    static func viewOrdinals(_ blocks: [MDBlock], from start: Int = 0) -> (ordinals: [Int], next: Int) {
        var next = start
        var ordinals: [Int] = []
        for block in blocks {
            ordinals.append(next)
            switch block {
            case .view: next += 1
            case .details(_, _, let inner), .quote(let inner), .callout(_, let inner):
                next = viewOrdinals(inner, from: next).next
            default: break
            }
        }
        return (ordinals, next)
    }

    private static func calloutKind(_ line: String) -> MDCallout? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.hasPrefix("[!"), t.hasSuffix("]") else { return nil }
        let name = String(t.dropFirst(2).dropLast()).lowercased()
        return MDCallout(rawValue: name)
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

    /// Parses a GFM table separator row (`| :--- | :---: | ---: |` or `--- | ---`) into column alignments.
    private static func tableAlignments(_ line: String) -> [MDAlignment]? {
        let t = line.trimmingCharacters(in: .whitespaces)
        guard t.contains("-"), t.contains("|") else { return nil }
        guard t.allSatisfy({ "|-: ".contains($0) }) else { return nil }
        let raw = tableCells(t)
        guard !raw.isEmpty else { return nil }
        var alignments: [MDAlignment] = []
        alignments.reserveCapacity(raw.count)
        for cell in raw {
            let trimmed = cell.trimmingCharacters(in: .whitespaces)
            guard !trimmed.isEmpty else { return nil }
            let left = trimmed.hasPrefix(":")
            let right = trimmed.hasSuffix(":")
            let dashes = trimmed.dropFirst(left ? 1 : 0).dropLast(right ? 1 : 0)
            guard !dashes.isEmpty, dashes.allSatisfy({ $0 == "-" }) else { return nil }
            if left && right { alignments.append(.center) }
            else if right { alignments.append(.trailing) }
            else { alignments.append(.leading) }
        }
        return alignments
    }

    /// Splits a Markdown table row into cells while preserving escaped pipes (`\|`) and pipes inside inline code.
    private static func tableCells(_ row: String) -> [String] {
        var s = row.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s.removeFirst() }
        if s.hasSuffix("|") && !s.hasSuffix("\\|") { s.removeLast() }
        var cells: [String] = []
        var current = ""
        var inCode = false
        var escaped = false
        for ch in s {
            if escaped {
                if ch == "|" { current.append("|") }
                else { current.append("\\"); current.append(ch) }
                escaped = false
                continue
            }
            if ch == "\\" && !inCode {
                escaped = true
                continue
            }
            if ch == "`" {
                inCode.toggle()
                current.append(ch)
                continue
            }
            if ch == "|" && !inCode {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
                continue
            }
            current.append(ch)
        }
        if escaped { current.append("\\") }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }

    private static func normalizedRow(_ row: [String], columns: Int) -> [String] {
        if row.count == columns { return row }
        if row.count > columns { return Array(row.prefix(columns)) }
        return row + Array(repeating: "", count: columns - row.count)
    }

    private static func listItem(_ line: String) -> (ordered: Bool, item: MDListItem)? {
        var spaces = 0
        var idx = line.startIndex
        while idx < line.endIndex {
            let ch = line[idx]
            if ch == " " { spaces += 1 }
            else if ch == "\t" { spaces += 2 }
            else { break }
            idx = line.index(after: idx)
        }
        let rest = line[idx...]
        if let f = rest.first, "-*+".contains(f), rest.dropFirst().first == " " {
            let content = String(rest.dropFirst(2))
            if let (done, label) = parseTaskPrefix(content) {
                return (false, MDListItem(indent: spaces, marker: "•", text: label, task: done))
            }
            return (false, MDListItem(indent: spaces, marker: "•", text: content, task: nil))
        }
        let digits = rest.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 3 {
            let after = rest.dropFirst(digits.count)
            if let d = after.first, d == "." || d == ")", after.dropFirst().first == " " {
                return (true, MDListItem(indent: spaces, marker: "\(digits).", text: String(after.dropFirst(2)), task: nil))
            }
        }
        return nil
    }

    private static func parseTaskPrefix(_ text: String) -> (Bool, String)? {
        guard text.count >= 4 else { return nil }
        if text.hasPrefix("[ ] ") { return (false, String(text.dropFirst(4))) }
        if text.hasPrefix("[x] ") || text.hasPrefix("[X] ") { return (true, String(text.dropFirst(4))) }
        return nil
    }

    /// Maps raw leading spaces (2-space or 4-space nested lists) into clean 0..4 nesting levels.
    private static func normalizeIndents(_ items: [MDListItem]) -> [MDListItem] {
        var levels: [Int] = []
        return items.map { item in
            var copy = item
            while let last = levels.last, item.indent < last { levels.removeLast() }
            if levels.isEmpty {
                if item.indent > 0 { levels.append(item.indent) }
                copy.indent = item.indent > 0 ? 1 : 0
            } else if item.indent > levels.last! {
                levels.append(item.indent)
                copy.indent = min(4, levels.count)
            } else if item.indent == levels.last! {
                copy.indent = min(4, levels.count)
            } else {
                copy.indent = 0
            }
            return copy
        }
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

    /// True if the string contains any character that could start Markdown inline syntax or an Apex link.
    private static func needsInlineMarkdown(_ text: String) -> Bool {
        if text.localizedCaseInsensitiveContains("apex://conversation/") { return true }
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

    /// Linkifies bare `apex://conversation/<id>` references in already-parsed inline attributed text
    /// without touching inline code spans or existing Markdown links.
    private static func linkifyConversationRefs(_ input: AttributedString) -> AttributedString {
        guard String(input.characters).localizedCaseInsensitiveContains("apex://conversation/") else { return input }
        var result = AttributedString()
        for run in input.runs {
            let slice = input[run.range]
            if run.link != nil || run.inlinePresentationIntent?.contains(.code) == true {
                result.append(slice)
                continue
            }
            let chunk = String(slice.characters)
            let refs = ConversationLinks.references(in: chunk)
            if refs.isEmpty {
                result.append(slice)
                continue
            }
            let attrs = run.attributes
            var cursor = chunk.startIndex
            for ref in refs {
                if ref.range.lowerBound > cursor {
                    result.append(AttributedString(String(chunk[cursor..<ref.range.lowerBound]), attributes: attrs))
                }
                var linkAttrs = attrs
                if let url = URL(string: ref.url) { linkAttrs.link = url }
                result.append(AttributedString(ref.url, attributes: linkAttrs))
                cursor = ref.range.upperBound
            }
            if cursor < chunk.endIndex {
                result.append(AttributedString(String(chunk[cursor...]), attributes: attrs))
            }
        }
        return result
    }

    /// Inline styles (bold, italic, code, links) through the system parser; plain text if it fails.
    /// Fast-paths plain strings with zero Markdown syntax and caches parsed runs to avoid re-invoking cmark.
    static func inline(_ text: String) -> AttributedString {
        guard !text.isEmpty else { return AttributedString() }
        if !needsInlineMarkdown(text) { return AttributedString(text) }
        if text.utf8.count <= 4096 {
            let key = text as NSString
            if let hit = inlineCache.object(forKey: key) { return hit.value }
            let raw = (try? AttributedString(markdown: text, options: inlineOptions)) ?? AttributedString(text)
            let parsed = linkifyConversationRefs(raw)
            inlineCache.setObject(InlineBox(parsed), forKey: key)
            return parsed
        }
        let raw = (try? AttributedString(markdown: text, options: inlineOptions)) ?? AttributedString(text)
        return linkifyConversationRefs(raw)
    }
}

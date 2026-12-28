// Native Markdown rendering: parsed once per text (cached), links open in Safari or jump to a local
// conversation (apex://conversation/<id>). Raw HTML is never rendered, except agents' collapsible
// sections and sandboxed rich views (ApexViewBlock).

import SwiftUI

final class MarkdownCache: @unchecked Sendable {
    static let shared = MarkdownCache()
    private let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>(); c.totalCostLimit = 8 * 1024 * 1024; c.countLimit = 400; return c
    }()
    final class Box { let blocks: [MDBlock]; init(_ b: [MDBlock]) { blocks = b } }
    func clear() { cache.removeAllObjects() }

    func blocks(_ text: String) -> [MDBlock] {
        let key = text as NSString
        if let b = cache.object(forKey: key) { return b.blocks }
        let b = Markdown.parse(text)
        cache.setObject(Box(b), forKey: key, cost: text.utf8.count)
        return b
    }

    /// Incremental parse for live streaming drafts: completed blocks before the last closed blank
    /// line outside fenced code and `<details>` hit the block cache (O(L) instead of O(L^2)).
    func streamingBlocks(_ text: String) -> [MDBlock] {
        guard text.utf8.count > 256, let split = Self.stableSplitIndex(in: text) else { return Markdown.parse(text) }
        return blocks(String(text[..<split])) + Markdown.parse(String(text[split...]))
    }

    private static func stableSplitIndex(in text: String) -> String.Index? {
        var fence: (char: Character, length: Int)?
        var detailsDepth = 0, lastSafe: String.Index?, idx = text.startIndex
        let end = text.endIndex
        while idx < end {
            let lineEnd = text[idx...].firstIndex(of: "\n") ?? end
            let line = String(text[idx..<lineEnd])
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if Markdown.isFenceClose(line, char: f.char, minLength: f.length) { fence = nil }
            } else if let opener = Markdown.fenceOpen(trimmed) {
                fence = (opener.char, opener.length)
            } else {
                let lower = trimmed.lowercased()
                if lower.contains("<details") { detailsDepth += 1 }
                if lower.contains("</details") { detailsDepth = max(0, detailsDepth - 1) }
                if trimmed.isEmpty && detailsDepth == 0 && lineEnd < end { lastSafe = text.index(after: lineEnd) }
            }
            if lineEnd == end { break }
            idx = text.index(after: lineEnd)
        }
        return lastSafe
    }
}

private enum InlineStyle {
    /// Adds a subtle warm pill tint behind inline code runs (mirroring Apex Mac's `.md code`).
    static func styled(_ text: String, codeFont: Font = .system(.callout, design: .monospaced)) -> AttributedString {
        var attr = Markdown.inline(text)
        for run in attr.runs where run.inlinePresentationIntent?.contains(.code) == true {
            attr[run.range].font = codeFont
            attr[run.range].backgroundColor = Theme.codePill
        }
        return attr
    }
}

struct MarkdownView: View, Equatable {
    let text: String
    var serif = true
    var cached = true

    static func == (lhs: Self, rhs: Self) -> Bool { lhs.serif == rhs.serif && lhs.cached == rhs.cached && lhs.text == rhs.text }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            let blocks = cached ? MarkdownCache.shared.blocks(text) : MarkdownCache.shared.streamingBlocks(text)
            let views = Markdown.viewOrdinals(blocks).ordinals
            ForEach(Array(blocks.enumerated()), id: \.offset) { index, block in
                BlockView(block: block, serif: serif, live: !cached, firstView: views[index]).equatable()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct BlockView: View, Equatable {
    let block: MDBlock; let serif: Bool; var live = false; var firstView = 0; var insideDetails = false

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.serif == rhs.serif && lhs.live == rhs.live && lhs.firstView == rhs.firstView &&
            lhs.insideDetails == rhs.insideDetails && lhs.block == rhs.block
    }

    private var bodyFont: Font { serif ? .system(.body, design: .serif) : .body }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .title2.weight(.semibold)
        case 2: .title3.weight(.semibold)
        case 3: .headline.weight(.semibold)
        default: .body.weight(.semibold)
        }
    }

    var body: some View {
        switch block {
        case .heading(let level, let text):
            Text(InlineStyle.styled(text))
                .font(headingFont(level))
                .foregroundStyle(Theme.text)
                .padding(.top, level <= 2 ? 10 : 6)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
        case .paragraph(let text):
            Text(InlineStyle.styled(text)).font(bodyFont).foregroundStyle(Theme.text)
                .lineSpacing(3.5).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        case .list(_, let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    let hasChildren = idx + 1 < items.count && items[idx + 1].indent > item.indent
                    let afterNested = idx > 0 && items[idx - 1].indent > item.indent
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        if let done = item.task {
                            Image(systemName: done ? "checkmark.square.fill" : "square")
                                .font(.footnote)
                                .foregroundStyle(done ? Theme.ok : Theme.muted)
                                .frame(minWidth: 16, alignment: .center)
                        } else {
                            Text(item.marker)
                                .font(bodyFont.monospacedDigit())
                                .foregroundStyle(item.indent > 0 ? Theme.faint : Theme.muted)
                                .frame(minWidth: 14, alignment: .trailing)
                        }
                        Text(InlineStyle.styled(item.text))
                            .font(bodyFont)
                            .foregroundStyle(Theme.text)
                            .lineSpacing(3.5)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                    .padding(.leading, CGFloat(item.indent) * 16)
                    .padding(.top, (hasChildren && idx > 0) || afterNested ? 5 : 0)
                }
            }
        case .code(let language, let text):
            CodeBlock(language: language, text: text)
        case .quote(let blocks):
            let views = Markdown.viewOrdinals(blocks, from: firstView).ordinals
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(Theme.borderStrong).frame(width: 3)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { i, inner in
                        BlockView(block: inner, serif: serif, live: live, firstView: views[i], insideDetails: insideDetails)
                            .opacity(0.88)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.vertical, 2)
        case .callout(let kind, let blocks):
            CalloutBlock(kind: kind, blocks: blocks, serif: serif, live: live, firstView: firstView, insideDetails: insideDetails)
        case .table(let header, let alignments, let rows):
            TableBlock(header: header, alignments: alignments, rows: rows)
        case .rule:
            Divider().padding(.vertical, 4)
        case .view(let html, let closed):
            ApexViewBlock(html: html, pending: live && !closed, deferred: firstView >= ApexViewTemplate.livePerReply, mountImmediately: insideDetails)
        case .details(let summary, let open, let blocks):
            DetailsBlock(summary: summary, initiallyOpen: open, blocks: blocks, serif: serif, live: live, firstView: firstView)
        }
    }
}

private struct TableBlock: View {
    let header: [String]
    let alignments: [MDAlignment]
    let rows: [[String]]

    private func colAlignment(_ index: Int) -> HorizontalAlignment {
        guard index < alignments.count else { return .leading }
        switch alignments[index] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func textAlignment(_ index: Int) -> TextAlignment {
        guard index < alignments.count else { return .leading }
        switch alignments[index] {
        case .leading: return .leading
        case .center: return .center
        case .trailing: return .trailing
        }
    }

    private func frameAlignment(_ index: Int) -> Alignment {
        guard index < alignments.count else { return .topLeading }
        switch alignments[index] {
        case .leading: return .topLeading
        case .center: return .top
        case .trailing: return .topTrailing
        }
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: true) {
            Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(Array(header.enumerated()), id: \.offset) { col, cell in
                        Text(InlineStyle.styled(cell, codeFont: .system(.caption, design: .monospaced)))
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(Theme.text)
                            .multilineTextAlignment(textAlignment(col))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(minWidth: 52, maxWidth: 230, alignment: frameAlignment(col))
                            .padding(.horizontal, 11).padding(.vertical, 8)
                            .overlay(alignment: .leading) {
                                if col > 0 { Rectangle().fill(Theme.border).frame(width: 0.75) }
                            }
                            .textSelection(.enabled)
                            .gridColumnAlignment(colAlignment(col))
                    }
                }
                .background(Theme.tableHeader)

                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    Divider().gridCellUnsizedAxes(.horizontal)
                    GridRow {
                        ForEach(Array(row.enumerated()), id: \.offset) { col, cell in
                            Text(InlineStyle.styled(cell, codeFont: .system(.caption, design: .monospaced)))
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(Theme.text)
                                .multilineTextAlignment(textAlignment(col))
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(minWidth: 52, maxWidth: 230, alignment: frameAlignment(col))
                                .padding(.horizontal, 11).padding(.vertical, 7)
                                .overlay(alignment: .leading) {
                                    if col > 0 { Rectangle().fill(Theme.border.opacity(0.85)).frame(width: 0.75) }
                                }
                                .textSelection(.enabled)
                        }
                    }
                    .background(rIdx.isMultiple(of: 2) ? Theme.panel : Theme.panel.opacity(0.6))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.border, lineWidth: 1))
        }
        .padding(.vertical, 2)
    }
}

private struct CalloutBlock: View {
    let kind: MDCallout
    let blocks: [MDBlock]
    let serif: Bool
    let live: Bool
    let firstView: Int
    let insideDetails: Bool

    private var accentColor: Color {
        switch kind {
        case .note: Theme.info
        case .tip: Theme.tip
        case .important: Theme.important
        case .warning: Theme.warn
        case .caution: Theme.danger
        }
    }

    private var iconName: String {
        switch kind {
        case .note: "info.circle.fill"
        case .tip: "lightbulb.fill"
        case .important: "exclamationmark.bubble.fill"
        case .warning: "exclamationmark.triangle.fill"
        case .caution: "octagon.fill"
        }
    }

    private var label: String {
        switch kind {
        case .note: L("Note", "Note")
        case .tip: L("Astuce", "Tip")
        case .important: L("Important", "Important")
        case .warning: L("Attention", "Warning")
        case .caution: L("Prudence", "Caution")
        }
    }

    var body: some View {
        let views = Markdown.viewOrdinals(blocks, from: firstView).ordinals
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: iconName).font(.caption.weight(.semibold))
                Text(label).font(.caption.weight(.semibold))
            }
            .foregroundStyle(accentColor)
            ForEach(Array(blocks.enumerated()), id: \.offset) { i, inner in
                BlockView(block: inner, serif: serif, live: live, firstView: views[i], insideDetails: insideDetails)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(accentColor.opacity(0.07), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1.5).fill(accentColor).frame(width: 3).padding(.vertical, 8).padding(.leading, 1)
        }
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(accentColor.opacity(0.24), lineWidth: 0.75))
    }
}

private struct DetailsBlock: View {
    let summary: String; let blocks: [MDBlock]; let serif: Bool; let live: Bool; let firstView: Int
    @State private var expanded: Bool

    init(summary: String, initiallyOpen: Bool, blocks: [MDBlock], serif: Bool, live: Bool, firstView: Int) {
        self.summary = summary; self.blocks = blocks; self.serif = serif; self.live = live; self.firstView = firstView
        _expanded = State(initialValue: initiallyOpen)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                Haptics.selection()
                withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                    Text(summary.isEmpty ? AttributedString(L("Détails", "Details")) : InlineStyle.styled(summary))
                        .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).multilineTextAlignment(.leading)
                    Spacer(minLength: 6)
                }
                .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                let views = Markdown.viewOrdinals(blocks, from: firstView).ordinals
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                        BlockView(block: block, serif: serif, live: live, firstView: views[i], insideDetails: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 10)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.border, lineWidth: 1))
    }
}

struct CodeBlock: View {
    let language: String; let text: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language).font(.caption.monospaced()).foregroundStyle(Theme.faint)
                Spacer()
                Button {
                    UIPasteboard.copyLocal(text); copied = true
                    Task { try? await Task.sleep(nanoseconds: 1_500_000_000); copied = false }
                } label: { Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption).frame(width: 44, height: 34) }
                .foregroundStyle(Theme.muted).accessibilityLabel(L("Copier le code", "Copy code"))
            }
            .padding(.horizontal, 12).padding(.top, 4).padding(.bottom, 2)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).font(.system(.footnote, design: .monospaced)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).padding(.bottom, 12)
                    .fixedSize(horizontal: true, vertical: false).textSelection(.enabled)
            }
        }
        .cardSurface(fill: Theme.code, radius: 10, lineWidth: 0.5)
    }
}

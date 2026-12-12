// Native Markdown rendering: parsed once per text (cached), links open in Safari. Raw HTML is never
// rendered, except agents' collapsible sections and sandboxed rich views (ApexViewBlock).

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
        var fence: String?, detailsDepth = 0, lastSafe: String.Index?, idx = text.startIndex
        let end = text.endIndex
        while idx < end {
            let lineEnd = text[idx...].firstIndex(of: "\n") ?? end
            let trimmed = text[idx..<lineEnd].trimmingCharacters(in: .whitespaces)
            if let f = fence {
                if trimmed.hasPrefix(f) { fence = nil }
            } else if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                fence = String(trimmed.prefix(3))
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
    let block: MDBlock; let serif: Bool; var live = false; var firstView = 0

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.serif == rhs.serif && lhs.live == rhs.live && lhs.firstView == rhs.firstView && lhs.block == rhs.block
    }

    private var bodyFont: Font { serif ? .system(.body, design: .serif) : .body }

    var body: some View {
        switch block {
        case .heading(let level, let text):
            Text(Markdown.inline(text))
                .font(level <= 1 ? .title3.weight(.semibold) : level == 2 ? .headline.weight(.semibold) : .subheadline.weight(.semibold))
                .foregroundStyle(Theme.text).padding(.top, level <= 2 ? 6 : 4).textSelection(.enabled)
        case .paragraph(let text):
            Text(Markdown.inline(text)).font(bodyFont).foregroundStyle(Theme.text)
                .lineSpacing(3.5).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
        case .list(_, let items):
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(item.marker).font(bodyFont.monospacedDigit()).foregroundStyle(Theme.muted).frame(minWidth: 14, alignment: .trailing)
                        Text(Markdown.inline(item.text)).font(bodyFont).foregroundStyle(Theme.text)
                            .lineSpacing(3.5).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    }
                    .padding(.leading, CGFloat(item.indent) * 16)
                }
            }
        case .code(let language, let text):
            CodeBlock(language: language, text: text)
        case .quote(let text):
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 1.5).fill(Theme.borderStrong).frame(width: 3)
                Text(Markdown.inline(text)).font(bodyFont).foregroundStyle(Theme.muted)
                    .lineSpacing(3).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
            .padding(.vertical, 2)
        case .table(let header, let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 16, verticalSpacing: 8) {
                    GridRow {
                        ForEach(Array(header.enumerated()), id: \.offset) { _, cell in
                            Text(Markdown.inline(cell)).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).textSelection(.enabled)
                        }
                    }
                    Divider().gridCellUnsizedAxes(.horizontal)
                    ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(Markdown.inline(cell)).font(.subheadline).foregroundStyle(Theme.text).textSelection(.enabled)
                            }
                        }
                        if rIdx + 1 < rows.count { Divider().opacity(0.45).gridCellUnsizedAxes(.horizontal) }
                    }
                }
                .padding(12).cardSurface(radius: 10, lineWidth: 0.75)
            }
        case .rule: Divider().padding(.vertical, 4)
        case .view(let html, let closed):
            ApexViewBlock(html: html, pending: live && !closed, deferred: firstView >= ApexViewTemplate.livePerReply)
        case .details(let summary, let open, let blocks):
            DetailsBlock(summary: summary, initiallyOpen: open, blocks: blocks, serif: serif, live: live, firstView: firstView)
        }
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
                    Text(summary.isEmpty ? AttributedString(L("Détails", "Details")) : Markdown.inline(summary))
                        .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text).multilineTextAlignment(.leading)
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold)).foregroundStyle(Theme.muted)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                let views = Markdown.viewOrdinals(blocks, from: firstView).ordinals
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { i, block in
                        BlockView(block: block, serif: serif, live: live, firstView: views[i])
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 10)
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 10)
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.border, lineWidth: 1))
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
                } label: { Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption).frame(width: 44, height: 44) }
                .foregroundStyle(Theme.muted).accessibilityLabel(L("Copier le code", "Copy code"))
            }
            .padding(.horizontal, 12).padding(.top, 8).padding(.bottom, 4)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(text).font(.system(.footnote, design: .monospaced)).foregroundStyle(Theme.text)
                    .padding(.horizontal, 12).padding(.bottom, 12)
                    .fixedSize(horizontal: true, vertical: false).textSelection(.enabled)
            }
        }
        .cardSurface(fill: Theme.code, radius: 10, lineWidth: 0.5)
    }
}

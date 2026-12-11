// A pending approval. The complete request is fetched and checked against the Mac's digest before
// Allow is offered; sensitive approvals ask for Face ID; Codex file approvals happen on the Mac.

import SwiftUI

struct ApprovalCard: View {
    @Environment(AppStore.self) private var store
    let conversationId: String
    let approval: Approval
    @State private var detail: ApprovalDetail?
    @State private var digest: String?
    @State private var failed = false
    @State private var busy = false
    @State private var picked: [String: Set<String>] = [:]
    @State private var other: [String: String] = [:]
    @State private var note = ""
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: approval.isQuestion ? "questionmark.bubble" : approval.isPlan ? "list.bullet.clipboard" : approval.sensitive ? "lock.shield" : "hand.raised")
                    .foregroundStyle(approval.sensitive ? Theme.warn : Theme.accent)
                Text(heading).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Spacer()
            }
            if let d = approval.description, !approval.isQuestion { Text(d).font(.footnote).foregroundStyle(Theme.muted) }
            if approval.sensitive && !approval.isPlan {
                Text(L("Action sensible. Vérifie le contenu avant de confirmer avec Face ID.", "Sensitive action. Review the details before confirming with Face ID.")).font(.caption).foregroundStyle(Theme.warn)
            }
            content
            actions
        }
        .padding(14).cardSurface(stroke: approval.sensitive ? Theme.warn.opacity(0.6) : Theme.border)
        .task(id: "\(approval.approvalId)-\(attempt)") { await load() }
    }

    private var heading: String {
        if approval.isQuestion { return L("\(approval.provider == "codex" ? "Codex" : "Claude") te pose une question", "\(approval.provider == "codex" ? "Codex" : "Claude") is asking you") }
        return approval.isPlan ? L("Plan proposé", "Proposed plan") : L("Autoriser : ", "Allow: ") + Tools.title(approval.toolName)
    }

    private func load() async {
        failed = false
        do { let (d, h) = try await store.approvalDetail(conversationId, approval); detail = d; digest = h }
        catch { failed = true }
    }

    @ViewBuilder private var content: some View {
        if let d = detail {
            if approval.isQuestion {
                questions
            } else if approval.isPlan {
                MarkdownView(text: d.input["plan"]?.string ?? "", serif: true)
                TextField(L("Remarque pour continuer à planifier (facultatif)", "Note to keep planning (optional)"), text: $note, axis: .vertical)
                    .font(.footnote).textFieldStyle(.roundedBorder)
            } else if let command = d.input["command"]?.string {
                CodeBlock(language: "bash", text: command)
                if case .object(let all) = d.input, all.count > 1 { FieldsView(value: .object(all.filter { $0.key != "command" })) }
            } else {
                FieldsView(value: d.input)
            }
        } else if failed {
            HStack {
                Text(L("Impossible de vérifier la demande.", "Could not verify the request.")).font(.footnote).foregroundStyle(Theme.danger)
                Button(L("Réessayer", "Retry")) { attempt += 1 }.font(.footnote.weight(.semibold))
            }
        } else {
            ProgressView().frame(maxWidth: .infinity)
        }
    }

    /// The questions as the Mac froze them (verified bytes), not as the event announced them.
    private var questionList: [Question] {
        guard case .array(let items)? = detail?.input["questions"] else { return [] }
        return items.compactMap { q in
            guard let text = q["question"]?.string else { return nil }
            let options: [QuestionOption]? = if case .array(let opts)? = q["options"] {
                opts.compactMap { o in o["label"]?.string.map { QuestionOption(label: $0, description: o["description"]?.string) } }
            } else { nil }
            let multi: Bool = if case .bool(let b)? = q["multiSelect"] { b } else { false }
            return Question(question: text, header: q["header"]?.string, options: options, multiSelect: multi)
        }
    }

    @ViewBuilder private var questions: some View {
        ForEach(questionList, id: \.question) { q in
            VStack(alignment: .leading, spacing: 8) {
                if let h = q.header { Text(h.uppercased()).font(.caption2.weight(.semibold)).foregroundStyle(Theme.faint) }
                Text(q.question).font(.subheadline).foregroundStyle(Theme.text)
                ForEach(q.options ?? [], id: \.label) { o in
                    let on = picked[q.question]?.contains(o.label) ?? false
                    Button {
                        var set = picked[q.question] ?? []
                        if q.multiSelect == true { if on { set.remove(o.label) } else { set.insert(o.label) } } else { set = [o.label]; other[q.question] = "" }
                        picked[q.question] = set; Haptics.selection()
                    } label: {
                        HStack(alignment: .top) {
                            Image(systemName: on ? "largecircle.fill.circle" : "circle").foregroundStyle(on ? Theme.accent : Theme.faint)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(o.label).font(.subheadline).foregroundStyle(Theme.text)
                                if let d = o.description { Text(d).font(.caption).foregroundStyle(Theme.muted) }
                            }
                            Spacer()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                TextField(L("Autre réponse…", "Other answer…"), text: Binding(get: { other[q.question] ?? "" }, set: {
                    other[q.question] = $0; if !$0.isEmpty && q.multiSelect != true { picked[q.question] = [] }
                }))
                .font(.subheadline).textFieldStyle(.roundedBorder)
            }
        }
    }

    private var answers: [String: String]? {
        var out: [String: String] = [:]
        for q in questionList {
            let free = (other[q.question] ?? "").trimmingCharacters(in: .whitespaces)
            let labels = (q.options ?? []).map(\.label).filter { picked[q.question]?.contains($0) ?? false }
            let value = (labels + (free.isEmpty ? [] : [free])).joined(separator: ", ")
            if value.isEmpty { return nil }
            out[q.question] = value
        }
        return out
    }

    private var actions: some View {
        HStack(spacing: 10) {
            Spacer()
            if approval.isQuestion {
                Button(L("Ignorer", "Skip")) { act(false) }.buttonStyle(.bordered)
                Button(L("Répondre", "Answer")) { act(true, answers: answers) }.buttonStyle(.borderedProminent).tint(Theme.accent).disabled(answers == nil || digest == nil)
            } else if approval.isPlan {
                Button(L("Continuer à planifier", "Keep planning")) { act(false, message: note.isEmpty ? nil : note) }.buttonStyle(.bordered)
                Button { act(true) } label: { Label(L("Approuver", "Approve"), systemImage: "faceid") }.buttonStyle(.borderedProminent).tint(Theme.accent).disabled(digest == nil)
            } else {
                Button(L("Refuser", "Deny")) { act(false) }.buttonStyle(.bordered)
                if approval.isMacOnly {
                    Text(L("À valider sur le Mac", "To approve on the Mac")).font(.caption).foregroundStyle(Theme.muted)
                } else {
                    Button { act(true) } label: {
                        let label = approval.provider == "antigravity" ? L("Autoriser une fois", "Allow once") : L("Autoriser", "Allow")
                        if approval.sensitive { Label(label, systemImage: "faceid") } else { Text(label) }
                    }
                    .buttonStyle(.borderedProminent).tint(approval.sensitive ? Theme.warn : Theme.accent).disabled(digest == nil)
                }
            }
        }
        // Nothing can be answered before the request is verified against the Mac's digest.
        .disabled(busy || digest == nil).controlSize(.regular)
    }

    private func act(_ allow: Bool, answers: [String: String]? = nil, message: String? = nil) {
        guard let digest else { return }
        busy = true
        Task { _ = await store.respond(conversationId, approval, digest: digest, allow: allow, answers: answers, message: message); busy = false }
    }
}

private struct FieldsView: View {
    let value: JSONValue
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if case .object(let o) = value {
                ForEach(o.keys.sorted(), id: \.self) { k in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(k).font(.caption.weight(.semibold)).foregroundStyle(Theme.muted)
                        Text(o[k]?.display ?? "").font(.footnote.monospaced()).foregroundStyle(Theme.text)
                    }
                }
            } else { Text(value.display).font(.footnote.monospaced()) }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(10).cardSurface(fill: Theme.code, stroke: nil, radius: 10)
    }
}

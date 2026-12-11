// Same read-only work signals as navigation, including hidden pages and archived conversations.

import SwiftUI

struct ActivityView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            TimelineView(.periodic(from: .now, by: 60)) { context in
                let nowDate = context.date, now = nowDate.timeIntervalSince1970 * 1000
                let list = store.sessions.sorted { $0.lastActivityAt > $1.lastActivityAt }
                let working = list.filter { $0.navigationActivity.running }
                let waiting = list.filter { !$0.navigationActivity.running && ($0.navigationActivity.attention || $0.navigationActivity.queued > 0) }
                let elsewhere = list.filter { $0.navigationActivity.kind == "external" }
                let finished = list.filter { $0.finishedRecently(now: now) }
                List {
                    if !store.online {
                        Label(L("Mac hors ligne : derniers états connus", "Mac offline: last known states"), systemImage: "wifi.slash")
                            .font(.footnote).foregroundStyle(Theme.muted)
                    }
                    activitySection(L("En cours", "In progress"), items: working, now: now, nowDate: nowDate)
                    activitySection(L("À vérifier ou à approuver", "Review or approve"), items: waiting, now: now, nowDate: nowDate)
                    activitySection(L("Terminées dans la dernière heure", "Finished in the last hour"), items: finished, now: now, nowDate: nowDate)
                    activitySection(L("Ouvertes ailleurs", "Open elsewhere"), items: elsewhere, now: now, nowDate: nowDate)
                    if working.isEmpty && waiting.isEmpty && finished.isEmpty && elsewhere.isEmpty {
                        ContentUnavailableView(L("Rien en cours", "Nothing in progress"), systemImage: "checkmark.circle",
                            description: Text(L("Les conversations actives et celles qui attendent ton intervention apparaissent ici.", "Active conversations and those needing you appear here.")))
                    }
                }
                .refreshable { await store.refresh() }
            }
            .navigationTitle(L("Activité", "Activity")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L("Fermer", "Done")) { dismiss() } } }
            .onChange(of: store.selected) { _, _ in dismiss() }
        }
    }

    @ViewBuilder private func activitySection(_ title: String, items: [Summary], now: Double, nowDate: Date) -> some View {
        if !items.isEmpty {
            Section(title) {
                ForEach(items) { summary in
                    VStack(alignment: .leading, spacing: 2) {
                        ConversationNavigationRow(entry: .init(summary: summary, depth: 0, members: [], expanded: false), onOpen: { dismiss() }, now: nowDate)
                        Text(label(summary, now: now)).font(.caption).foregroundStyle(Theme.muted).padding(.leading, 44)
                    }
                    .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 6, trailing: 0))
                }
            }
        }
    }

    private func label(_ summary: Summary, now: Double) -> String {
        let a = summary.navigationActivity
        switch a.kind {
        case "idle":
            let minutes = max(0, Int((now - summary.lastActivityAt) / 60_000))
            return minutes < 1 ? L("Terminée à l’instant", "Finished just now") : L("Terminée il y a \(minutes) min", "Finished \(minutes) min ago")
        case "starting": return L("Démarrage", "Starting")
        case "running": return L("Réponse en cours", "Responding")
        case "waiting": return L("Action requise", "Action needed")
        case "background": return L("\(a.background) tâche(s) en arrière-plan", "\(a.background) background task(s)")
        case "queued": return L("\(a.queued) message(s) en attente", "\(a.queued) queued message(s)")
        case "switching": return L("Changement de moteur", "Switching engine")
        case "limited": return L("Limite du compte", "Account limit")
        case "unconfirmed": return L("État à vérifier", "Status unconfirmed")
        case "error": return L("Erreur à vérifier", "Error to review")
        default: return L("Ouverte ailleurs", "Open elsewhere")
        }
    }
}

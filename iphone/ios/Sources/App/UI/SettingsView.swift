// Settings: the Mac, language, this iPhone, notifications, diagnostics, unpairing. No account management.

import SwiftUI
import UserNotifications

struct SettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var confirmUnpair = false
    @State private var notifications: UNAuthorizationStatus?
    @State private var previews = false
    @State private var language = Language.choice
    @State private var askingNotifications = false
    @State private var preferenceError: String?
    @State private var diagnosticStatus: String?
    @State private var sendingDiagnostics = false
    @State private var macDictation = AppStore.refinesDictation

    var body: some View {
        NavigationStack {
            List {
                Section("Mac") {
                    LabeledContent(L("Nom", "Name"), value: store.macName)
                    LabeledContent(L("État", "Status"), value: store.online ? L("Connecté", "Connected") : L("Hors ligne", "Offline"))
                    LabeledContent(L("Groupes d’orchestration", "Orchestration groups"),
                                   value: store.prefs?.expandedOrganizers != nil ? L("Disponibles", "Available") : L("Apex Mac 0.5.8 requis", "Requires Apex Mac 0.5.8"))
                    if let info = store.info { LabeledContent(L("Adresse", "Address"), value: "\(info.host):\(info.port)").font(.footnote) }
                    Button(L("Reconnecter", "Reconnect")) { store.reconnectNow() }
                }
                Section {
                    Picker(L("Langue de l’app", "App language"), selection: $language) {
                        Text(L("Comme sur le Mac", "Same as the Mac")).tag("auto")
                        Text("Français").tag("fr")
                        Text("English").tag("en")
                    }
                    .onChange(of: language) { _, v in store.setLanguage(v) }
                    .accessibilityIdentifier("settings.language")
                    Picker(L("Apparence", "Appearance"), selection: Binding(get: { store.appearance }, set: { store.setAppearance($0) })) {
                        Text(L("Système", "System")).tag("system")
                        Text(L("Clair", "Light")).tag("light")
                        Text(L("Sombre", "Dark")).tag("dark")
                    }
                    .accessibilityIdentifier("settings.appearance")
                } footer: {
                    Text(L("Le contenu des conversations, les noms des comptes et les textes écrits par les modèles gardent leur langue.", "Conversation content, account names and model-written text keep their own language."))
                }
                if Distribution.notifications { notificationSection }
                Section {
                    Toggle(L("Relecture par le Mac", "Improve on the Mac"), isOn: Binding(get: { macDictation }, set: { macDictation = $0; AppStore.refinesDictation = $0 }))
                        .accessibilityIdentifier("settings.dictation.mac")
                } header: { Text(L("Dictée", "Dictation")) } footer: {
                    Text(L("L’iPhone écrit le texte tout de suite, puis ton Mac le corrige avec ton dictionnaire. L’enregistrement est chiffré, va seulement sur ton Mac et y est effacé aussitôt. Sans le Mac, le texte de l’iPhone est gardé. Désactivé, l’enregistrement n’est envoyé au Mac que si l’iPhone n’a pas pu l’écrire.",
                           "The iPhone writes the text at once, then your Mac corrects it with your dictionary. The recording is encrypted, only goes to your Mac and is erased there right away. Without the Mac, the iPhone’s text is kept. When off, the recording only goes to the Mac if the iPhone could not write it."))
                }
                Section {
                    LabeledContent(L("Envoi", "Sending"), value: store.hasLease ? L("Autorisé (Face ID)", "Allowed (Face ID)") : L("Face ID au prochain envoi", "Face ID on the next send"))
                    if DeviceKeys.isTestMode { Text(L("Mode test : clés logicielles.", "Test mode: software keys.")).foregroundStyle(Theme.warn) }
                } header: { Text(L("Sécurité", "Security")) } footer: {
                    Text(L("Face ID est demandé à l’ouverture d’Apex, puis plus pendant que tu l’utilises, ni si tu reviens dans les 15 minutes (même si l’iPhone s’est verrouillé entre-temps). Il est redemandé après 15 minutes hors d’Apex, après 1 heure sans message, et pour les actions sensibles (envoi de mails ou de messages, paiements, approbation d’un plan, mode plus permissif).",
                           "Face ID is asked when Apex opens, then not while you use it, nor if you come back within 15 minutes (even if the iPhone locked meanwhile). It is asked again after 15 minutes away from Apex, after 1 hour without a message, and for sensitive actions (sending mail or messages, payments, plan approval, a looser mode)."))
                }
                Section {
                    Button(L("Envoyer le journal technique au Mac", "Send the technical log to the Mac")) {
                        guard !sendingDiagnostics else { return }; sendingDiagnostics = true
                        Task {
                            let ok = await store.sendDiagnostics(["app \(version)", "online \(store.online)", "sessions \(store.sessions.count)"])
                            diagnosticStatus = ok ? L("Journal envoyé au Mac.", "Log sent to the Mac.") : L("Envoi impossible. Vérifie la connexion au Mac.", "Could not send. Check the Mac connection.")
                            sendingDiagnostics = false
                        }
                    }
                    .disabled(sendingDiagnostics).accessibilityIdentifier("settings.diagnostics")
                    if let diagnosticStatus { Text(diagnosticStatus).font(.caption).foregroundStyle(Theme.muted).accessibilityIdentifier("settings.diagnostics.status") }
                    LabeledContent("Version", value: version)
                }
                Section {
                    Button(L("Désappairer cet iPhone", "Unpair this iPhone"), role: .destructive) { confirmUnpair = true }
                } footer: {
                    Text(L("Efface les clés et le cache de cet iPhone : il faudra un nouveau QR code. Pour un problème de connexion, utilise plutôt « Reconnecter ».",
                           "Erases this iPhone’s keys and cache: a new QR code will be needed. For a connection problem, use “Reconnect” instead."))
                }
            }
            .navigationTitle(L("Réglages", "Settings")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("OK") { dismiss() }.accessibilityIdentifier("settings.done") } }
            .confirmationDialog(L("Désappairer cet iPhone ?", "Unpair this iPhone?"), isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button(L("Désappairer", "Unpair"), role: .destructive) { dismiss(); store.unpair() }
            } message: {
                Text(L("Il faudra scanner un nouveau QR code sur le Mac pour l’utiliser à nouveau. Pense aussi à révoquer cet iPhone dans Apex sur le Mac pour arrêter complètement les notifications.",
                       "You will need to scan a new QR code on the Mac to use it again. Also revoke this iPhone in Apex on the Mac to stop notifications completely."))
            }
            .task { await refreshNotificationState() }
            .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await refreshNotificationState() } } }
        }
    }

    private var notificationSection: some View {
        Section {
            LabeledContent(L("Notifications", "Notifications"), value: notificationText)
            if let configured = store.pushConfiguredOnMac {
                LabeledContent(L("Envoi depuis le Mac", "Sending from the Mac"), value: configured ? L("Prêt", "Ready") : L("Clé APNs à ajouter sur le Mac", "APNs key missing on the Mac"))
            }
            if notifications == .denied {
                Button(L("Autoriser dans les Réglages iOS", "Allow in iOS Settings")) {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
            } else {
                Button(notifications == .authorized || notifications == .provisional
                       ? L("Actualiser l’inscription", "Refresh registration") : L("Activer les notifications", "Turn on notifications")) {
                    guard !askingNotifications else { return }; askingNotifications = true
                    Task { _ = await PushRegistration.request(); await refreshNotificationState(); askingNotifications = false }
                }
                .disabled(askingNotifications)
            }
            Toggle(L("Aperçu du contenu", "Content preview"), isOn: Binding(get: { previews }, set: {
                if store.setRichPreviews($0) { previews = $0; preferenceError = nil }
                else { preferenceError = L("Impossible d’enregistrer ce réglage. Réessaie.", "Could not save this preference. Try again.") }
            }))
            if let preferenceError { Text(preferenceError).font(.caption).foregroundStyle(Theme.danger) }
        } header: { Text(L("Notifications", "Notifications")) } footer: {
            Text(L("Sans aperçu, une notification dit seulement « Apex · Nouvelle activité ». Avec l’aperçu, le titre de la conversation et un extrait s’affichent, y compris sur l’écran verrouillé (le verrou d’Apex ne s’applique pas au centre de notifications). Le contenu est chiffré sur le Mac : Apple ne le voit jamais.",
                   "Without preview, a notification only says “Apex · New activity”. With preview, the conversation title and an excerpt show, including on the lock screen (Apex’s lock does not cover Notification Center). The content is encrypted on the Mac: Apple never sees it."))
        }
    }

    private func refreshNotificationState() async {
        guard Distribution.notifications else { return }
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard !Task.isCancelled else { return }
        previews = store.richPreviews; notifications = status
    }

    private var notificationText: String {
        switch notifications {
        case .authorized?, .provisional?, .ephemeral?: L("Autorisées", "Allowed")
        case .denied?: L("Refusées", "Denied")
        case nil: "…"
        default: L("Non demandées", "Not asked")
        }
    }

    private var version: String {
        "\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"))"
    }
}

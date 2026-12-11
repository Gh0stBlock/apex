// App language, as on the Mac (Settings > App language): French or English. "Automatic" follows the
// language chosen in Apex on the Mac. Conversation content, account names and model-written text
// keep their own language.

import Foundation
import Observation

@Observable private final class LanguageSelection {
    var choice = UserDefaults.standard.string(forKey: "apex.language") ?? "auto"
    var mac: String?
}

enum Language {
    private static let selection = LanguageSelection()
    /// "auto", "fr" or "en" (this iPhone's choice).
    static var choice: String {
        get { selection.choice }
        set { selection.choice = newValue; UserDefaults.standard.set(newValue, forKey: "apex.language") }
    }

    /// The Mac's language (from its preferences), used by "auto".
    static var mac: String? {
        get { selection.mac }
        set { selection.mac = newValue }
    }

    static var isEnglish: Bool {
        switch choice {
        case "en": return true
        case "fr": return false
        default:
            if let mac { return mac == "en" }
            // Before the first pairing a shared build follows the iPhone; the user's app stays French.
            return Distribution.isShared && !(Locale.preferredLanguages.first ?? "").lowercased().hasPrefix("fr")
        }
    }

    static var locale: Locale { Locale(identifier: isEnglish ? "en_US" : "fr_FR") }
}

/// The French text, or its English version when the app is in English (the Mac's `t(fr, en)`).
func L(_ fr: String, _ en: String) -> String { Language.isEnglish ? en : fr }

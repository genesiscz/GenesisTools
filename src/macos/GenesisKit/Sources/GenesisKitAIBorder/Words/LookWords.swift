// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/LookWords.swift at 2027-01-02T04:23:51+01:00 at commit hash 98f14ab4d0a53c2a19aec46306f71bba7b2bde17
import Foundation

/// The words of a question that decide what is read, in English and Czech. An app adds the words of its own kind
/// of source, and its own name to `you`.
public enum LookWords {
    /// "Mrs. Sommers" is a person. "MRs" and "mrs" are merge requests.
    public static let titles: Set<String> = ["Mr", "Mrs"]
    public static let own: Set<String> = ["i", "my", "me", "jsem", "muj", "moje", "mi", "mne"]
    public static let ours: Set<String> = ["i", "my", "our", "we", "us", "me", "mine", "ours", "muj", "moje", "mou", "meho", "nas", "nase", "nasi", "naseho", "nasem", "nam", "jsem", "jsme", "mam", "mame",
                                    "budeme", "budu", "musim", "musime"]
    public static let beforePart: Set<String> = [
        "in", "the", "this", "that", "yesterday", "today", "tomorrow", "early", "late", "whole", "entire", "all", "each", "every", "until", "since", "by", "at", "and", "or", "during", "last",
        "next", "mid", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "one", "same", "previous", "about", "my", "for", "of",
    ]
    /// As a parser of times reads them beside a day.
    public static let partsOfDay: [(Set<String>, Int, Int)] = [
        (["dopoledne"], 5, 12), (["odpoledne", "afternoon"], 12, 18), (["rano", "morning"], 5, 12),
        (["vecer", "evening"], 18, 24), (["noci", "night"], 0, 6),
    ]
    public static let compares: Set<String> = [
        "compare", "compared", "comparison", "porovnej", "porovnat", "porovnani", "srovnej", "srovnat", "srovnani", "versus", "vs",
    ]
    public static let measures: Set<String> = [
        "trvalo", "trva", "nejdyl", "srovnej", "srovnani",
        "minutes", "minute", "hours", "hour", "most", "app", "application", "least", "longest", "total", "table", "compare", "comparison",
        "compared", "timelog", "usage", "often", "apps", "applications", "used", "use", "spend", "spent", "dlouho", "casu",
        "minut", "hodin", "nejvic", "nejvice", "nejdel", "nejdele", "tabulka", "tabulku", "porovnej", "porovnani",
        "aplikace", "aplikaci", "stravil", "stravila", "celkem", "websites", "sites", "stranky", "projects", "projekty",
    ]
    public static let texting: Set<String> = [
        "messaged", "texted", "chatted", "dopisoval", "dopisovala", "psal", "psala", "psali", "chatoval", "chatovala",
    ]
    /// "Who did I talk to?": with "who" these name no thing in a source.
    public static let talking: Set<String> = ["talk", "talked", "talking", "speak", "spoke", "spoken", "mluvil", "mluvila", "bavil", "bavila"]
    public static let whom: Set<String> = ["who", "whom", "kym", "komu", "kdo"]
    /// What a text that the person wants is called, and who it is for. Beside "write" these name nothing in a source.
    public static let writings: Set<String> = [
        "update", "updates", "status", "progress", "team", "colleagues", "boss", "manager", "client", "customer", "email", "mail", "note", "post",
        "paragraph", "sentence", "sentences", "changelog", "work", "small", "brief", "tym", "tymu", "sefovi", "sefa", "kolegum", "kolegy",
        "souhrn", "shrnuti", "prehled", "kratky", "kratkou", "kratke", "pro",
    ]
    public static let askers: Set<String> = [
        "what", "who", "whom", "when", "where", "which", "why", "how", "co", "kdo", "koho", "komu", "kym", "kdy", "kde", "ktery",
        "ktera", "ktere", "jaky", "jaka", "jake", "proc", "jak", "kolik", "cem",
    ]
    public static let reports: Set<String> = ["standup", "recap", "timelog", "vykaz"]
    public static let eachDay = ["which day", "what day", "each day", "every day", "per day", "by day", "ktery den", "kazdy den", "po dnech",
                          "podle dni", "jaky den"]
    public static let clocks = ["what is the date", "what s the date", "whats the date", "what date is", "today s date", "what day is it",
                         "what day is today", "what time is it", "jake je dnes", "ktery je dnes", "ktereho je dnes", "co je dnes za den",
                         "kolik je hodin", "datum je dnes", "dnesni datum"]
    public static let measurePhrases = ["how long", "how much time", "which app", "which project", "what apps", "jak dlouho",
                                 "kolik casu", "jake aplikace", "ktera aplikace", "jakem projektu", "jaky projekt",
                                 "jakych projektech", "kterych projektech", "jake projekty", "ktere projekty"]
    public static let fileWork: Set<String> = [
        "file", "files", "change", "changed", "changing", "edit", "edited", "editing", "work", "worked", "working", "touch", "touched", "modify", "modified",
        "soubor", "soubory", "souborech", "menil", "menila", "zmenil", "zmenila", "upravil", "upravila", "upravoval", "upravovala", "pracoval", "pracovala",
    ]
    public static let projects: Set<String> = [
        "project", "projects", "repository", "repositories", "repo", "repos", "timelog", "projekt", "projekty",
        "projektech", "projektu", "repozitare", "repozitarich",
    ]
    public static let breaks: Set<String> = ["break", "breaks", "pauza", "pauzu", "pauzy", "prestavka", "prestavku", "prestavky"]
    public static let starts: Set<String> = ["start", "started", "begin", "began", "zacal", "zacala", "zacinal"]
    public static let ends: Set<String> = ["finish", "finished", "end", "ended", "stop", "stopped", "quit", "skoncil", "skoncila", "koncil", "koncila", "prestal", "prestala"]
    /// Somebody said it, so what it is about can still be to come.
    public static let told: Set<String> = ["promise", "promised", "said", "say", "told", "agreed", "offered", "asked", "wrote", "planned", "slibil", "slibila", "slibili", "rekl", "rekla", "rekli", "psal",
                                    "psala", "napsal", "napsala", "domluvil", "domluvila", "domluvili", "dohodli", "nabidl", "nabidla", "chtel", "chtela"]
    /// "What is on my plate for Friday?": no source says "plate".
    public static let plans: Set<String> = ["plate", "agenda", "schedule", "scheduled", "planned", "plan", "plans", "program", "programu", "planu", "plany", "naplanovano", "naplanovane", "ceka", "lined", "coming"]
    /// A question about what is, and not about what was done. A weekday in it is the next one.
    public static let ahead: Set<String> = ["do", "does", "is", "are", "am", "will", "shall", "should", "must", "can", "have", "need", "jede", "jedu", "jedeme", "je", "jsou", "bude", "budu",
                                     "budou", "budeme", "budes", "budete", "budem", "mas", "ma", "maji", "muzu", "muze", "muzeme", "musi", "delam", "delame", "jdu", "jdeme", "jdou", "mam", "mame", "musim", "musime", "odjizdi", "prijede", "zacina", "konci"]
    public static let past: Set<String> = ["did", "was", "were", "had", "saw", "been", "yesterday", "last", "ago", "jsem", "jsme", "byl", "byla", "bylo", "byly", "byli", "vcera", "minuly", "minulou",
                                    "minule", "naposledy"]
    /// As the calendar counts them.
    public static let daysOfWeek: [(Int, Set<String>)] = [
        (1, ["sunday", "nedele", "nedeli"]), (2, ["monday", "pondeli"]), (3, ["tuesday", "utery"]), (4, ["wednesday", "streda", "stredu"]), (5, ["thursday", "ctvrtek"]),
        (6, ["friday", "patek"]), (7, ["saturday", "sobota", "sobotu"]),
    ]
    public static let weekdays: Set<String> = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "pondeli", "utery", "streda", "stredu", "ctvrtek", "patek", "sobota",
                                        "sobotu", "nedele", "nedeli"]
    public static let texts: Set<String> = ["standup", "write", "report", "napis", "sepis", "message", "zprava", "zpravu"]
    public static let newest: Set<String> = [
        "last", "latest", "newest", "recent", "recently", "posledni", "naposledy", "nejnovejsi", "posledniho",
    ]
    public static let now = ["just now", "right now", "a moment ago", "prave ted", "pred chvili"]
    public static let future: Set<String> = ["tomorrow", "zitra", "pozitri"]
    public static let back: Set<String> = [
        "it", "its", "that", "this", "one", "ones", "they", "them", "those", "these", "he", "she", "there",
        "to", "ten", "ta", "toho", "tom", "tomu", "tim", "jeho", "ho", "ni", "nem", "je",
    ]
    public static let you: Set<String> = ["you", "your", "yourself", "umis", "jsi", "umite", "tebe", "tve", "te"]
    public static let handling: Set<String> = [
        "delete", "remove", "erase", "pause", "exclude", "record", "recording", "settings", "setting", "shortcut",
        "encrypted", "timeline", "smazat", "smazu", "vymazat", "vymazu", "pozastavit", "nahravani", "nastaveni", "zkratka",
        "vyloucit", "vynechat",
    ]
    public static let rework: Set<String> = [
        "shorter", "longer", "simpler", "rewrite", "rephrase", "reword", "translate", "bullet", "bullets", "kratsi",
        "zkrat", "zkratit", "preloz", "prepis", "bodu", "bodech", "bodu", "body", "strucneji", "delsi",
    ]
    public static let reworkPhrases = ["make it", "write it", "say it", "put it", "write that", "make that", "turn it", "napis to",
                                "prepis to", "udelej to"]
    /// Words that name nothing in a source, beside `WordRules.questionWords`.
    public static let plain: Set<String> = [
        "whose", "standup", "report", "recap", "took", "take", "takes", "taken", "timelog", "vykaz", "link", "url", "address", "odkaz", "adresa", "adresu", "else", "jeste",
        "den", "dny", "dnech", "days", "dodelat", "kym", "komu", "psal", "psala", "messaged", "texted", "chatted", "dopisoval",
        "celkem", "summary", "summarize", "summarise", "overview", "day", "week", "month",
        "finish", "finished", "activity", "activities", "tasks", "task", "everything", "anything", "something", "nothing",
        "list", "points", "front", "top", "history", "captures", "capture", "screen", "computer", "mac", "today",
        "yesterday", "morning", "afternoon", "evening", "night", "noon", "midnight", "doing", "did", "long", "time",
        "times", "again", "one", "ones", "detail", "details", "make", "give", "create", "monday", "tuesday", "wednesday",
        "thursday", "friday", "saturday", "sunday", "happened", "happen", "later", "earlier", "before", "after", "right",
        "then", "next", "previous", "number", "numbers", "title", "titles", "file", "files", "page", "pages", "about", "first", "second", "third", "know", "add", "also", "past", "tense", "only", "just",
        "please", "thanks", "exactly", "really", "maybe", "ever", "never", "already", "still", "short", "shorter", "new",
        "old", "good", "bad", "many", "few", "lot", "all", "each", "every", "both", "same", "other", "another", "between",
        "around", "kind", "type", "sort", "name", "called", "sent", "come", "comes", "came", "go", "went", "gone", "get",
        "got", "need", "want", "wanted", "should", "must", "might", "ones", "prace", "praci", "pracoval", "pracovala",
        "dnesek", "dneska", "vcera", "tyden", "tydnu", "mesic", "dlouho", "cem", "jakem", "jakou", "jakych", "kterem",
        "otevrel", "udelej", "udelat", "jen", "jeste", "taky", "take", "vsechno", "neco", "nic", "potom", "predtim",
        "prosim", "dik", "diky", "shrn", "tri", "rano", "odpoledne", "vecer", "dopoledne", "poledne", "minuly", "tento",
        "cas", "casu", "bod", "slack's", "now", "exact", "text", "texts", "program", "programs", "window", "windows", "wording",
        "nejdyl", "trvalo", "sure", "true", "jisty", "jista", "pravda", "dnesek", "vcerejsek", "zneni", "nazev", "nadpis",
    ]
    /// Applications that people ask for by name although the app may never have seen them.
    public static let wellKnown = [
        "Slack", "Teams", "Zoom", "Discord", "Outlook", "Mail", "Notion", "Figma", "Xcode", "Spotify", "WhatsApp",
        "Telegram", "Messages", "Signal", "Word", "Excel", "Safari", "Chrome", "Firefox",
    ]

    public static func folded(_ text: String) -> [String] {
        WordRules.fold(text).split { !$0.isLetter && !$0.isNumber }.map(String.init)
    }

    /// Times in words that a parser of times does not know, as a clock writes them.
    public static func withClock(_ text: String) -> String {
        var text = text
        for (meal, part) in [("before lunch", "morning"), ("after lunch", "afternoon"), ("před obědem", "dopoledne"), ("po obědě", "odpoledne")] {
            for day in ["yesterday", "today", "včera", "dnes"] {
                for order in ["\(day),? \(meal)", "\(meal) \(day)"] {
                    text = text.replacingOccurrences(of: "\\b\(order)\\b", with: "\(day) \(part)", options: [.regularExpression, .caseInsensitive])
                }
            }
            text = text.replacingOccurrences(of: meal, with: part, options: .caseInsensitive)
        }
        for (word, clock) in [("noon", "12:00"), ("midnight", "00:00"), ("v poledne", "12:00"), ("o půlnoci", "00:00")] {
            text = text.replacingOccurrences(of: "\\b\(word)\\b", with: clock, options: [.regularExpression, .caseInsensitive])
        }
        let pattern = #/(?i)\b(\d{1,2})\s*(am|pm|in the morning|in the afternoon|in the evening|ráno|odpoledne|večer)\b/#
        while let match = text.firstMatch(of: pattern), var hour = Int(match.output.1), hour <= 24 {
            let isLate = ["pm", "in the afternoon", "in the evening", "odpoledne", "večer"]
                .contains(match.output.2.lowercased())
            if isLate, hour < 12 { hour += 12 }
            text.replaceSubrange(match.range, with: String(format: "%02d:00", hour))
        }
        return text
    }
}

// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/CommandWords.swift at 2027-01-02T04:23:51+01:00 at commit hash 98f14ab4d0a53c2a19aec46306f71bba7b2bde17
import GenesisKitAIBorder
import Foundation

/// Whether words would be read as a request to do something. For a question that the app writes by itself, which
/// holds words from outside.
public func readsAsRequest(_ text: String) -> Bool { !CommandWords.readAll(text, known: nil).isEmpty }

/// What a person asks a chat to do, read from their own words in English or Czech. It reads only a request: a question
/// about the past, such as "which page did I open?", is never one.
public struct CommandWords: Equatable, Sendable {
    public enum Kind: Equatable, Sendable { case pull, issue, other }

    /// The id of the command.
    public var command: String
    /// The application to open it in, or to start, folded as typed: "brave", "cursor".
    public var app: String?
    /// "In the default browser": the one that macOS opens pages with.
    public var wantsStandardBrowser = false
    /// "The second one", "the first and the third", "1 and 3", counted from one.
    public var ordinals: [Int] = []
    public var ordinal: Int? { ordinals.first }
    /// They were typed as numbers, so the numbers that the rows show come before their places.
    public var isByNumber = false
    /// "The last one", "poslední".
    public var isNewest = false
    /// "#208", "PR 208".
    public var pullNumber: String?
    /// "[3]", "source 3".
    public var source: Int?
    public var isAll = false
    /// "Both", "the first three".
    public var count: Int?
    public var isUnstar = false
    public var minutes: Int?
    public var folder: FolderPlace?
    public var pane: SettingsPane?
    public var kind = Kind.other
    /// What is left to search for, as typed.
    public var query = ""
    /// The words name something more than "it" or "the page": it is searched for.
    public var hasContent = false
    /// The words of this request, when the sentence held several.
    public var said = ""
    /// The fields of a mail, an event or a reminder that the words hold.
    public var draft: Draft?
    /// "Copy its address", "star it": a later request of the sentence means what the one before acted on.
    public var refersBack = false

    // MARK: - Several requests

    /// One entry for each request of the sentence, in its order. Empty: no request. A sentence is split only when every
    /// part names a thing of its own. In doubt it stays one request, which acts on less than a wrong split would.
    ///
    /// `known` are the commands of the catalog. A request for another one is no request, so an app without a command never
    /// hears its words, and the same holds for a page that a command does not offer. Nil takes every command, for a check
    /// that must not miss one. `ownNames` are the names of the app itself, folded and in one word.
    public static func readAll(_ text: String, known: [CommandAbout]?, apps: [String] = [], ownNames: Set<String> = [],
                               pending: String? = nil) -> [CommandWords] {
        // The words of a draft can hold "and" and verbs of their own, so it is never split.
        if DraftWords.kind(of: text) == nil, let several = several(text, known: known, apps: apps, ownNames: ownNames, pending: pending) {
            return several
        }
        guard var one = read(text, known: known, apps: apps, ownNames: ownNames, pending: pending) else { return [] }
        one.said = text
        return [one]
    }

    private static func several(_ text: String, known: [CommandAbout]?, apps: [String], ownNames: Set<String>,
                                pending: String?) -> [CommandWords]? {
        let parts = parts(of: text)
        guard parts.count > 1, parts.count <= 12 else { return nil }
        var found: [CommandWords] = []
        var lead = ""
        var earlierTime = false
        var previous: [String] = []
        for (index, part) in parts.enumerated() {
            var words = Token.split(part)
            dropPoliteness(&words)
            let hasTime = words.contains { times.contains($0.word) }
            var whole = part
            if workRequest(words.map(\.word), ownNames: ownNames) != nil {
                lead = ""
            } else if let (_, object) = verb(of: words) {
                // "Open the first" of "open the first and the third" names no thing.
                guard object.contains(where: { !filler.contains($0.word) }) else { return nil }
                var rest = object[...]
                lead = words.filter { word in
                    guard rest.first == word else { return true }
                    rest.removeFirst()
                    return false
                }.map(\.text).joined(separator: " ")
            } else {
                // "The issue from yesterday" at the end can speak of every part before it.
                guard !lead.isEmpty, namesAThing(words, apps: apps, after: previous),
                      !(index == parts.count - 1 && hasTime && !earlierTime) else { return nil }
                whole = lead + " " + part
            }
            guard var one = read(whole, known: known, apps: apps, ownNames: ownNames, pending: index == 0 ? pending : nil) else { return nil }
            one.said = whole
            if index > 0 {
                let said = words.map(\.word)
                if !one.hasContent, one.ordinals.isEmpty, one.pullNumber == nil, one.source == nil {
                    let points = !pointers.isDisjoint(with: said)
                    let isOfTheThing = said.contains { attributes.contains($0) }
                        && said.allSatisfy { attributes.contains($0) || filler.contains($0) || verbs[$0] != nil }
                    let isSameFolder = one.command.hasPrefix("folder.") && found[index - 1].command.hasPrefix("folder.")
                    if one.command.hasPrefix("answer."), points, !said.contains(where: answers.contains) {
                        // "Copy that" after a page means its address. There is nothing to save of one.
                        guard one.command == "answer.copy" else { return nil }
                        one.command = "page.copyAddress"
                    }
                    one.refersBack = !one.command.hasPrefix("answer.") && one.command != "app.open"
                        && (points || isOfTheThing || isSameFolder)
                }
            }
            found.append(one)
            earlierTime = earlierTime || hasTime
            previous = words.map(\.word)
        }
        // A browser at the end speaks of every page before it that names none.
        let opens: Set<String> = ["page.open", "page.openSeveral"]
        if let last = found.last, opens.contains(last.command) {
            for index in found.indices where opens.contains(found[index].command)
                && found[index].app == nil && !found[index].wantsStandardBrowser {
                found[index].app = last.app
                found[index].wantsStandardBrowser = last.wantsStandardBrowser
            }
        }
        // A part can take the command of the part before it, which the app may not have.
        return found.allSatisfy { isKnown($0.command, known) } ? found : nil
    }

    /// The sentence at its commas and at "and", "then", "pak", "potom", and in Czech at "a".
    private static func parts(of text: String) -> [String] {
        let chunks = text.split(whereSeparator: \.isWhitespace).map(String.init)
        let isCzech = chunks.contains { czechVerbs.contains(WordRules.fold($0).trimmingCharacters(in: .punctuationCharacters)) }
        var parts: [String] = []
        var part: [String] = []
        func cut() {
            if !part.isEmpty { parts.append(part.joined(separator: " ")) }
            part = []
        }
        for chunk in chunks {
            let word = WordRules.fold(chunk).trimmingCharacters(in: .punctuationCharacters)
            // Czech puts a comma before "kde" and "co", which begin no request.
            if ["kde", "co", "ktery", "ktera", "ktere", "where", "which"].contains(word), part.isEmpty, let last = parts.popLast() {
                part = [last]
            }
            if ["and", "then", "pak", "potom"].contains(word) || word == "a" && isCzech {
                cut()
            } else if chunk.hasSuffix(",") || chunk.hasSuffix(";") {
                part.append(String(chunk.dropLast()))
                cut()
            } else {
                part.append(chunk)
            }
        }
        cut()
        return parts
    }

    /// Whether a part without a verb of its own names a thing: "the PR", "složku Lanterna", "Mail".
    private static func namesAThing(_ words: [Token], apps: [String], after previous: [String]) -> Bool {
        let flat = words.map(\.word)
        let name = flat.filter { !["the", "app", "application", "aplikaci", "my"].contains($0) }.joined(separator: " ")
        let isApp = (apps + LookWords.wellKnown).contains { app in
            let folded = WordRules.fold(app)
            return folded == name || name.count > 3 && folded.split(separator: " ").first.map(String.init) == name
        }
        // "The PR about Slack and Teams" speaks of one page.
        if isApp { return !previous.contains { ["about", "on", "with", "for", "regarding", "o", "ohledne"].contains($0) } }
        guard flat.count >= 2, let first = flat.first else { return false }
        if ["pr", "issue", "mr"].contains(first), flat[1].first.map({ $0.isNumber || $0 == "#" }) == true { return true }
        if czechKinds.contains(first) { return true }
        // "Issue v Brave" names no page with a word before it.
        if ["pr", "issue", "mr"].contains(first), flat.count >= 3, ["in", "v", "ve"].contains(flat[1]), browsers[flat[2]] != nil {
            return true
        }
        guard determiners.contains(first), let noun = flat.lastIndex(where: { kinds.contains($0) }) else { return false }
        // "The folder structure" is no folder.
        guard noun + 1 < flat.count else { return true }
        let next = flat[noun + 1]
        return ["from", "in", "of", "about", "for", "with", "on", "to", "number"].contains(next) || times.contains(next)
            || next.first.map { $0.isNumber || $0 == "#" } == true || isFileName(next)
    }

    private static let czechVerbs: Set<String> = [
        "otevri", "otevrit", "otevrete", "otevres", "zkopiruj", "zkopirovat", "okopiruj", "kopiruj", "ukaz", "zobraz",
        "najdi", "uloz", "ulozit", "spust", "spustit", "pust", "pozastav", "pozastavit", "exportuj", "pokracuj",
    ]
    private static let determiners: Set<String> = ["the", "a", "an", "my", "that", "this", "its", "it", "ten", "tu", "to", "ta"]
    private static let czechKinds: Set<String> = [
        "stranku", "stranky", "odkaz", "adresu", "slozku", "adresar", "soubor", "projekt", "terminal", "vetev", "osu",
        "odpoved", "nahravani", "editor", "pr",
    ]
    private static let kinds: Set<String> = czechKinds.union([
        "page", "pages", "link", "links", "prs", "mr", "issue", "issues", "request", "requests", "folder", "directory",
        "project", "file", "terminal", "branch", "timeline", "answer", "recording", "adresa", "terminalu", "editoru",
    ])
    /// Words that alone say which of several, and name none.
    private static let filler: Set<String> = [
        "the", "a", "an", "my", "one", "ones", "all", "both", "of", "first", "second", "third", "fourth", "fifth", "last",
        "latest", "newest", "1st", "2nd", "3rd", "4th", "5th", "prvni", "druhy", "druhou", "treti", "posledni", "ten", "tu",
    ]
    private static let pointers: Set<String> = ["it", "its", "that", "them", "their", "jeho", "ho", "jejich"]
    /// What a thing that was just acted on has.
    private static let attributes: Set<String> = [
        "link", "links", "url", "address", "addresses", "title", "text", "branch", "odkaz", "adresu", "vetev",
    ]
    private static let answers: Set<String> = ["answer", "reply", "response", "summary", "standup", "odpoved"]
    private static let times: Set<String> = [
        "yesterday", "today", "tonight", "week", "month", "morning", "afternoon", "monday", "tuesday", "wednesday",
        "thursday", "friday", "saturday", "sunday", "vcera", "dnes", "tyden", "mesic",
    ]

    // MARK: - Reading

    /// `apps` are the names of the applications that the app knows. `pending` is the command that the last answer asked about, so
    /// that "the second one" alone picks it.
    public static func read(_ text: String, known: [CommandAbout]?, apps: [String] = [], ownNames: Set<String> = [],
                            pending: String? = nil) -> CommandWords? {
        guard let found = understood(text, known: known, apps: apps, ownNames: ownNames, pending: pending),
              isKnown(found.command, known) else { return nil }
        return found
    }

    private static func isKnown(_ command: String, _ known: [CommandAbout]?) -> Bool {
        known?.contains { $0.id == command } ?? true
    }

    /// The pages of System Settings that words can name: those that the command of the app offers, each by its words.
    private static func pages(_ known: [CommandAbout]?) -> [(String, SettingsPane)] {
        guard case .choice(_, let choices) = known?.first(where: { $0.id == "mac.settings" })?.takes else {
            return SettingsPane.words
        }
        return choices.flatMap { choice -> [(String, SettingsPane)] in
            guard let pane = SettingsPane(rawValue: choice.id) else { return [] }
            return choice.words?.map { ($0, pane) } ?? SettingsPane.words.filter { $0.1 == pane }
        }
    }

    private static func understood(_ text: String, known: [CommandAbout]?, apps: [String], ownNames: Set<String>,
                                   pending: String?) -> CommandWords? {
        if let draft = DraftWords.read(text) {
            var found = CommandWords(command: draft.kind.command)
            found.draft = draft
            found.query = text
            return found
        }
        var words = Token.split(text)
        guard !words.isEmpty, words.count <= 30 else { return nil }
        let asksAbility = words.first.map { ["can", "could", "muzes", "umis"].contains($0.word) } == true
        Self.dropPoliteness(&words)
        if let found = Self.macRequest(words, text: text, known: known, ownNames: ownNames) { return found }
        if let command = Self.workRequest(words.map(\.word), ownNames: ownNames) {
            var found = CommandWords(command: command, query: text)
            if command == "focus.start" {
                found.minutes = Self.minutes(text)
                found.query = Self.focusLabel(words)
            }
            return found
        }
        guard var (verb, object) = Self.verb(of: words) else {
            return pending.flatMap { pick(words, of: $0) }
        }
        var found = CommandWords(command: "")
        let typedVerb = words.first { Self.verbs[$0.word] != nil }?.word ?? ""
        // "Go to the pull request" opens it. "Star Wars" stars nothing.
        if typedVerb == "go", words.contains(where: { $0.word == "to" }), !object.contains(where: { $0.word == "timeline" }) {
            verb = .open
        }
        if verb == .star || verb == .unstar, let first = object.first?.word,
           !["it", "this", "that", "the", "them", "these", "those", "my", "a", "ho", "ji", "to", "ten", "tu", "tuto", "tenhle"].contains(first),
           !(pending != nil) { return nil }
        let named = Set(object.map(\.word))
        // What the chat cannot make or reach: a new tab, the settings, the recording being started.
        if verb == .open, named.contains("recording") || named.contains("nahravani")
            || named.contains("new") && !named.isDisjoint(with: ["tab", "window"]) && named.isDisjoint(with: ["it", "that", "this"])
            || !named.isEmpty && named.isSubset(of: ownNames.union(["the", "my", "timeline", "settings", "preferences"])) { return nil }
        // "Open source", "open questions": no request.
        if verb == .open, let first = object.first(where: { !["the", "a", "an", "some"].contains($0.word) })?.word,
           ["source", "questions", "question", "points", "items", "ended", "door", "ai"].contains(first) { return nil }
        let isTimeline = object.contains { ["timeline", "ose", "osu", "osy"].contains($0.word) }
        if verb == .show || verb == .reveal, !isTimeline, !object.contains(where: { $0.word == "finder" }) { return nil }
        if verb == .find, !isTimeline { return nil }
        let target = Self.takePlace(&object, into: &found)
        found.takeRows(&object)
        found.takeAmount(&object)
        found.takeNumbers(&object)
        let nouns = Set(object.indices.filter { !Token.isTitle(at: $0, in: object) }.map { object[$0].word })
        if !nouns.isDisjoint(with: ["pr", "prs", "mr", "mrs"]) || nouns.contains("pull") && !nouns.isDisjoint(with: ["request", "requests"])
            || nouns.contains("merge") && !nouns.isDisjoint(with: ["request", "requests"]) {
            found.kind = .pull
        } else if !nouns.isDisjoint(with: ["issue", "issues"]) {
            found.kind = .issue
        }
        // Asked whether it can: "can you open pages?" names nothing to open.
        let generic: Set<String> = ["pages", "links", "things", "stuff", "apps", "applications", "websites", "files", "folders",
                                    "anything", "something", "that", "it", "too", "also", "for", "me"]
        if asksAbility, text.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("?"), found.app == nil,
           object.allSatisfy({ generic.contains($0.word) }), !object.contains(where: { ["it", "that"].contains($0.word) }) {
            return nil
        }
        found.hasContent = object.contains { !Self.empty.contains($0.word) }
        found.query = object.map(\.text).joined(separator: " ")
        switch verb {
        case .open, .show, .reveal, .find:
            if isTimeline {
                found.command = "moment.show"
            } else if let command = found.opening(object, nouns: nouns, place: target, apps: apps) {
                found.command = command
            } else {
                return nil
            }
        case .copy:
            guard let command = found.copying(nouns) else { return nil }
            found.command = command
        case .save:
            let allowed: Set<String> = ["it", "that", "this", "answer", "file", "markdown", "as", "a", "to", "my", "the", "your",
                                        "summary", "response", "reply", "table", "list", "standup", "one", "last", "md",
                                        "jako", "soubor", "to", "odpoved", "do", "souboru", "tu", "ji", "ho"]
            guard nouns.isSubset(of: allowed) else { return nil }
            found.command = "answer.save"
        case .star, .unstar:
            found.command = "moment.star"
            found.isUnstar = verb == .unstar
        case .pause:
            let allowed: Set<String> = ["the", "recording", "record", "screen", "capture", "for", "it", "my", "now", "nahravani",
                                        "na", "please", "minutes", "minute", "min", "hour", "hours", "h", "minut",
                                        "minuty", "minutu", "hodinu", "hodiny", "hodin", "pul", "half", "an", "a", "one", "until",
                                        "i", "turn", "on", "again"]
            guard nouns.allSatisfy({ allowed.contains($0) || ownNames.contains($0) || Double($0.replacing(",", with: ".")) != nil }) else { return nil }
            found.command = "recording.pause"
            found.minutes = Self.minutes(text)
        }
        // "Start", "launch" and "spusť" are only said of an application.
        if ["start", "launch", "spust", "spustit"].contains(typedVerb), found.command != "app.open" { return nil }
        return found
    }

    // MARK: - The Mac

    /// A shortcut, a note, a page of System Settings and a folder of the Mac. None of them is about the history.
    private static func macRequest(_ words: [Token], text: String, known: [CommandAbout]?, ownNames: Set<String>) -> CommandWords? {
        let flat = words.map(\.word)
        let said = flat.joined(separator: " ")
        let shortcutName = text.firstMatch(
            of: /(?i)\b(?:run|spust|spusť)\s+(?:(?:the|my)\s+)?(?:shortcut|zkratku)\s+(.+)$/)?.output.1
            ?? text.firstMatch(of: /(?i)^\W*(?:\w+\s+){0,3}?run\s+(?:(?:the|my)\s+)?(.+?)\s+shortcut[.!?]*$/)?.output.1
        if let shortcutName, flat.first.map({ ["run", "spust"].contains($0) }) == true {
            var found = CommandWords(command: "mac.shortcut")
            found.query = shortcutName.trimmingCharacters(in: CharacterSet(charactersIn: " .!?\"“”'‘’"))
            return found.query.isEmpty ? nil : found
        }
        if said.wholeMatch(of: /(?:take|make|write|jot down|udelej)(?: me)? (?:a |si )?(?:new )?(?:note|poznamku)(?: of (?:that|this|it))?/) != nil
            || said.wholeMatch(of: /(?:save|write|put) (?:that|this|it|the answer|your answer) (?:as|into|in|to) (?:a )?(?:new )?note/) != nil
            || said == "note that down" {
            return CommandWords(command: "mac.note")
        }
        let verbs: Set<String> = ["open", "show", "otevri", "zobraz", "ukaz", "go", "take"]
        guard let first = flat.first, verbs.contains(first) else { return nil }
        let rest = Array(flat.dropFirst()).filter { !["the", "my", "a", "to", "me", "up"].contains($0) }
        let settings: Set<String> = ["settings", "preferences", "nastaveni"]
        if rest.contains(where: settings.contains), !rest.contains(where: ownNames.contains) {
            let named = " " + rest.filter { !settings.contains($0) }.joined(separator: " ").replacing("-", with: " ") + " "
            guard let pane = pages(known).filter({ named.contains(" \($0.0) ") }).max(by: { $0.0.count < $1.0.count })?.1
            else { return nil }
            var found = CommandWords(command: "mac.settings")
            found.pane = pane
            return found
        }
        let places: [String: FolderPlace] = [
            "downloads": .downloads, "download": .downloads, "stazene": .downloads, "documents": .documents,
            "dokumenty": .documents, "desktop": .desktop, "plochu": .desktop, "plocha": .desktop, "home": .home,
        ]
        let folderWords: Set<String> = ["folder", "directory", "slozku", "adresar"]
        let filler = folderWords.union(["in", "finder", "files", "slozka"])
        let named = rest.compactMap { places[$0] }
        guard Set(named).count == 1, rest.allSatisfy({ places[$0] != nil || filler.contains($0) }),
              flat.contains("my") || rest.contains(where: { folderWords.contains($0) || $0 == "finder" })
                || [.downloads, .desktop].contains(named[0]) else { return nil }
        var found = CommandWords(command: "mac.folder")
        found.folder = named[0]
        return found
    }

    /// "Continue with Lanterna", "time sheet for this week", "focus for 25 minutes": requests that start with no verb
    /// of the others.
    private static func workRequest(_ words: [String], ownNames: Set<String>) -> String? {
        if let command = focusRequest(words, ownNames: ownNames) { return command }
        if isSheet(words) { return "sheet.save" }
        return isReopen(words) ? "work.reopen" : nil
    }

    private static let focusNouns: Set<String> = ["focus", "focusing", "soustred", "soustredit", "soustredeni"]

    /// "Focus on the review" alone can ask for an answer about one thing, so without "start" it needs a time.
    private static func focusRequest(_ words: [String], ownNames: Set<String>) -> String? {
        guard let first = words.first else { return nil }
        if ["stop", "end", "cancel", "finish", "zastav", "ukonci", "konec"].contains(first) {
            let rest = words.dropFirst()
            let extra = ownNames.union(["the", "my", "a", "this", "session", "mode", "now", "se"])
            return rest.contains(where: focusNouns.contains) && rest.allSatisfy { focusNouns.contains($0) || extra.contains($0) }
                ? "focus.stop" : nil
        }
        let isStarted = ["start", "begin", "zacni", "spust"].contains(first)
        let rest = words.dropFirst(isStarted ? 1 : 0).drop { ["a", "the", "my", "new"].contains($0) }
        guard let noun = rest.first, focusNouns.contains(noun) else { return nil }
        return isStarted || minutes(words.joined(separator: " ")) != nil ? "focus.start" : nil
    }

    /// What the focus is for: the words without the request and the time.
    private static func focusLabel(_ words: [Token]) -> String {
        let spoken = words.map(\.text).joined(separator: " ")
        let time = /(?i)\b(?:(?:for|na|po)\s+)?(?:half an hour|p[uů]l hodiny|(?:an?|one|\d+(?:[.,]\d)?)\s*(?:hours?|hodin\p{L}*|h|minutes?|minut\p{L}*|min))\b/
        var rest = spoken.replacing(time, with: " ").split(whereSeparator: \.isWhitespace)[...]
        let lead = focusNouns.union(["start", "begin", "zacni", "spust", "a", "the", "my", "new", "on", "se", "na", "for",
                                     "session", "mode"])
        while let word = rest.first, lead.contains(WordRules.fold(String(word))) { rest = rest.dropFirst() }
        while let word = rest.last, ["for", "na", "on"].contains(WordRules.fold(String(word))) { rest = rest.dropLast() }
        return String(rest.joined(separator: " ").prefix(80))
    }

    private static func isSheet(_ words: [String]) -> Bool {
        // "How many hours did I spend on Lanterna", "kolik hodin jsem pracoval"
        if words.starts(with: ["how", "many", "hours"]) || words.starts(with: ["kolik", "hodin"]) {
            return words.contains { ["spend", "spent", "work", "worked", "working", "stravil", "stravila", "pracoval",
                                     "pracovala", "delal", "delala"].contains($0) }
        }
        let lead: Set<String> = ["make", "create", "show", "give", "me", "generate", "export", "save", "get", "print",
                                 "write", "prepare", "a", "an", "the", "my", "udelej", "vytvor", "ukaz", "mi", "priprav",
                                 "vygeneruj", "dej"]
        var rest = ArraySlice(words.drop { lead.contains($0) })
        if rest.starts(with: ["time", "sheet"]) { rest = rest.dropFirst(2) }
        else if rest.first == "timesheet" { rest = rest.dropFirst() }
        else if rest.starts(with: ["vykaz"]) { rest = rest.dropFirst() }
        else { return false }
        // "Time sheet app is broken" is no request.
        return rest.first.map {
            ["for", "of", "on", "from", "last", "this", "today", "yesterday", "za", "prace", "v", "ve", "na", "dnes",
             "vcera", "tento", "minuly"].contains($0)
        } ?? true
    }

    private static func isReopen(_ words: [String]) -> Bool {
        guard let first = words.first else { return false }
        func holds(_ phrase: [String]) -> Bool {
            words.indices.contains { words[$0...].starts(with: phrase) }
        }
        if ["continue", "pokracuj", "navaz"].contains(first) {
            if holds(["where", "i", "was"]) || holds(["where", "i", "left", "off"]) || holds(["where", "we", "left", "off"])
                || holds(["where", "i", "stopped"]) || holds(["kde", "jsem", "skoncil"]) || holds(["kde", "jsem", "skoncila"])
                || holds(["my", "work"]) || holds(["working", "on"]) { return true }
            // "Continue with Lanterna" names one thing. "Continue with your list" goes on with the talk.
            let rest = words.dropFirst()
            guard ["with", "on", "s", "se", "na"].contains(rest.first ?? "") else { return false }
            let named = rest.dropFirst().filter { !["yesterday", "today", "vcera", "dnes", "project", "projekt"].contains($0) }
            let talk: Set<String> = ["that", "this", "it", "the", "your", "my", "a", "an", "answer", "list", "text",
                                     "story", "explanation", "more", "me", "them", "those", "tim", "tom"]
            return (1...2).contains(named.count) && named.allSatisfy { !talk.contains($0) }
        }
        // "Pick up where I left off."
        if words.starts(with: ["pick", "up", "where"]) { return holds(["i", "left", "off"]) || holds(["i", "was"]) }
        guard ["open", "reopen", "restore", "otevri", "otevrit", "obnov"].contains(first) else { return false }
        // A page, a link or a pull request is one thing, which the other commands open.
        guard !words.contains(where: { ["page", "pages", "link", "links", "pr", "prs", "tab", "tabs", "file", "stranku",
                                        "odkaz", "soubor"].contains($0) }) else { return false }
        if holds(["what", "i", "had", "open"]) || holds(["what", "i", "was", "working", "on"])
            || holds(["what", "i", "worked", "on"]) || holds(["my", "work"]) || holds(["i", "had", "open"]) { return true }
        if holds(["co", "jsem"]), words.contains(where: { ["mel", "mela"].contains($0) }),
           words.contains(where: { $0.hasPrefix("otevren") }) { return true }
        return words.indices.contains { words[$0] == "everything"
            && ["from", "for", "on", "about"].contains($0 + 1 < words.count ? words[$0 + 1] : "") }
    }

    /// "The second one", "#208", "the last one": a pick from what was just asked about.
    private static func pick(_ words: [Token], of command: String) -> CommandWords? {
        var found = CommandWords(command: command)
        var rest = words
        found.takeRows(&rest)
        found.takeAmount(&rest)
        found.takeNumbers(&rest)
        guard found.ordinal != nil || found.isNewest || found.pullNumber != nil || found.source != nil || found.isAll,
              rest.allSatisfy({ empty.contains($0.word) }) else { return nil }
        return found
    }

    /// Words that name nothing on a screen.
    private static let empty: Set<String> = [
        "the", "a", "an", "my", "that", "this", "it", "them", "those", "these", "one", "ones", "of", "up", "again", "please",
        "pls", "me", "mi", "ten", "tu", "to", "ta", "ty", "ho", "ji", "je", "znovu", "znova", "link", "links", "url", "address",
        "page", "pages", "pr", "prs", "mr", "mrs", "pull", "request", "requests", "merge", "issue", "issues", "tab", "tabs",
        "site", "sites", "website", "websites", "path", "cestu", "odkaz", "adresu", "adresa", "stranku", "stranky", "app", "new", "back",
        "answer", "odpoved", "tam", "jej", "jeho", "their", "jejich", "sem", "text", "as", "with", "its", "title", "markdown", "project", "folder",
        "directory", "file", "slozku", "adresar", "soubor", "projekt", "terminal", "window", "editor", "branch", "vetev",
        "moment", "capture", "captures", "screenshot", "in", "on", "for", "number", "cislo", "them", "out", "and", "also", "plus",
        "taky",
    ]

    /// Words that say what is done with a page and when. They do not stand on it.
    public static let idle: Set<String> = [
        "from", "made", "make", "created", "reviewed", "merged", "closed", "worked", "about", "of", "had", "was", "with",
        "opened", "looked", "saw", "seen", "read", "watched", "visited", "open", "folder", "directory", "terminal", "editor",
        "project", "file", "branch", "page", "pages", "link", "links", "address", "url", "tab", "tabs", "site", "website",
        "stranku", "stranky", "slozku", "adresar", "soubor", "projekt", "odkaz", "last", "week", "today", "yesterday", "did",
    ]

    /// Whether a title is exactly the words: all of them, or all without what names nothing around them, such as "the"
    /// before and "page" after.
    func isExactly(_ title: String) -> Bool {
        let all = Token.split(query).map(\.word)
        var bare = all[...]
        while let first = bare.first, Self.empty.contains(first) { bare = bare.dropFirst() }
        while let last = bare.last, Self.empty.contains(last) { bare = bare.dropLast() }
        let named = Token.split(title).map(\.word)
        return !named.isEmpty && (named == all || named == Array(bare))
    }

    /// The words that can stand on the page that is meant, folded.
    public var content: [String] {
        Token.split(query).map(\.word).filter { $0.count > 2 && !Self.empty.contains($0) && !Self.idle.contains($0) }
    }

    // MARK: - The verb

    private enum Verb: Equatable { case open, show, reveal, find, copy, save, star, unstar, pause }

    private static let verbs: [String: Verb] = [
        "open": .open, "reopen": .open, "launch": .open, "visit": .open, "start": .open, "otevri": .open, "otevrit": .open,
        "otevrete": .open, "otevres": .open, "spust": .open, "spustit": .open, "pust": .open,
        "show": .show, "ukaz": .show, "zobraz": .show, "jump": .show, "go": .show, "take": .show,
        "reveal": .reveal, "find": .find, "najdi": .find,
        "copy": .copy, "zkopiruj": .copy, "zkopirovat": .copy, "okopiruj": .copy, "kopiruj": .copy,
        "save": .save, "export": .save, "uloz": .save, "ulozit": .save, "exportuj": .save,
        "star": .star, "unstar": .unstar, "bookmark": .star,
        "pause": .pause, "pozastav": .pause, "pozastavit": .pause,
    ]

    private static func dropPoliteness(_ words: inout [Token]) {
        let phrases = [
            "i would like you to", "i would like to", "id like you to", "id like to", "i want you to", "i want to",
            "i need you to", "i need to", "can you", "could you", "would you", "will you", "please", "pls", "plz", "kindly",
            "hey", "hi", "ok", "okay", "now", "then", "so", "and", "also", "just", "lets", "go ahead", "prosim", "tak", "muzes",
            "mohl bys", "mohla bys", "muzete", "chci", "chtel bych", "chtela bych", "potrebuju", "pojd", "a",
        ].map { $0.split(separator: " ").map(String.init) }
        var again = true
        while again {
            again = false
            for phrase in phrases where words.count > phrase.count && words.prefix(phrase.count).map(\.word) == phrase {
                words.removeFirst(phrase.count)
                again = true
                break
            }
        }
    }

    /// The verb and the words after it. Czech puts pronouns before it, and sometimes the verb last.
    private static func verb(of words: [Token]) -> (Verb, [Token])? {
        let pronouns: Set<String> = ["mi", "me", "ho", "ji", "to", "ten", "ta", "je", "tam", "tu", "prosim", "jej", "nam"]
        // Also "stop recording", "turn off recording", "add a star".
        let flat = words.map(\.word)
        if flat.count >= 2, flat[0] == "stop" || flat[0] == "zastav" || flat.prefix(2) == ["turn", "off"] {
            let rest = Array(words.dropFirst(flat[0] == "turn" ? 2 : 1))
            guard rest.contains(where: { ["recording", "nahravani", "capture"].contains($0.word) }) else { return nil }
            return (.pause, rest)
        }
        for (phrase, verb) in [(["add", "a", "star"], Verb.star), (["add", "star"], .star), (["remove", "the", "star"], .unstar),
                               (["pridej", "hvezdicku"], .star), (["oznac", "hvezdickou"], .star), (["odeber", "hvezdicku"], .unstar),
                               (["pull", "up"], .open), (["bring", "up"], .open), (["fire", "up"], .open)]
        where flat.starts(with: phrase) {
            return (verb, Array(words.dropFirst(phrase.count)))
        }
        for index in words.indices.prefix(4) {
            if let verb = verbs[flat[index]], flat[..<index].allSatisfy(pronouns.contains) {
                var rest = Array(words[..<index]) + Array(words[(index + 1)...])
                if flat[index] == "take" || flat[index] == "go" { rest.removeAll { ["me", "to"].contains($0.word) } }
                return (verb, rest)
            }
        }
        // "Ten poslední PR mi otevři."
        if let last = flat.last, words.count <= 6, ["otevri", "otevrit", "zkopiruj", "uloz", "pozastav"].contains(last), let verb = verbs[last] {
            return (verb, Array(words.dropLast()))
        }
        return nil
    }

    // MARK: - Where

    enum Place: Equatable { case terminal, editor, finder, markdown, hub }

    private static let browsers: [String: String] = [
        "brave": "brave", "bravu": "brave", "safari": "safari", "chrome": "chrome", "chromu": "chrome", "firefox": "firefox",
        "firefoxu": "firefox", "arc": "arc", "edge": "edge", "dia": "dia", "orion": "orion", "vivaldi": "vivaldi",
        "opera": "opera", "comet": "comet",
    ]
    private static let editors: [String: String] = [
        "cursor": "cursor", "cursoru": "cursor", "vscode": "code", "code": "code", "xcode": "xcode", "zed": "zed",
        "intellij": "intellij", "webstorm": "webstorm",
    ]
    private static let terminals: Set<String> = ["terminal", "terminalu", "terminale", "ghostty", "iterm", "iterm2", "cmux", "warp", "kitty"]
    private static let places: Set<String> = ["in", "with", "using", "v", "ve", "pres", "do", "into", "on"]

    /// Takes "in Brave", "v prohlížeči", "in a terminal" out of the words.
    private static func takePlace(_ words: inout [Token], into found: inout CommandWords) -> Place? {
        var place: Place?
        var index = 0
        while index < words.count {
            guard places.contains(words[index].word) else { index += 1; continue }
            var next = index + 1
            while next < words.count, ["the", "a", "an", "my", "new", "default", "vychozim", "vychozi"].contains(words[next].word) { next += 1 }
            guard next < words.count else { break }
            let isStandard = words[(index + 1)..<next].contains { ["default", "vychozim", "vychozi"].contains($0.word) }
            let name = words[next].word
            var end = next + 1
            if let browser = browsers[name] {
                found.app = browser
                if end < words.count, words[end].word == "browser" { end += 1 }
            } else if name == "google", end < words.count, words[end].word == "chrome" {
                found.app = "chrome"
                end += 1
            } else if name == "microsoft", end < words.count, words[end].word == "edge" {
                found.app = "edge"
                end += 1
            } else if ["browser", "browseru", "prohlizeci", "prohlizec"].contains(name) {
                if isStandard { found.wantsStandardBrowser = true }
            } else if name == "vs" || name == "visual" {
                while end < words.count, ["code", "studio"].contains(words[end].word) { end += 1 }
                found.app = "code"
                place = .editor
            } else if let editor = editors[name] {
                found.app = editor
                place = .editor
            } else if ["editor", "editoru", "ide"].contains(name) {
                place = .editor
            } else if terminals.contains(name) {
                place = .terminal
            } else if name == "finder" || name == "finderu" {
                place = .finder
            } else if name == "genesismd" || name == "genesis" && end < words.count && ["markdown", "md"].contains(words[end].word) {
                if name == "genesis" { end += 1 }
                place = .markdown
            } else if ["genesistools", "genesis", "hub"].contains(name) {
                while end < words.count, ["tools", "hub", "app"].contains(words[end].word) { end += 1 }
                place = .hub
            } else {
                index += 1
                continue
            }
            words.removeSubrange(index..<end)
        }
        return place
    }

    // MARK: - How many, and which

    private mutating func takeAmount(_ words: inout [Token]) {
        let names: [String: Int] = [
            "first": 1, "1st": 1, "prvni": 1, "second": 2, "2nd": 2, "druhy": 2, "druhou": 2, "druha": 2, "druhe": 2,
            "third": 3, "3rd": 3, "treti": 3, "fourth": 4, "4th": 4, "ctvrty": 4, "ctvrtou": 4, "fifth": 5, "5th": 5, "paty": 5,
        ]
        let counts: [String: Int] = ["two": 2, "three": 3, "four": 4, "five": 5, "dva": 2, "tri": 3, "ctyri": 4, "pet": 5]
        let flat = words.map(\.word)
        var drop = Set<Int>()
        for (index, word) in flat.enumerated() {
            if ["all", "every", "everything", "vsechny", "vsechno", "vse", "vsechna"].contains(word) {
                isAll = true
                drop.insert(index)
                if index + 1 < flat.count, flat[index + 1] == "of" { drop.insert(index + 1) }
            } else if ["both", "oba", "obe"].contains(word) {
                count = 2
                drop.insert(index)
            } else if ["first", "top", "last", "latest", "newest", "prvni", "posledni"].contains(word), index + 1 < flat.count,
                      let many = counts[flat[index + 1]] ?? Int(flat[index + 1]), many <= 20 {
                count = many
                isNewest = !["first", "top", "prvni"].contains(word)
                drop.formUnion([index, index + 1])
            } else if ["last", "latest", "newest", "posledni", "nejnovejsi", "naposledy", "recent"].contains(word) {
                // "Last week" is a time.
                let next = index + 1 < flat.count ? flat[index + 1] : ""
                if ["week", "month", "year", "night", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
                    "sunday", "tyden", "mesic", "hour", "time"].contains(next) { continue }
                isNewest = true
                drop.insert(index)
                if index > 0, flat[index - 1] == "most" { drop.insert(index - 1) }
            } else if let place = names[word] {
                ordinals.append(place)
                drop.insert(index)
            }
        }
        words = words.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
    }

    /// "2" alone is the second row, and "1 and 3" are two rows. A number beside other words is one of them.
    private mutating func takeRows(_ words: inout [Token]) {
        let joins: Set<String> = ["and", "a", "i", "plus", "&", "also", "taky"]
        let rows = words.compactMap { Int($0.word) }
        guard !rows.isEmpty, rows.allSatisfy((1...999).contains), words.allSatisfy({ Int($0.word) != nil || joins.contains($0.word) })
        else { return }
        ordinals = rows
        isByNumber = true
        words = []
    }

    private mutating func takeNumbers(_ words: inout [Token]) {
        var drop = Set<Int>()
        for (index, token) in words.enumerated() {
            let word = token.word
            if word.hasPrefix("["), word.hasSuffix("]"), let number = Int(word.dropFirst().dropLast()) {
                source = number
                drop.insert(index)
            } else if word == "source" || word == "zdroj", index + 1 < words.count,
                      let number = Int(words[index + 1].word.trimmingCharacters(in: CharacterSet(charactersIn: "[]#"))) {
                source = number
                drop.formUnion([index, index + 1])
            } else if word.hasPrefix("#"), Int(word.dropFirst()) != nil {
                pullNumber = String(word.dropFirst())
                drop.insert(index)
            } else if let small = Int(word), small <= 9, index > 0, ["number", "cislo"].contains(words[index - 1].word),
                      !words.contains(where: { ["pr", "request", "issue", "mr"].contains($0.word) }) {
                // "Number 2" of a list is its second row, not a pull request.
                ordinals.append(small)
                isByNumber = true
                drop.formUnion([index - 1, index])
            } else if Int(word) != nil, index > 0, ["pr", "request", "issue", "number", "mr", "cislo"].contains(words[index - 1].word) {
                pullNumber = word
                drop.insert(index)
                if words[index - 1].word == "number" || words[index - 1].word == "cislo" { drop.insert(index - 1) }
            }
        }
        words = words.enumerated().filter { !drop.contains($0.offset) }.map(\.element)
    }

    public static func minutes(_ text: String) -> Int? {
        let folded = WordRules.fold(text)
        if folded.contains("half an hour") || folded.contains("pul hodin") || folded.contains("half hour") { return 30 }
        // "1.5 hours", "1 h 30 min".
        let hours = folded.firstMatch(of: /(\d{1,4})(?:[.,](\d))?\s*(?:hour\w*|hodin\w*|h\b)/)
        let minutes = folded.firstMatch(of: /(\d{1,4})\s*(?:minut\w*|min\b)/)
        if hours != nil || minutes != nil {
            let long = hours.flatMap { Double("\($0.output.1).\($0.output.2 ?? "0")") } ?? 0
            return min(Int((long * 60).rounded()) + (minutes.flatMap { Int($0.output.1) } ?? 0), 1_440)
        }
        if folded.contains("an hour") || folded.contains("one hour") || folded.contains("hodinu") { return 60 }
        return nil
    }

    // MARK: - Which command

    private mutating func opening(_ object: [Token], nouns: Set<String>, place: Place?, apps: [String]) -> String? {
        if place == .terminal { return "folder.terminal" }
        if place == .markdown { return "genesis.markdown" }
        if place == .hub { return "genesis.hub" }
        if place == .editor {
            let isFile = !nouns.isDisjoint(with: ["file", "soubor"]) || object.contains { Self.isFileName($0.word) }
            return isFile ? "file.editor" : "folder.editor"
        }
        // "Open Mail", "open the Slack app": only the name of an application.
        let name = object.filter { !["the", "app", "application", "aplikaci", "my"].contains($0.word) }.map(\.word)
        if !name.isEmpty, place == nil, app == nil, !isAll, ordinal == nil, !isNewest {
            let typed = name.joined(separator: " ")
            if let recorded = apps.first(where: { WordRules.fold($0) == typed })
                ?? apps.first(where: { WordRules.fold($0).split(separator: " ").first.map(String.init) == typed && typed.count > 3 })
                ?? LookWords.wellKnown.first(where: { WordRules.fold($0) == typed }) {
                app = recorded
                return "app.open"
            }
        }
        if nouns.contains("terminal") || nouns.contains("terminalu") { return "folder.terminal" }
        if place == .finder, !nouns.isDisjoint(with: ["file", "soubor"]) || object.contains(where: { Self.isFileName($0.word) }) {
            return "file.show"
        }
        if place == .finder || !nouns.isDisjoint(with: ["folder", "directory", "slozku", "adresar", "finder"]) { return "folder.show" }
        if !nouns.isDisjoint(with: ["file", "soubor"]) || object.contains(where: { Self.isFileName($0.word) }) { return "file.open" }
        if !nouns.isDisjoint(with: ["project", "projekt", "repository", "repo"]), nouns.isDisjoint(with: ["page", "link"]) {
            return "folder.editor"
        }
        let several = !nouns.isDisjoint(with: ["prs", "pages", "links", "tabs", "sites", "websites", "mrs", "issues"])
            || nouns.contains("requests")
        return isAll || (count ?? 0) > 1 || ordinals.count > 1 || several && ordinal == nil && !isNewest && pullNumber == nil && source == nil
            ? "page.openSeveral" : "page.open"
    }

    private static func isFileName(_ word: String) -> Bool {
        word.firstMatch(of: /^[\w\-\/]+\.(swift|ts|tsx|js|jsx|py|rb|go|rs|java|md|txt|json|yml|yaml|toml|pdf|csv|xlsx|docx|html|css|sh|sql|plist|log)$/) != nil
    }

    private func copying(_ nouns: Set<String>) -> String? {
        if !nouns.isDisjoint(with: ["path", "cestu", "cesta"]) { return "file.copyPath" }
        if !nouns.isDisjoint(with: ["answer", "reply", "response", "odpoved", "summary", "standup"]) { return "answer.copy" }
        if !nouns.isDisjoint(with: ["branch", "vetev"]) { return "branch.copy" }
        if nouns.contains("markdown") || nouns.contains("title") || nouns.contains("nazvem") { return "page.copyLink" }
        if !nouns.isDisjoint(with: ["text", "content", "obsah"]) { return "text.copy" }
        if !nouns.isDisjoint(with: ["link", "links", "url", "urls", "address", "addresses", "odkaz", "odkazy", "adresu", "adresa"]) {
            return "page.copyAddress"
        }
        if nouns.isSubset(of: ["it", "that", "this", "to", "ho", "ji", "the", "all", "my", "your", "last", "one", "clipboard", "do", "schranky"]) {
            return "answer.copy"
        }
        if kind != .other || pullNumber != nil || source != nil || ordinal != nil { return "page.copyAddress" }
        return nil
    }

    /// A word of the person, as typed and folded without accents and punctuation.
    public struct Token: Equatable, Sendable {
        public var text: String
        public var word: String

        public static func split(_ text: String) -> [Token] {
            text.split(whereSeparator: \.isWhitespace).compactMap { part in
                let plain = WordRules.fold(String(part)).replacingOccurrences(of: "'", with: "").replacingOccurrences(of: "’", with: "")
                let word = plain.trimmingCharacters(in: CharacterSet.punctuationCharacters.subtracting(CharacterSet(charactersIn: "#[]")))
                let shown = String(part).trimmingCharacters(in: CharacterSet(charactersIn: "?!.,;:"))
                return word.isEmpty ? nil : Token(text: shown, word: word)
            }
        }

        /// "Mrs. Sommers" is a person. "MRs" and "the last MR" are merge requests.
        static func isTitle(at index: Int, in tokens: [Token]) -> Bool {
            guard LookWords.titles.contains(tokens[index].text), index + 1 < tokens.count else { return false }
            return tokens[index + 1].text.first?.isUppercase == true
        }
    }
}

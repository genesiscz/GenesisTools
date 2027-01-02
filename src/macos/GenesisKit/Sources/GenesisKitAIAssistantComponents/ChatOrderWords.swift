// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatOrderWords.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatOrderWords.swift
//
//  The words of a card. They come from the action itself, so a card says what will happen.
//

import Foundation
import GenesisKitAIBorder

nonisolated public enum ChatOrderWords {
    /// The words of an action of a plug-in's own. The plug-in gives them, see `PluginScreen.words`.
    public struct Own: Sendable, Equatable {
        public var symbol: String
        /// On the button, and on the button after it was done once.
        public var verb: String
        public var again: String
        /// Whether doing it a second time means something.
        public var repeats = true
        /// What became of it. VoiceOver says it too.
        public var past: String
        public var title: String
        /// What it wrote goes along when the steps are copied. The pasteboard is read by other devices.
        public var copiesOutput = false

        public init(symbol: String, verb: String, again: String, repeats: Bool = true, past: String, title: String,
                    copiesOutput: Bool = false) {
            self.symbol = symbol
            self.verb = verb
            self.again = again
            self.repeats = repeats
            self.past = past
            self.title = title
            self.copiesOutput = copiesOutput
        }
    }

    /// The symbol of one thing on a card that holds several kinds.
    public static func symbol(_ action: CommandAction, own: Own? = nil) -> String {
        switch action {
        case .openPage: "globe"
        case .openInEditor: "chevron.left.forwardslash.chevron.right"
        case .openTerminal: "terminal"
        case .showFolder: "folder"
        case .save(_, let name): name.hasSuffix(".csv") ? "tablecells" : "doc.text"
        case .draft(let draft): draft.kind == .mail ? "envelope" : draft.kind == .event ? "calendar" : "checklist"
        case .openFile, .openApp, .copy: "doc"
        case .own: own?.symbol ?? "doc"
        }
    }

    /// The start of a file, a line each. The file itself is saved whole.
    public static func preview(_ text: String, lines: Int = 4) -> [String] {
        let all = text.split(whereSeparator: \.isNewline).map(String.init)
        guard all.count > lines else { return all }
        let rest = all.count - lines + 1
        return all.prefix(lines - 1) + [String(localized: "and \(rest) more lines")]
    }
    /// Text of a source on one line, so that a title cannot draw rows or buttons of its own.
    public static func oneLine(_ words: String) -> String {
        words.split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ")
    }

    public static func verb(_ action: CommandAction, own: Own? = nil) -> String {
        switch action {
        case .openPage, .openTerminal, .openInEditor, .openFile, .openApp: String(localized: "Open")
        case .showFolder: String(localized: "Show")
        case .copy: String(localized: "Copy")
        case .save: String(localized: "Save…")
        case .draft(let draft):
            if draft.kind == .mail { String(localized: "Open Draft") }
            else if draft.kind == .event || draft.start != nil { String(localized: "Open in Calendar") }
            else { String(localized: "Open in Reminders") }
        case .own: own?.verb ?? String(localized: "Open")
        }
    }

    public static func again(_ action: CommandAction, own: Own? = nil) -> String {
        switch action {
        case .openPage, .openTerminal, .openInEditor, .openFile, .openApp, .draft: String(localized: "Open Again")
        case .showFolder: String(localized: "Show Again")
        case .copy: String(localized: "Copy Again")
        case .save: String(localized: "Save Again…")
        case .own: own?.again ?? String(localized: "Open Again")
        }
    }

    /// Whether doing it a second time means something.
    public static func repeats(_ action: CommandAction, own: Own? = nil) -> Bool {
        if case .own = action { own?.repeats ?? true } else { true }
    }

    public static func past(_ action: CommandAction, own: Own? = nil) -> String {
        switch action {
        case .openPage(_, let browser):
            browser.map { String(localized: "Opened in \($0)") } ?? String(localized: "Opened")
        case .openInEditor(_, let editor):
            editor.map { String(localized: "Opened in \($0)") } ?? String(localized: "Opened")
        case .openTerminal: String(localized: "Opened in Terminal")
        case .openFile, .openApp: String(localized: "Opened")
        case .showFolder: String(localized: "Shown in Finder")
        case .copy: String(localized: "Copied")
        case .save: String(localized: "Saved")
        case .draft(let draft):
            if draft.kind == .mail { String(localized: "Opened as a new message") }
            else if draft.kind == .event || draft.start != nil { String(localized: "Opened in Calendar") }
            else { String(localized: "Opened in Reminders") }
        case .own: own?.past ?? String(localized: "Opened")
        }
    }

    /// What the card is about.
    public static func title(of order: ChatOrder, takesSeveral: Bool = false, catalog: CommandCatalog = CommandCatalog([]),
                      own: Own? = nil) -> String {
        let about = catalog.command(order.command)?.about
        guard let first = order.targets.first else { return about?.title ?? "" }
        if let ended = endedHandover(order) { return ended }
        if let own = order.title ?? (order.isChoice ? about?.choiceHead : nil) ?? about?.head { return own }
        let done = order.targets.count { if case .done = $0.state { true } else { false } }
        if case .openPage = first.action, order.targets.count > 1, done > 0 {
            return String(localized: "Opened \(done) of \(order.targets.count) pages")
        }
        if order.isChoice { return takesSeveral ? String(localized: "Which ones?") : String(localized: "Which one?") }
        if order.targets.count > 1 {
            let count = order.targets.count
            return switch first.action {
            case .openPage: pages(order.targets)
            default: String(localized: "\(about?.title ?? "") (\(count))")
            }
        }
        return title(of: first.action, command: about?.title, own: own)
    }

    /// A hand-over that is over asks nothing any more. Nil: it waits or runs, or it is another command.
    private static func endedHandover(_ order: ChatOrder) -> String? {
        guard order.command == HandoverCard.command, let app = order.app else { return nil }
        var sent = false
        for target in order.targets {
            switch target.state {
            case .offered, .running: return nil
            // What was taken back had gone, and its row says so.
            case .done, .undone: sent = true
            default: break
            }
        }
        if order.continues != nil { return sent ? String(localized: "Continued with \(app)") : String(localized: "Not continued with \(app)") }
        return sent ? String(localized: "Sent to \(app)") : String(localized: "Not sent to \(app)")
    }

    /// A browser is named only when all of the pages open in it.
    private static func pages(_ targets: [CommandTarget]) -> String {
        let browsers = targets.map { target -> String? in if case .openPage(_, let browser) = target.action { browser } else { nil } }
        if browsers.contains(nil) { return String(localized: "Open \(targets.count) pages") }
        if Set(browsers).count == 1, let browser = browsers[0] { return String(localized: "Open \(targets.count) pages in \(browser)") }
        return String(localized: "Open \(targets.count) pages where you saw them")
    }

    public static func title(of action: CommandAction, command: String?, own: Own? = nil) -> String {
        switch action {
        case .openPage(_, let browser):
            browser.map { String(localized: "Open in \($0)") } ?? String(localized: "Open the page")
        case .showFolder: String(localized: "Show the folder in Finder")
        case .openTerminal: String(localized: "Open a terminal there")
        case .openInEditor(_, let editor):
            editor.map { String(localized: "Open in \($0)") } ?? String(localized: "Open in the editor")
        case .openFile: String(localized: "Open the file")
        case .openApp(let name): String(localized: "Open \(name)")
        case .copy: command ?? String(localized: "Copy")
        case .save: String(localized: "Save as a file")
        case .draft(let draft):
            switch draft.kind {
            case .mail: String(localized: "New mail")
            case .event: String(localized: "New event")
            case .reminder: String(localized: "New reminder")
            }
        case .own: own?.title ?? command ?? ""
        }
    }

    public static func length(_ minutes: Int) -> String {
        Duration.seconds(minutes * 60).formatted(.units(allowed: [.hours, .minutes], width: .wide))
    }

    public static func grant(_ grant: CommandGrant) -> String {
        switch grant {
        case .once: String(localized: "You allowed it once")
        case .chat: String(localized: "Allowed in this chat")
        case .always: String(localized: "Allowed always")
        }
    }

    /// Such as "Opened in Brave, 14:03".
    public static func receipt(_ action: CommandAction, at time: Date, own: Own? = nil) -> String {
        String(localized: "\(past(action, own: own)), \(time.formatted(date: .omitted, time: .shortened))")
    }

    /// When and where the thing of a target was read, in the words of the app.
    public static func seen(_ target: CommandTarget, words: AssistantWords = .standard, now: Date = Date(),
                            calendar: Calendar = .current) -> String? {
        guard let time = target.seen else { return nil }
        let said = DayText.said(time, calendar, now: now)
        let day = calendar.isDate(time, inSameDayAs: now) ? String(localized: "today at \(said)") : said
        return words.seen(day, target.place.map(oneLine))
    }

    /// The whole detail, with the host of a web address in a stronger tone.
    public static func detail(_ words: String) -> (before: String, host: String, after: String) {
        guard words.hasPrefix("http://") || words.hasPrefix("https://"), let host = URL(string: words)?.host(),
              let range = words.range(of: host) else { return ("", "", words) }
        return (String(words[..<range.lowerBound]), String(words[range]), String(words[range.upperBound...]))
    }

    /// What a press on a card says to VoiceOver.
    public static func announcement(_ target: CommandTarget, own: Own? = nil) -> String? {
        switch target.state {
        case .done: past(target.action, own: own)
        case .failed(let reason): reason
        case .undone: String(localized: "Undone.")
        case .refused: String(localized: "Not done.")
        case .offered, .running: nil
        }
    }
}

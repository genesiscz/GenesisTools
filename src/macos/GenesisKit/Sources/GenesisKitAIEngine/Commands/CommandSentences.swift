// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/CommandSentences.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import GenesisKitAIBorder
import Foundation

/// The words for the things that commands act on. A command whose action is its app's own names its thing itself.
public enum CommandSentences {
    /// What a target is, in a sentence.
    public static func what(_ target: CommandTarget) -> String {
        switch target.action {
        case .showFolder(let url), .openTerminal(let url), .openInEditor(let url, _):
            return String(localized: "the folder \(url.lastPathComponent)")
        case .openFile(let url): return url.lastPathComponent
        case .openApp(let name): return name
        case .copy, .save:
            if target.number == nil { return String(localized: "my last answer") }
        default: break
        }
        var address: String?
        if case .openPage(let url, _) = target.action { address = url.absoluteString }
        if let pull = WindowWords.pull(title: target.title, address: address ?? target.detail) { return name(of: pull) }
        return name(title: target.title, place: target.place, unnamed: target.unnamed ?? EngineWords().unnamedSource)
    }

    /// Where a command opens the thing, as the end of its name.
    public static func inApp(_ target: CommandTarget) -> String {
        guard case .openPage(_, let browser?) = target.action else {
            if case .openInEditor(_, let editor?) = target.action { return " " + String(localized: "in \(editor)") }
            return ""
        }
        return " " + String(localized: "in \(CommandFacts.shortName(browser))")
    }

    public static func drafted(_ target: CommandTarget) -> String? {
        guard case .draft(let draft) = target.action else { return nil }
        if case .failed(let why) = target.state { return String(localized: "I could not open the draft. \(why)") }
        switch draft.kind {
        case .mail: return String(localized: "I drafted a mail. Check the fields below, then open it. You send it.")
        case .event: return String(localized: "I drafted an event. Check the fields below, then open it. You add it.")
        case .reminder: return String(localized: "I drafted a reminder. Check the fields below, then open it. You add it.")
        }
    }

    public static func name(of pull: WindowWords.Pull) -> String { String(localized: "pull request #\(pull.number) “\(pull.title)”") }

    /// `unnamed` stands for a source without a title and a place.
    public static func name(title: String?, place: String?, unnamed: String) -> String {
        let title = String((title ?? place ?? "").prefix(110))
        // Quotes inside quotes are single ones.
        return title.isEmpty ? unnamed : "“\(title.replacing("“", with: "‘").replacing("”", with: "’"))”"
    }
}

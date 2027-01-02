// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/HelperCommand.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

extension CommandSubject {
    static func helper(_ ask: HelperAsk) -> CommandSubject { .asked(ask.encoded) }
}

public enum HelperCommands {
    public static let preset = CommandPreset(id: "helpers", title: String(localized: "Helpers"),
                                             words: String(localized: "Let another model do a part."),
                                             symbol: "person.2")
    public static let all: [any PlainCommand] = [AskHelper()]
}

public struct AskHelper: PlainCommand {
    /// The person may allow it without a card only for a model on this Mac. A task that would leave the Mac gets a
    /// warning on its target, so no rule and no allowance of a chat runs it.
    public static let about = CommandAbout(
        id: ChatTools.helperName, preset: "helpers", title: String(localized: "Ask a helper"),
        words: String(localized: "Another model does one task. You see the model, the account and the text that goes, before it does."),
        model: "hand one task to another model, given in task, with why in one sentence. The person confirms it and you do not get the answer",
        symbol: "person.2",
        takes: .named(CommandParameter(name: "task", words: "For a helper: the task in full, as it would be told to a person",
                                       refusal: "Give the task in task.")),
        standard: .ask, ceiling: .always)

    public func steps(app: String?) -> (done: String, offered: String) {
        (String(localized: "Asked a helper"), String(localized: "Offered to ask a helper"))
    }

    public func sentence(for target: CommandTarget, isDone: Bool) -> String? {
        switch target.state {
        case .done:
            String(localized: "A helper answered. What it said is below.") + (target.warning.map { " " + $0 } ?? "")
        case .failed(let why):
            String(localized: "I could not do that with \(String(localized: "a helper")). \(why)")
        default:
            String(localized: "I can ask a helper. Look at what goes along below, then confirm.")
        }
    }

    public func target(for subject: CommandSubject, app: String?) -> CommandTarget? {
        guard case .asked(let value) = subject, let ask = HelperAsk(encoded: value) else { return nil }
        let task = ask.task.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !task.isEmpty, task.count <= HelperAsk.longestTask else { return nil }
        return CommandTarget(title: task, detail: task, action: .askHelper(ask))
    }

    /// The card of a task that a model asked for. The model may name a helper, never one that is paid per call.
    static func target(_ arguments: [String: JSONValue], models: [HelperModel], fallback: ChatChoice.ID?)
        -> CommandTarget? {
        let task = arguments["task"]?.stringValue ?? ""
        var model = fallback
        if let named = arguments["helper"]?.stringValue, !named.isEmpty,
           let found = models.first(where: { !$0.isPaid && AskedHelper(name: named, task: task).names($0) }) {
            model = found.id
        }
        let why = String((arguments["why"]?.stringValue ?? "").prefix(300))
        let asked = HelperAsk(task: task, model: model, asker: .model(why: why))
        guard let target = AskHelper().target(for: .helper(asked), app: nil)
        else { return nil }
        return warned(target, to: models.first { $0.id == model })
    }

    /// With a warning no rule and no allowance of a chat runs it, so a task that leaves the Mac always shows its card.
    static func warned(_ target: CommandTarget, to model: HelperModel?) -> CommandTarget {
        var target = target
        target.warning = model?.destination.place == .thisMac ? nil : String(localized: "It leaves this Mac.")
        return target
    }
}

/// "Ask Opus to compare the two drafts", read by code before any model.
public struct AskedHelper: Equatable, Sendable {
    var name: String
    var task: String

    private static let anyHelper: Set<String> = [
        "a helper", "the helper", "another model", "a helper model", "a bigger model", "a bigger one", "another one",
    ]

    init(name: String, task: String) {
        self.name = name.lowercased()
        self.task = task
    }

    public init?(_ question: String) {
        let text = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let found = text.wholeMatch(of: #/(?i)(?:please )?ask (.{1,40}?) to (.{3,})/#.dotMatchesNewlines()) else {
            return nil
        }
        name = String(found.1).lowercased()
        task = String(found.2)
    }

    var isAnyone: Bool { Self.anyHelper.contains(name) }

    /// Whether the words name this model. "Priya" names none, so "ask Priya to send it" stays a question.
    func names(_ model: HelperModel) -> Bool {
        let own = LookWords.folded(model.name + " " + model.provider)
        let said = LookWords.folded(name).filter { !["the", "a", "model"].contains($0) }
        return !said.isEmpty && said.allSatisfy { word in own.contains { $0.hasPrefix(word) } }
    }
}

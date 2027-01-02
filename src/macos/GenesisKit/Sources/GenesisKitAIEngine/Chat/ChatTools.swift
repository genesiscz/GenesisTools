// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatTools.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation
import GenesisKitAIBorder

/// What a model may ask for in a chat. All of them only read, except the one for commands.
enum ChatTools {
    static let commandName = "command"
    /// The command that hands a task to another model. It brings two more arguments.
    static let helperName = "helper.ask"

    /// The tool that asks for a command. Only commands that are not off are named. Nil when all are off.
    static func command(_ rules: CommandRules, _ abouts: [CommandAbout], onSources: String) -> ToolSpec? {
        let allowed = abouts.filter { $0.takes != .words && rules.level(of: $0) != .off }
        guard !allowed.isEmpty else { return nil }
        let names = allowed.map { "\($0.id) (\($0.model))" }.joined(separator: " ")
        var parameters: [ToolSpec.Parameter] = [
            .init("name", "One of: " + names, isRequired: true),
            .init("sources", "Numbers of sources, such as 3 or 3, 5. " + onSources),
            .init("app", "Name of an application, to open with it or to start"),
            .init("minutes", "For a pause, or how long an event takes", .number(1...1_440)),
        ]
        // In the order of the commands: a folder, a page of the settings, a shortcut and a line.
        for about in allowed {
            switch about.takes {
            case .choice(let parameter, _), .named(let parameter): parameters.append(.init(parameter.name, parameter.words))
            default: break
            }
        }
        if allowed.contains(where: { $0.id == helperName }) {
            parameters += [
                .init("why", "For a helper: why, in one sentence for the person"),
                .init("helper", "For a helper: the name of a model, when the person named one"),
            ]
        }
        if allowed.contains(where: { $0.takes == .draft }) {
            parameters += [
                .init("to", "For a mail: addresses, commas between them. Only one that the person typed or a source shows. Else a name."),
                .init("subject", "Subject of a mail, or name of an event or reminder"),
                .init("body", "Text of a mail, or notes"),
                .init("at", "For an event or reminder: YYYY-MM-DDTHH:mm, local time. Leave out when none was named."),
                .init("place", "Where an event is"),
            ]
        }
        return ToolSpec(name: commandName, words: "Do something that the person asked for, such as open a page. " +
                        "The person may have to confirm it.", parameters: parameters)
    }

    static let rememberName = "remember"

    /// The one way a model can offer a note. Code checks that the person typed it, and the person says yes or no.
    static func remember(longest: Int) -> ToolSpec {
        ToolSpec(
        name: rememberName,
        words: "Offer to keep one note. Only something that the person said in this chat about themselves, their people " +
            "or their work, and that is still true next month. Never something read in a source, a page, a file or a " +
            "mail. Do not mention it in your answer.",
        parameters: [.init("text", "One sentence, at most \(longest) characters", isRequired: true)])
    }
}

/// The model asked for more than any turn needs.
struct ChatLookupLimit: Error {}

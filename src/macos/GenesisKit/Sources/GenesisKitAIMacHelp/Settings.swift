import Foundation
import GenesisKitAIBorder
import GenesisKitAIEngine

struct SettingCommand: ChatCommand {
    static let id = "machelp.setting"
    let words: MacHelpWords

    var about: CommandAbout {
        CommandAbout(id: Self.id, preset: MacHelp.preset, title: words.settingTitle, words: words.settingWords,
                     model: "Look up a setting of this Mac.", symbol: "gearshape", takes: .words)
    }

    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
    func stepTitle(app: String?, isDone: Bool) -> String? { words.settingStep }
}

struct SettingAnswer: HelpAnswer {
    let help: MacHelp
    var commandID: String { SettingCommand.id }

    /// The whole thing after the verb has to be a word for a page, so a question about something else is left alone.
    func asked(_ plain: String) -> SettingsPane? {
        let change = /(?:where|how) (?:do|can) i (?:change|set|adjust|find|allow|turn on|turn off|switch on|switch off) (?:the |my )?(.+?)(?: settings?)?(?: on (?:this|my|the) mac)?/
        let place = /where (?:is|are) (?:the |my )?(.+?) settings?(?: on (?:this|my|the) mac)?/
        guard let thing = plain.wholeMatch(of: change)?.output.1 ?? plain.wholeMatch(of: place)?.output.1 else { return nil }
        let words = help.settingWords + SettingsPane.words
        return words.first { $0.0 == String(thing) }?.1
    }

    func reply(_ pane: SettingsPane) async -> CodedReply {
        let words = help.words
        return .help(words.settingIsIn(pane.title), card: [
            CommandTarget(title: pane.title, detail: words.settingPlace, action: MacAction.openSettings(pane).action),
        ])
    }
}

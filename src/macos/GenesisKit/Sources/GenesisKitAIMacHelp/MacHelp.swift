import Foundation
import GenesisKitAIBorder

/// Help with the Mac itself: why the disk is full, who holds a port, keeping the Mac awake, where a setting is.
///
/// An app puts `plugin` into its list of plug-ins and `commands` and `preset` into its catalog. Code writes every
/// answer, and the names of folders and programs stay on this Mac.
public struct MacHelp: Sendable {
    public static let pluginID = PluginID("machelp")

    let system: MacSystem
    let words: MacHelpWords
    let diskLimit: Duration
    let largest: Int
    let settingWords: [(String, SettingsPane)]
    let keeper: AwakeKeeper

    /// `settingWords` are words of the app for a page of System Settings, in small letters.
    public init(system: MacSystem = MacSystem(), words: MacHelpWords = MacHelpWords(), awake: any AwakeHolding = PowerAwake(),
                diskLimit: Duration = .seconds(10), largest: Int = 5, settingWords: [(String, SettingsPane)] = []) {
        self.system = system
        self.words = words
        self.diskLimit = diskLimit
        self.largest = largest
        self.settingWords = settingWords
        keeper = AwakeKeeper(awake)
    }

    public var plugin: AssistantPlugin {
        var plugin = AssistantPlugin(id: Self.pluginID, name: words.name, leaving: .staysHere)
        plugin.answers = [DiskAnswer(help: self), PortAnswer(help: self), AwakeAnswer(help: self), SettingAnswer(help: self)]
        return plugin
    }

    public var commands: [(plugin: PluginID, command: any ChatCommand)] {
        let all: [any ChatCommand] = [DiskCommand(words: words), PortCommand(words: words, system: system),
                                      AwakeCommand(words: words, keeper: keeper), SettingCommand(words: words)]
        return all.map { (plugin: Self.pluginID, command: $0) }
    }

    public var preset: CommandPreset {
        CommandPreset(id: Self.preset, title: words.name, words: words.presetWords, symbol: "desktopcomputer")
    }

    static let preset = "machelp"
}

/// One of the four commands as an answer by code: it reads the typed words by a rule, and no model is asked.
protocol HelpAnswer: CommandAnswer {
    associatedtype Asked
    var commandID: String { get }
    /// Nil: these words are not for this command. The words are already made plain.
    func asked(_ plain: String) -> Asked?
    func reply(_ asked: Asked) async -> CodedReply
}

extension HelpAnswer {
    var moment: CodedMoment { .typedWords }

    func command(for words: String) -> String? { asked(Plain.words(words)) == nil ? nil : commandID }

    func answer(in turn: any ChatTurn) async throws -> CodedReply? {
        guard !turn.hasSkill, let asked = asked(Plain.words(turn.question)) else { return nil }
        return await reply(asked)
    }
}

enum Plain {
    /// Small letters without accents, apostrophes and the polite words around a request.
    static func words(_ text: String) -> String {
        var plain = WordRules.fold(text).replacingOccurrences(of: "’", with: "").replacingOccurrences(of: "'", with: "")
        plain = plain.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        plain = plain.trimmingCharacters(in: CharacterSet(charactersIn: " .!?"))
        for polite in ["hey ", "ok ", "please ", "can you ", "could you ", "please "] where plain.hasPrefix(polite) {
            plain.removeFirst(polite.count)
        }
        if plain.hasSuffix(" please") { plain.removeLast(" please".count) }
        return plain.trimmingCharacters(in: CharacterSet(charactersIn: " ,.!?"))
    }
}

extension CodedReply {
    static func help(_ text: String, card: [CommandTarget] = [], isChoice: Bool = false) -> CodedReply {
        var reply = CodedReply(text: text, items: [], staysHere: true)
        if !card.isEmpty { reply.card = CodedCard(targets: card, isChoice: isChoice) }
        return reply
    }
}

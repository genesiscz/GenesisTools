import Foundation
import GenesisKitAIBorder

// The general commands of the kit, as packs that an app adds to its own list. An app that adds none has no command.

/// A command of the kit whose words an app can replace with its own.
protocol WordedCommand: PlainCommand {
    var about: CommandAbout { get set }
}

/// Commands and the presets that allow them. An app puts the packs that it wants into its catalog.
public struct CommandPack: Sendable {
    public var presets: [CommandPreset]
    public private(set) var commands: [any PlainCommand]

    init(_ preset: CommandPreset, _ commands: [any PlainCommand]) {
        presets = [preset]
        self.commands = commands
    }

    /// Open and copy the pages of a source. A page of a source opens in the browser it was seen in. `browsers` are names, in
    /// small letters, of browsers that the kit does not know yet.
    public static func pages(browsers: Set<String> = []) -> CommandPack {
        CommandPack(BrowserCommands.preset, BrowserCommands.all(browsers: Set(browsers.map(WordRules.fold))))
    }
    /// Show, open and copy the project folder and the branch of a source.
    public static var folders: CommandPack { CommandPack(ProjectCommands.preset, ProjectCommands.all) }
    /// Show, open, edit and copy the path of one file.
    public static var files: CommandPack { CommandPack(FileCommands.preset, FileCommands.all) }
    /// Prepare a mail, an event or a reminder.
    public static var drafts: CommandPack { CommandPack(DraftCommands.preset, DraftCommands.all) }
    /// Folders and settings of this Mac, shortcuts and notes.
    public static var mac: CommandPack { CommandPack(MacCommands.preset, MacCommands.all) }
    /// Start an application.
    public static var apps: CommandPack { CommandPack(AppCommands.preset, AppCommands.all) }

    /// Copy and save answers, and copy the text of a source. `fileName` is that of a saved answer, such as one with the
    /// name of the app.
    public static func answers(fileName: String = String(localized: "Answer.md")) -> CommandPack {
        CommandPack(AnswerCommands.preset, [CopyAnswer(), SaveAnswer(fileName: fileName), CopyText()])
    }

    /// The same pack with other words for one command, such as ones that name what the app holds. The id, the level and
    /// the ceiling stay, because saved rules name them.
    public func rewording(_ id: String, title: String? = nil, words: String? = nil, model: String? = nil) -> CommandPack {
        var copy = self
        copy.commands = commands.map { command -> any PlainCommand in
            guard command.about.id == id, var own = command as? any WordedCommand else { return command }
            if let title { own.about.title = title }
            if let words { own.about.words = words }
            if let model { own.about.model = model }
            return own
        }
        return copy
    }
}

extension CommandCatalog {
    /// The packs in their order, each beside the plug-in that answers for its sources.
    public init(_ packs: [(plugin: PluginID, pack: CommandPack)]) {
        self.init(packs.flatMap { entry in entry.pack.commands.map { (plugin: entry.plugin, command: $0) } },
                  presets: packs.flatMap { $0.pack.presets })
    }
}

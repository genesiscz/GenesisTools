import Foundation
import GenesisKitAIBorder

// The actions of the general commands that the closed list of the border does not hold. They travel in `own`, as a
// tag and its values with a unit separator between them, which an app that saved such a value reads the same way.

public enum MacAction: Sendable, Equatable {
    /// In Finder, and nothing is opened.
    case revealFile(URL)
    case openSettings(SettingsPane)
    case runShortcut(String)
    /// A new note with this text.
    case note(String)

    private static let cut = "\u{1F}"

    /// Nil: the action is not one of these.
    public init?(_ action: CommandAction) {
        guard case .own(let value) = action else { return nil }
        let parts = value.split(separator: Character(Self.cut), maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
        let rest = parts.count > 1 ? parts[1] : ""
        switch parts.first ?? "" {
        case "revealFile":
            guard let url = URL(string: rest) else { return nil }
            self = .revealFile(url)
        case "openSettings":
            guard let pane = SettingsPane(rawValue: rest) else { return nil }
            self = .openSettings(pane)
        case "runShortcut": self = .runShortcut(rest)
        case "note": self = .note(rest)
        default: return nil
        }
    }

    public var action: CommandAction {
        let (tag, value) = switch self {
        case .revealFile(let url): ("revealFile", url.absoluteString)
        case .openSettings(let pane): ("openSettings", pane.rawValue)
        case .runShortcut(let name): ("runShortcut", name)
        case .note(let text): ("note", text)
        }
        return .own(tag + Self.cut + value)
    }
}

extension SourceKind {
    /// A file that the person gave to the chat. It has a place on this Mac and no number.
    public static let givenFile = SourceKind("file")
}

extension CommandSubject {
    /// A file that was given to the chat.
    public static func givenFile(_ url: URL, name: String) -> CommandSubject {
        .source(SourceItem(ref: SourceRef(.givenFile, url.path), time: Date(timeIntervalSince1970: 0), title: name, file: url),
                number: nil)
    }
}

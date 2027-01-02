// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/CommandOnFiles.swift at 2027-01-02T02:56:57+01:00 at commit hash 45d6f8b1210f89907a29fdd771a34c03596e70bb
import Foundation
import GenesisKitAIBorder

extension CommandWords {
    /// Whether the words say the name of this file, with or without its ending.
    func names(_ file: String) -> Bool {
        let words = WordRules.fold(said)
        let whole = WordRules.fold(file)
        let stem = WordRules.fold((file as NSString).deletingPathExtension)
        return words.contains(whole) || stem.count > 2 && words.split { !$0.isLetter && !$0.isNumber }
            .joined(separator: " ").contains(stem.split { !$0.isLetter && !$0.isNumber }.joined(separator: " "))
    }

    /// The command on a file that was given to the chat, when the words mean such a file and no source: they name one,
    /// or they point with "it" or "the file". Nil for everything else.
    func onFiles(_ files: [String]) -> String? {
        guard pullNumber == nil, source == nil, ordinals.isEmpty else { return nil }
        let said = Set(Token.split(said).map(\.word))
        let points = !said.isDisjoint(with: ["it", "this", "that", "file", "soubor", "ho", "ji", "to"]) && kind == .other
        guard points || files.contains(where: names) else { return nil }
        switch command {
        case ShowFile.about.id, ShowFolder.about.id: return ShowFile.about.id
        case CopyPath.about.id: return CopyPath.about.id
        case EditFile.about.id, OpenInEditor.about.id: return EditFile.about.id
        // A command of an app on a file. The engine offers it only when the catalog holds it.
        case "genesis.markdown": return "genesis.markdown"
        case OpenFile.about.id, OpenPage.about.id, OpenPages.about.id, OpenApp.about.id: return OpenFile.about.id
        default: return nil
        }
    }
}


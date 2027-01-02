// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/SubjectWords.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation
import GenesisKitAIBorder

/// What a text names: the words a search looks for.
public enum SubjectWords {
    private static let most = 6

    /// Words that ask for an overview. Alone they name nothing: "Recap yesterday" is a question about a day, and no
    /// source has to hold the word "recap". Beside another word they may name something, such as a budget summary.
    private static let overviewWords: Set<String> = [
        "recap", "summary", "summarize", "summarise", "overview", "highlights", "day", "week",
        "shrn", "shrnout", "shrnuti", "souhrn", "prehled", "rekapitulace", "zrekapituluj", "den", "dne", "tyden",
    ]

    /// The words that name something, as they were typed. The search cuts their endings itself.
    public static func of(_ text: String) -> [String] {
        var seen = Set<String>()
        let words = Array(text.split { !$0.isLetter && !$0.isNumber }.map(String.init)
            .filter { $0.count > 1 || $0.first?.isNumber == true }
            .filter { !WordRules.questionWords.contains(WordRules.fold($0)) }
            .filter { seen.insert(WordRules.fold($0)).inserted }
            .prefix(most))
        return words.allSatisfy { overviewWords.contains(WordRules.fold($0)) } ? [] : words
    }
}

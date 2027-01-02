// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/AskedWords.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
import Foundation

/// How a question was asked, before anything is read. Everything is folded: without accents and capitals.
public struct AskedWords: Sendable {
    public let raw: String
    public let list: [String]
    public let set: Set<String>

    public init(_ text: String) {
        raw = WordRules.fold(text)
        list = LookWords.folded(text)
        set = Set(list)
    }

    public func has(_ words: Set<String>) -> Bool { !set.isDisjoint(with: words) }
    public func starts(_ beginnings: [String]) -> Bool { beginnings.contains { raw.hasPrefix($0) } }

    /// Good enough to tell it from Czech or German: a question without one of these words is rare.
    public var isEnglish: Bool {
        has(["the", "what", "did", "was", "i", "me", "show", "is", "how", "which", "find", "when", "who", "where", "in", "it",
             "you", "and", "make", "hi", "hello", "thanks", "of", "tell", "write", "as", "only", "for", "my", "shorter"])
    }

    /// "Who opened it?": one of the things that the last answer showed is meant, and not all of them.
    public var pointsAtOne: Bool {
        has(["it", "its", "ho", "ji", "jej", "tomu", "that", "this"]) && !has(["they", "them", "these", "those", "all", "je", "jich", "vsechny", "vsechno", "all of it"])
    }

    /// "Did the shop pay it back?", for the English form of a question.
    public var wantsYesOrNo: Bool {
        guard let first = list.first else { return false }
        return ["did", "do", "does", "have", "has", "had", "is", "are", "was", "were", "can", "could", "will", "would", "should"].contains(first)
    }

    /// "And yesterday?", "only the browser ones": the rest of the question is the one before it.
    public var isElliptic: Bool {
        list.count <= 2 || ["and", "a", "but", "ale", "or", "plus", "jen", "just", "only", "pouze", "also", "add", "pridej"]
            .contains(list[0]) || starts(["what about", "how about", "co treba", "co takhle"])
    }

    /// "In Czech": the language that the person wants the text in, when it is one that small models do not write.
    public var wantedLanguage: String? {
        let names: [(String, [String])] = [
            ("cs", ["in czech", "to czech", "into czech", "cesky", "do cestiny", "v cestine"]),
            ("sk", ["in slovak", "to slovak", "into slovak", "slovensky", "do slovenciny", "v slovencine"]),
            ("hu", ["in hungarian", "to hungarian", "into hungarian"]), ("uk", ["in ukrainian", "to ukrainian", "into ukrainian"]),
        ]
        guard list.count <= 6 else { return nil }
        return names.first { $0.1.contains { (" " + list.joined(separator: " ") + " ").contains(" " + $0 + " ") } }?.0
    }

    /// The hours of a part of the day that stands without a day.
    public var partOfDay: (from: Int, to: Int)? {
        let english: Set<String> = ["morning", "afternoon", "evening", "night"]
        for (words, from, to) in LookWords.partsOfDay {
            guard let place = list.firstIndex(where: words.contains) else { continue }
            // "The parents' evening" is an event, and its name says nothing about the time of the question.
            if english.contains(list[place]), place > 0, !LookWords.beforePart.contains(list[place - 1]) { continue }
            return (from, to)
        }
        return nil
    }

    /// How far a question goes from the time of the last answer: "an hour later", "15 minutes before that". Without an
    /// amount, "right after that", it is one second: what comes next.
    public var shift: TimeInterval? {
        let pattern = #/(half an|an|a|one|pul|\d{1,3})?\s*(minut\w*|min|hour\w*|hodin\w*)?\s*(later|after|before|earlier|pozdeji|potom|predtim|drive|pak)\b/#
        guard let match = raw.firstMatch(of: pattern) else { return nil }
        var size: Double = 1
        if let unit = match.output.2 {
            let count: Double = switch match.output.1 {
            case "half an"?, "pul"?: 0.5
            case let number?: Double(number) ?? 1
            case nil: 1
            }
            size = count * (unit.hasPrefix("min") ? 60 : 3_600)
        }
        return ["before", "earlier", "predtim", "drive"].contains(match.output.3) ? -size : size
    }
}

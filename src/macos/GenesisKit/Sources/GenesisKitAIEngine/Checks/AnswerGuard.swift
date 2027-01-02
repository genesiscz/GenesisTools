// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/AnswerGuard.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation
import GenesisKitAIBorder

/// What a model may not put into an answer: the marks around the text of a source, and the sources themselves. A small
/// model sometimes repeats what it was given, and then the person sees a wall of raw text in place of an answer.
///
/// `mark` is what stands around a block of source text: `EngineWords.sourceMark`, the same one as in the prompt. It has
/// no default, because a guard that looks for another mark protects nothing and says nothing.
/// The patterns of the English sentences below are English only.
public enum AnswerGuard {

    /// Without the marks and the lines that only describe a block, also while the text still grows.
    public static func clean(_ text: String, mark: String) -> String {
        guard text.contains(mark) else { return text }
        var kept: [Substring] = []
        for line in text.split(separator: "\n", omittingEmptySubsequences: false)
        where !line.contains(mark) {
            kept.append(line)
        }
        return kept.joined(separator: "\n").trimmingCharacters(in: .newlines)
    }

    /// "The fence costs [4200 EUR]": a small model puts marks of sources around other words too. And "on notes [10]" names
    /// what the sources were called when it got them.
    public static func withoutFalseMarks(_ text: String, block: WordPair) -> String {
        var text = text
        if let named = try? Regex("(?i)\\b(?:the )?\(either(block)) (?=\\[\\d)") { text.replace(named, with: "") }
        return text.replacing(/\[([^\[\]\n]*[^\d\s,\[\]][^\[\]\n]*)\](?!\()/) { match in
            // The box of a task stays.
            match.output.1.count == 1 ? String(match.output.0) : String(match.output.1)
        }
    }

    /// A small model speaks as the person whose data it read: "I spent 27 minutes". The person reads "You spent".
    /// What it says of itself, such as "I did not find it", stays.
    public static func toThePerson(_ text: String) -> String {
        // It mixes the two up: "You did not find who opened it."
        let text = text.replacing(/(?m)(^|[.!?\]]\s)You (did not|didn['’]t|could not|couldn['’]t) find\b/) { "\($0.output.1)I \($0.output.2) find" }
        return Sentences.split(text).reduce(into: text) { text, sentence in
            guard sentence.firstMatch(of: /(?i)^\s*(?:[-*] )?(?:yes, |no, )?I(?: |'m|’m)/) != nil,
                  sentence.firstMatch(of: /(?i)\bI (?:did not|didn['’]t|could not|couldn['’]t|cannot|can['’]t|do not|don['’]t|have no|found|am not sure|am sorry)\b/) == nil
            else { return }
            var said = sentence
            for (own, theirs) in [("I am", "you are"), ("I['’]m", "you are"), ("I was", "you were"), ("I", "you"), ("my", "your"),
                                  ("me", "you"), ("mine", "yours")] {
                said = said.replacingOccurrences(of: "(?<![\\p{L}“\"])\(own)(?![\\p{L}”\"])", with: theirs, options: .regularExpression)
            }
            if let first = said.firstIndex(where: \.isLetter) { said.replaceSubrange(first...first, with: said[first].uppercased()) }
            text = text.replacingOccurrences(of: sentence, with: said)
        }
    }

    /// Each sentence once. A small model fills the room with the same one three times.
    public static func once(_ text: String, repeatsFrom: Int = 20) -> String {
        var seen = Set<String>()
        let lines = text.components(separatedBy: "\n").map { line in
            guard !line.hasPrefix("-"), !line.hasPrefix("|") else { return line }
            let sentences = Sentences.split(line), kept = sentences.filter { sentence in
                let plain = flat(sentence.replacing(/\[[\d, ]+\]/, with: ""))
                return plain.count < repeatsFrom || seen.insert(plain).inserted
            }
            return kept.count == sentences.count ? line : kept.joined(separator: " ")
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// "I cannot provide the phone number": it has none, and says it as if that were a rule.
    public static func saysItCannot(_ text: String, shorterThan: Int = 240) -> Bool {
        text.count < shorterThan && text.firstMatch(of: /(?i)^\W*(?:I['’]m sorry,? (?:but )?)?I (?:cannot|can['’]t|am unable|do not have|don['’]t have|am not able)\b/) != nil
    }

    /// "It showed the list with notes 21 [21]": a sentence about how the sources were handed over, not about them.
    public static func speaksOfNotes(_ text: String, material: String, block: WordPair) -> Bool {
        guard let named = try? Regex("(?i)\\b\(either(block))\\b") else { return false }
        return text.firstMatch(of: named) != nil && material.firstMatch(of: named) == nil
    }

    private static func either(_ word: WordPair) -> String {
        "(?:\([word.many, word.one].map(NSRegularExpression.escapedPattern).joined(separator: "|")))"
    }

    /// Whether most of the text stands word for word in what the model was given. A short quote is no copy.
    public static func isCopied(_ text: String, from material: String, mark: String, over: Int = 160,
                                lineFrom: Int = 12) -> Bool {
        if text.contains(mark) { return true }
        let given = flat(material)
        var copied = 0, whole = 0
        for line in text.split(whereSeparator: \.isNewline) {
            let line = flat(String(line))
            whole += line.count
            if line.count >= lineFrom, given.contains(line) { copied += line.count }
        }
        return copied > over && copied * 2 > whole
    }

    private static func flat(_ text: String) -> String {
        WordRules.fold(text).split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
    }
}

// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/AnswerQuestion.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation
import NaturalLanguage
import GenesisKitAIBorder

/// What a question says beside its time and application: the words to search for and the language it is in. No
/// model reads the question for this, so that it is found in every language.
public enum AnswerQuestion {
    public static func isQuestion(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).hasSuffix("?")
    }

    /// The words that name something, as they were typed. The search cuts their endings itself.
    public static func subject(_ text: String) -> [String] { SubjectWords.of(text) }

    /// The first words of an English question. A question that starts so is English, whatever names it holds.
    private static let englishStarts: Set<String> = [
        "what", "when", "where", "who", "whom", "why", "how", "which", "did", "do", "does", "is", "are", "was", "were",
        "can", "could", "will", "show", "find", "tell", "list", "give", "has", "have",
    ]

    /// The language the question is written in, as a code such as "cs". The languages of the Mac are the hint,
    /// because a short question is otherwise easy to misread. A name is written with a capital letter and often
    /// comes from another language, so capitalised words after the first one do not count. When the model does not
    /// know the language found, an English question word at the start decides for English.
    public static func language(of text: String, preferred: [String], supported: Set<String>? = nil) -> String? {
        let words = text.split(whereSeparator: \.isWhitespace).map(String.init)
        let read = words.enumerated().filter { $0.offset == 0 || $0.element.first?.isUppercase != true }
            .map(\.element).joined(separator: " ")
        let recognizer = NLLanguageRecognizer()
        var hints: [NLLanguage: Double] = [.english: 0.5]
        for code in preferred.compactMap({ Locale.Language(identifier: $0).languageCode?.identifier }) {
            hints[NLLanguage(rawValue: code)] = 0.5
        }
        recognizer.languageHints = hints
        recognizer.processString(read)
        let found = recognizer.dominantLanguage?.rawValue
        let first = words.first.map { WordRules.fold($0.trimmingCharacters(in: .punctuationCharacters)) }
        if let found, let supported, !supported.contains(found), let first, englishStarts.contains(first) {
            return "en"
        }
        return found
    }

    /// The name of a language, in the English of the words around it.
    public static func name(of language: String) -> String {
        Locale(identifier: "en").localizedString(forLanguageCode: language) ?? language
    }
}

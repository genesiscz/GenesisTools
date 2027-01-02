// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/AnswerShape.swift at 2027-01-02T02:26:41+01:00 at commit hash 0eaa98749ee6f69eaee15f3711364e171d9a076f
import Foundation
import GenesisKitAIBorder

/// What an answer must hold to be one. "What is the name of our gas supplier?" was answered with "Heating is paid to the
/// gas supplier", and the tracking number of a parcel with the hour of its delivery: true sentences that answer nothing.
public enum AnswerShape: Equatable, Sendable {
    case name
    case code

    private static let coded: Set<String> = ["tracking", "phone", "telephone", "order", "invoice", "confirmation", "booking", "reference", "ticket", "serial", "customer", "account"]
    private static let codes: Set<String> = ["number", "numbers", "code", "id"]
    private static let months: Set<String> = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]

    public init?(_ question: String) {
        let words = LookWords.folded(question), asked = Set(words)
        if zip(words, words.dropFirst()).contains(where: { Self.coded.contains($0) && Self.codes.contains($1) }) {
            self = .code
        } else if asked.contains("jmenuje") || asked.contains("called") && asked.contains("what")
            || zip(words, words.dropFirst()).contains(where: { $0 == "name" && $1 == "of" }) {
            self = .name
        } else {
            return nil
        }
    }

    /// Whether the text holds what was asked for. One that says that it found nothing is an honest answer too.
    public func isIn(_ text: String, question: String, material: String) -> Bool {
        if AnswerGuard.saysItCannot(text) || WordRules.fold(text).contains(/\b(not|no|nothing|cannot)\b/) { return true }
        let plain = text.replacing(/\[[\d, ]+\]/, with: "")
        switch self {
        case .code:
            return plain.split(whereSeparator: \.isWhitespace).contains { part in
                !part.contains(":") && part.filter(\.isNumber).count > 1 && part.filter { $0.isLetter || $0.isNumber }.count > 4
            } || plain.contains(/\d[\d \-\/]{5,}\d/)
        case .name:
            let asked = Set(LookWords.folded(question))
            return Sentences.split(plain).contains { sentence in
                let words = sentence.split(whereSeparator: \.isWhitespace).map { $0.trimmingCharacters(in: .punctuationCharacters) }.filter { !$0.isEmpty }
                return words.enumerated().contains { place, word in
                    let folded = WordRules.fold(word)
                    guard !asked.contains(folded), !Self.months.contains(folded), !LookWords.weekdays.contains(folded) else { return false }
                    // "feat/plans", "notes.md" and "B12" are names as well.
                    if word.contains(where: \.isLetter), word.contains(where: { $0.isNumber || "/_.".contains($0) }) { return true }
                    guard word.first?.isUppercase == true, word.count > 1, !LookWords.plain.contains(folded) else { return false }
                    return place > 0 || Self.isName(word, in: material)
                }
            }
        }
    }

    /// The first word of a sentence has a capital in any case. It is a name when the sources write it so in the middle of a line.
    private static func isName(_ word: String, in material: String) -> Bool {
        material.split(whereSeparator: \.isNewline).contains { line in
            let words = line.split(whereSeparator: \.isWhitespace).map { $0.trimmingCharacters(in: .punctuationCharacters) }
            return words.dropFirst().contains(word) || words.count < 3 && words.contains(word)
        }
    }
}

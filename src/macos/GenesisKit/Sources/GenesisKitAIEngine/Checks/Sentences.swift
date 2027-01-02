// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Sentences.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation

/// A reply is cut into sentences before anything is checked, because one string of a model can hold two claims.
public enum Sentences {
    private static let abbreviations: Set<String> = [
        "dr", "mr", "mrs", "ms", "mudr", "mgr", "ing", "st", "e.g", "i.e", "č", "tel", "vs", "např", "tzv",
    ]

    /// A new sentence starts after a full stop, a question or an exclamation mark, with a capital letter.
    public static func split(_ text: String) -> [String] {
        var sentences: [String] = []
        var start = text.startIndex
        for match in text.matches(of: /[.!?…]+["”“']?\s+/) {
            guard match.range.upperBound < text.endIndex else { break }
            let next = text[match.range.upperBound]
            guard next.isUppercase || "\"„“".contains(next) else { continue }
            let before = text[start..<match.range.lowerBound].split(whereSeparator: \.isWhitespace).last
                .map { $0.lowercased() } ?? ""
            // "MUDr. Novotná", "J. Novák", "3. Ledna"
            if abbreviations.contains(before) || before.count == 1 && before.first?.isLetter == true
                || !before.isEmpty && before.count <= 2 && before.allSatisfy(\.isNumber) { continue }
            sentences.append(String(text[start..<match.range.upperBound]))
            start = match.range.upperBound
        }
        sentences.append(String(text[start...]))
        return sentences.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }
}

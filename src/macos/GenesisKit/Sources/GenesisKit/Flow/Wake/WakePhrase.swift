import Foundation

/// The matcher of the wake phrase. It has the rules of `src/utils/ai/stt/wake/word.ts`: whole words, anywhere in the
/// sentence, no fuzzy match. Change both together.
public enum WakePhrase {
    public static func normalize(_ text: String) -> String {
        var out = ""
        var gap = false
        for scalar in text.lowercased(with: Locale(identifier: "en_US")).unicodeScalars {
            let kept: Unicode.Scalar = scalar == "\u{2018}" || scalar == "\u{2019}" ? "'" : scalar
            if keeps(kept) {
                if gap, !out.isEmpty { out.append(" ") }
                gap = false
                out.unicodeScalars.append(kept)
            } else {
                gap = true
            }
        }
        return out
    }

    private static func keeps(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x61...0x7A, 0x30...0x39, 0xC0...0x24F: return true
        default: return false
        }
    }

    /// The normalized text after the phrase, or nil when the phrase is not in `text`.
    public static func remainder(after phrase: String, in text: String) -> String? {
        let words = normalize(phrase)
        let normalized = normalize(text)
        guard !words.isEmpty, !normalized.isEmpty else { return nil }
        let padded = " \(normalized) "
        guard let found = padded.range(of: " \(words) ") else { return nil }
        return String(padded[found.upperBound...]).trimmingCharacters(in: .whitespaces)
    }

    /// The text after the phrase with its own capitals and punctuation, for the turn the phrase started. Text without
    /// the phrase comes back whole.
    public static func strip(_ phrase: String, from text: String) -> String {
        let wanted = normalize(phrase).split(separator: " ").map(String.init)
        guard !wanted.isEmpty else { return text }
        var words: [(word: String, end: String.Index)] = []
        var start: String.Index?
        var index = text.startIndex
        while index <= text.endIndex {
            let inside = index < text.endIndex && !normalize(String(text[index])).isEmpty
            if inside {
                if start == nil { start = index }
            } else if let from = start {
                words.append((normalize(String(text[from..<index])), index))
                start = nil
            }
            if index == text.endIndex { break }
            index = text.index(after: index)
        }
        guard words.count >= wanted.count else { return text }
        for first in 0...(words.count - wanted.count)
        where (0..<wanted.count).allSatisfy({ words[first + $0].word == wanted[$0] }) {
            let rest = text[words[first + wanted.count - 1].end...]
            return String(rest.drop { $0.isWhitespace || $0.isPunctuation })
        }
        return text
    }
}

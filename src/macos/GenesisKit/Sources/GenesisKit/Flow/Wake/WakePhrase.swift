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

    /// How far the end of the phrase may lie behind the newest sound fed. A time further back counts from another start.
    static let maxLagSeconds: Double = 3

    /// Where the phrase ends in the sound a recognition was fed (`fed` seconds so far), from its word times. Nil when
    /// they say nothing: a partial result carries zeros.
    static func end(of phrase: String, in segments: [WakeSegment], fed: Double) -> Double? {
        let wanted = normalize(phrase).split(separator: " ").map(String.init)
        let words = segments.enumerated().flatMap { index, segment in
            normalize(segment.text).split(separator: " ").map { (word: String($0), segment: index) }
        }
        guard !wanted.isEmpty, words.count >= wanted.count else { return nil }
        for first in 0...(words.count - wanted.count)
        where (0..<wanted.count).allSatisfy({ words[first + $0].word == wanted[$0] }) {
            let last = first + wanted.count - 1
            // A segment that goes on after the phrase gives no time for the phrase alone.
            if last + 1 < words.count, words[last + 1].segment == words[last].segment { return nil }
            guard (first...last).allSatisfy({ segments[words[$0].segment].duration > 0 }) else { return nil }
            let segment = segments[words[last].segment]
            let end = segment.start + segment.duration
            guard segment.start >= 0, end <= fed + 0.25, end >= fed - maxLagSeconds else { return nil }
            return min(end, fed)
        }
        return nil
    }

    /// The text after the phrase with its own capitals and punctuation, for the turn the phrase started. The turn's own
    /// recognizer may spell the last word a little differently, or hear only that word at the start. Text with none of
    /// that comes back whole.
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
        let lastWord = wanted[wanted.count - 1]
        func after(_ index: Int) -> String {
            String(text[words[index].end...].drop { $0.isWhitespace || $0.isPunctuation })
        }
        if words.count >= wanted.count {
            for first in 0...(words.count - wanted.count)
            where (0..<wanted.count - 1).allSatisfy({ words[first + $0].word == wanted[$0] }) {
                let last = first + wanted.count - 1
                // A single word is matched as it is: its near spellings are ordinary words.
                if words[last].word == lastWord || (wanted.count > 1 && isNear(words[last].word, lastWord)) {
                    return after(last)
                }
            }
        }
        if let head = words.first, head.word == lastWord || isNear(head.word, lastWord) { return after(0) }
        return text
    }

    /// One letter changed, added or missing, in a word long enough for that to say little.
    private static func isNear(_ heard: String, _ wanted: String) -> Bool {
        let (a, b) = (Array(heard), Array(wanted))
        guard b.count >= 4, abs(a.count - b.count) <= 1 else { return false }
        var start = 0
        while start < min(a.count, b.count), a[start] == b[start] { start += 1 }
        var end = 0
        while end < min(a.count, b.count) - start, a[a.count - 1 - end] == b[b.count - 1 - end] { end += 1 }
        return max(a.count, b.count) - start - end <= 1
    }
}

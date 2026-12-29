import Foundation

/// The one word of a text that shows a style best: short enough for a small picture, and strong where it is said.
public enum StrongWord {
    /// A picture of a style is about 78 points wide.
    static let letters = 4...8

    /// `lines` are the lines as they stand. A word that comes back, that is called out or shouted wins, then one of five to
    /// seven letters, and of two alike the first one. nil: no word fits.
    public static func of(_ lines: [String]) -> String? {
        var found: [String: (word: String, score: Double, place: Int)] = [:], place = 0
        for line in lines {
            for token in line.split(whereSeparator: \.isWhitespace) {
                let word = token.trimmingCharacters(in: .punctuationCharacters.union(.symbols))
                place += 1
                // A word with a star or a number in it is no word to show.
                guard letters.contains(word.count), word.allSatisfy(\.isLetter) else { continue }
                let isShouted = word == word.uppercased() && word != word.lowercased(), isCalled = token.hasSuffix("!")
                let score = 1 + (isShouted ? 1.5 : 0) + (isCalled ? 1.5 : 0)
                let key = word.lowercased()
                if let known = found[key] { found[key] = (known.word, known.score + score, known.place) } else {
                    found[key] = (word, score + (5...7 ~= word.count ? 0.5 : 0), place)
                }
            }
        }
        return found.values.max { ($0.score, -$0.place) < ($1.score, -$1.place) }?.word
    }
}

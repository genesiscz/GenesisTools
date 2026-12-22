import Foundation

/// The words of one sentence in one language. The recognizer sends them in pieces of time, and a later piece replaces
/// the uncertain one before it.
public struct HeardWords {
    private struct Piece {
        let start: Double
        let end: Double
        let text: String
        let confidence: Double?
        let final: Bool
    }

    private var pieces: [Piece] = []
    private let begin: Double

    /// `begin`: when the sentence starts. Noise before it is sometimes heard as a word.
    public init(from begin: Double) {
        self.begin = begin
    }

    /// Times in seconds of the sound. `confidence` is 0 to 1, and nil from a recognizer that does not tell.
    public mutating func hear(_ text: String, from start: Double, to end: Double, confidence: Double?, final: Bool) {
        guard end > begin else { return }
        pieces.removeAll { !$0.final && $0.end > start }
        // After a sentence comes a lone full stop, which is no word.
        guard text.contains(where: { $0.isLetter || $0.isNumber }) else { return }
        pieces.append(Piece(start: start, end: end, text: text, confidence: confidence, final: final))
        pieces.sort { $0.start < $1.start }
    }

    public var text: String {
        let words = pieces.map(\.text).joined(separator: " ").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        // The noise before a sentence is often heard as a stop or as one of these words with a stop after it.
        guard let noise = words.firstMatch(of: #/^(?:[^\p{L}\p{N}]*(?:(?i:a|uh|um|to|yeah)[.…]+(?=.*[\p{L}\p{N}]))?)+/#) else { return words }
        return String(words[noise.range.upperBound...])
    }

    fileprivate var letters: Int { text.filter { $0.isLetter || $0.isNumber }.count }

    /// The mean over the letters, so that one sure short word does not carry a wrong sentence.
    public var confidence: Double? {
        let sure = pieces.compactMap { piece in piece.confidence.map { (value: $0, letters: Double(piece.text.count)) } }
        let letters = sure.reduce(0) { $0 + $1.letters }
        return letters > 0 ? sure.reduce(0) { $0 + $1.value * $1.letters } / letters : nil
    }
}

/// Which of several recognizers understood the sentence. All of them hear the same sound, and the one for another
/// language writes words too, but it is not sure of them, or it hears only pieces. The Czech one never tells how sure
/// it is. In 20 recorded commands the English one was 0.68 to 0.96 sure of English and at most 0.62 of Czech.
///
/// `last`: the language of the sentence before. People seldom change it, so it wins a close race.
public func understood(_ heard: [String: HeardWords], prefer order: [String], last: String? = nil) -> String? {
    let spoken = order.filter { heard[$0]?.text.isEmpty == false }
    let longest = spoken.compactMap { heard[$0]?.letters }.max() ?? 0
    func score(_ language: String) -> Double {
        guard let words = heard[language] else { return 0 }
        let sure = words.confidence ?? (3 * words.letters > 2 * longest ? 0.65 : 0.4)
        return language == last ? sure + 0.1 : sure
    }
    return spoken.enumerated().max { a, b in
        let (one, two) = (score(a.element), score(b.element))
        return one == two ? a.offset > b.offset : one < two
    }?.element
}

/// Of the words of two ears in one language, the ones that are more certain. The first ear wins when neither tells.
public func surer(_ first: HeardWords, _ second: HeardWords) -> HeardWords {
    guard !first.text.isEmpty else { return second }
    return (second.confidence ?? 0) > (first.confidence ?? 0) ? second : first
}

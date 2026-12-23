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
        // After a sentence comes a lone full stop, which is no word. It also replaces nothing: after a sentence was made
        // final in the middle of the sound, the recognizer can end the next one with only stops.
        guard text.contains(where: { $0.isLetter || $0.isNumber }) else { return }
        pieces.removeAll { !$0.final && $0.end > start }
        pieces.append(Piece(start: start, end: end, text: text, confidence: confidence, final: final))
        pieces.sort { $0.start < $1.start }
    }

    public var text: String {
        let words = pieces.map(\.text).joined(separator: " ").split(whereSeparator: \.isWhitespace).joined(separator: " ")
        // The noise before a sentence is often heard as a stop or as one of these words with a stop after it.
        guard let noise = words.firstMatch(of: #/^(?:(?:[\s,!?…]|\.(?!\d))*(?:(?i:a|uh|um|to|yeah)[.…]+(?=.*[\p{L}\p{N}]))?)+/#) else { return words }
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

/// One sentence from its start to the reply that ends it. The recognizers answer late, so each sentence keeps its own
/// words: the next one may have started before this one is reported. Only the listener touches it.
public final class HeardSentence: @unchecked Sendable {
    /// Its place among the sentences of the listener, from 0.
    public let number: Int
    public let begin: Double
    /// When the silence that ended it was long enough. Infinity while it goes on.
    public var end = Double.infinity
    public var careful: [String: HeardWords]
    public var quick: [String: HeardWords]
    /// Short silences so far.
    public var pauses = 0
    public var shown: String?
    /// Set when its last reply was made.
    public var reported = false

    public init(_ number: Int = 0, from begin: Double, languages: [String]) {
        self.number = number
        self.begin = begin
        careful = Dictionary(uniqueKeysWithValues: languages.map { ($0, HeardWords(from: begin)) })
        quick = careful
    }
}

/// The sentences that stay when a new one begins. An ended one stays until it is reported, because the recognizers may
/// still send its words; the last two ended ones stay for the results that come late. One that never ended holds only noise.
public func sentencesKept(_ sentences: [HeardSentence]) -> [HeardSentence] {
    let ended = sentences.filter { $0.end < .infinity }
    return ended.enumerated().filter { !$0.element.reported || $0.offset >= ended.count - 2 }.map(\.element)
}

/// The replies in the order in which the sentences were said. The last words of a sentence come in late, and the next
/// one may have started by then: its replies wait here until the one before is over.
public struct RepliesInOrder<Reply> {
    private var current = 0
    private var held: [(sentence: Int, reply: Reply)] = []
    private var over: Set<Int> = []

    public init() {}

    /// Takes a reply for a sentence and gives back what can go out now. `last`: nothing more comes for this sentence, also
    /// when it has no reply because no word was understood. What comes after that is dropped.
    public mutating func add(_ reply: Reply?, of sentence: Int, last: Bool = false) -> [Reply] {
        guard sentence >= current else { return [] }
        if let reply { held.append((sentence, reply)) }
        if last { over.insert(sentence) }
        var ready: [Reply] = []
        while true {
            ready += held.filter { $0.sentence == current }.map(\.reply)
            held.removeAll { $0.sentence == current }
            guard over.remove(current) != nil else { return ready }
            current += 1
        }
    }
}

/// The sentence that a result from `start` to `end` belongs to: the one that it overlaps the most.
public func sentenceHeard(from start: Double, to end: Double, among sentences: [HeardSentence]) -> HeardSentence? {
    var best: (sentence: HeardSentence, overlap: Double)?
    for sentence in sentences {
        let overlap = min(end, sentence.end) - max(start, sentence.begin)
        if overlap > 0, overlap > (best?.overlap ?? 0) { best = (sentence, overlap) }
    }
    return best?.sentence
}

/// How far the results of each recognizer have come in.
public struct ResultProgress {
    private var reached: [String: Double] = [:]

    public init() {}

    public mutating func note(_ language: String, finalizedThrough time: Double) {
        reached[language] = max(reached[language] ?? 0, time)
    }

    /// A time that is rounded to the samples of the recognizer may end a little short.
    public func covers(_ time: Double, languages: [String]) -> Bool {
        languages.allSatisfy { (reached[$0] ?? 0) >= time - 0.02 }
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
///
/// Both ears hear the same sound, so one with far fewer letters lost words, however sure it is: half a second after
/// another sentence, "Open the next tab." came as "to.." and "Close this window please." as "please, please.".
/// This holds for either ear: an ear with fewer than two thirds of the other's letters lost words or heard only noise.
public func surer(_ first: HeardWords, _ second: HeardWords) -> HeardWords {
    guard 3 * first.letters >= 2 * second.letters else { return second }
    guard 3 * second.letters >= 2 * first.letters else { return first }
    return (second.confidence ?? 0) > (first.confidence ?? 0) ? second : first
}

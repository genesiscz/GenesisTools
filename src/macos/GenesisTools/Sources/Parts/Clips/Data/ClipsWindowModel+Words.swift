import Foundation

/// A line of what is said, with every word at its second.
struct ClipsSaidLine: Decodable, Equatable {
    struct Word: Decodable, Equatable { let fromSec: Double; let toSec: Double; let text: String }
    let n: Int
    let fromSec: Double
    let toSec: Double
    var text: String
    var words: [Word]
}

/// What a person corrected last, while the same mistake stands in more places.
struct WordCorrection: Equatable {
    let find: String
    let replace: String
    let more: Int
}

extension ClipsSpoken {
    static func words(of lines: [ClipsSaidLine]) -> [ClipsSpoken] {
        lines.flatMap { line in line.words.map { (line.n, $0) } }.enumerated().map { ClipsSpoken(index: $0, line: $1.0, fromSec: $1.1.fromSec, toSec: $1.1.toSec, text: $1.1.text) }
    }
}

// The lane of the words: a block is opened to type, and the correction goes into the captions, the titles and every effect
// that shows the word.
extension ClipsWindowModel {
    /// What is said in the open clip; nil until it was read.
    var saidLines: [ClipsSaidLine]? { said.flatMap { $0.clip == clipID ? $0.lines : nil } }

    func readWords(_ id: String) async {
        guard let lines = try? await backend.call(ClipsAPI.Words.self, .init(clipId: id)).lines, clipID == id else { return }
        guard said?.clip != id || said?.lines != lines else { return }
        show(lines, of: id)
    }

    private func show(_ lines: [ClipsSaidLine], of id: String) {
        said = (id, lines)
        tellWords()
        if let detail = clip.value, detail.clip.id == id { clip = .loaded(filled(detail)) }
    }

    /// The shared page of the words shows them as this clip has them, also where only the list of the streamer changed one.
    func tellWords() {
        desk?.heard = Dictionary((saidLines ?? []).map { (Int(($0.fromSec * 1000).rounded()), $0.words.map(\.text)) }, uniquingKeysWith: { first, _ in first })
    }

    /// Opens the block of a word on the timeline, with the picture at its second.
    func pick(word index: Int) {
        guard let word = clip.value?.words?.first(where: { $0.index == index }) else { return }
        show((word.fromSec + word.toSec) / 2)
        edit.correction = nil
        edit.word = index
    }

    /// The words of the block that holds this one, as the timeline shows it.
    func block(of index: Int) -> [ClipsSpoken] {
        let words = clip.value?.words ?? []
        return TimelineWords.phrases(words, joins: clip.value?.trim?.joins ?? []).first { $0.words.contains { words[$0].index == index } }.map { Array(words[$0.words]) } ?? []
    }

    /// What a person typed goes into the block of this word. A block can hold the end of one line and the start of the next:
    /// each new word goes into the line of the word that it replaces, and every other word stays as it is.
    func write(_ typed: String, for index: Int) {
        let block = block(of: index), typed = typed.split(whereSeparator: \.isWhitespace).map(String.init), old = block.map(\.text)
        guard !block.isEmpty, typed != old, let saidLines else { return }
        let (was, now) = Self.changed(old, typed), isEach = was.count == now.count
        let near = block[min(max(0, was.isEmpty ? was.lowerBound - 1 : was.lowerBound), block.count - 1)]
        // On screen at once, with the time of the old words shared by the new ones. The service answers with the right one.
        let from = was.isEmpty ? near.toSec : block[was.lowerBound].fromSec, to = was.isEmpty ? near.toSec : block[was.upperBound - 1].toSec
        let share = (to - from) / Double(max(1, now.count))
        let new = now.enumerated().map { place, word -> (line: Int, word: ClipsSaidLine.Word) in
            if isEach { let spoken = block[was.lowerBound + place]; return (spoken.line, .init(fromSec: spoken.fromSec, toSec: spoken.toSec, text: typed[word])) }
            return (near.line, .init(fromSec: from + share * Double(place), toSec: from + share * Double(place + 1), text: typed[word]))
        }
        let touched = Set(block[was].map(\.line) + new.map(\.line)), gone = Set(block[was].map(\.fromSec))
        let lines = saidLines.map { line -> ClipsSaidLine in
            guard touched.contains(line.n) else { return line }
            var line = line
            let kept = line.words.filter { !gone.contains($0.fromSec) }, before = kept.prefix { $0.fromSec < from }
            line.words = before + new.filter { $0.line == line.n }.map(\.word) + kept.dropFirst(before.count)
            line.text = line.words.map(\.text).joined(separator: " ")
            return line
        }
        let fixes = lines.filter { touched.contains($0.n) }.map { ClipsAPI.SetWords.Line(n: $0.n, text: $0.text) }
        let said = Self.difference(old, typed), always = edit.keepsWords
        show(lines, of: clipID ?? "")
        change(said.find.isEmpty ? "Words at \(ClipsTime.fine(from))" : said.replace.isEmpty ? "Remove “\(said.find)”" : "“\(said.find)” to “\(said.replace)”") { [weak self, backend] clip in
            let answer = try await backend.call(ClipsAPI.SetWords.self, .init(clipId: clip, n: fixes[0].n, text: fixes[0].text, also: Array(fixes.dropFirst()), always: always ? true : nil))
            self?.took(answer, of: clip)
            let more = said.replace.isEmpty ? 0 : Self.count(said.find, in: answer.lines)
            self?.edit.correction = more > 0 ? .init(find: said.find, replace: said.replace, more: more) : nil
            return .init(warnings: answer.warnings)
        }
    }

    /// The same mistake in every other place.
    func correctEverywhere() {
        guard let correction = edit.correction else { return }
        edit.correction = nil
        let always = edit.keepsWords
        change("“\(correction.find)” to “\(correction.replace)”, \(Plural.count(correction.more, "time"))") { [weak self, backend] clip in
            let answer = try await backend.call(ClipsAPI.ReplaceWords.self, .init(clipId: clip, find: correction.find, replace: correction.replace, always: always ? true : nil))
            self?.took(answer, of: clip)
            return .init(warnings: answer.warnings)
        }
    }

    func took(_ answer: ClipsAPI.WordsAnswer, of id: String) {
        if clipID == id { show(answer.lines, of: id) }
    }

    /// The part between what two rows of words both begin and end with.
    private static func changed(_ old: [String], _ new: [String]) -> (old: Range<Int>, new: Range<Int>) {
        let head = zip(old, new).prefix { $0 == $1 }.count
        let tail = zip(old.dropFirst(head).reversed(), new.dropFirst(head).reversed()).prefix { $0 == $1 }.count
        return (head..<(old.count - tail), head..<(new.count - tail))
    }

    /// What was wrong and what it is now: one word when only that one is different, also when it stands there twice.
    static func difference(_ old: [String], _ new: [String]) -> (find: String, replace: String) {
        let part = changed(old, new)
        let bare = { (words: ArraySlice<String>) in words.joined(separator: " ").trimmingCharacters(in: .punctuationCharacters) }
        if part.old.count == part.new.count {
            let pairs = Set(zip(old[part.old], new[part.new]).filter { $0 != $1 }.map { [bare([$0]), bare([$1])] })
            if let pair = pairs.first, pairs.count == 1 { return (pair[0], pair[1]) }
        }
        return (bare(old[part.old]), bare(new[part.new]))
    }

    /// How often a word or a phrase is said, whole words only.
    static func count(_ phrase: String, in lines: [ClipsSaidLine]) -> Int {
        // The rule of the service for "the same words".
        let pattern = "(?<![\\p{L}\\p{N}])" + NSRegularExpression.escapedPattern(for: phrase) + "(?![\\p{L}\\p{N}])"
        guard !phrase.isEmpty, let same = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return 0 }
        return lines.reduce(0) { $0 + same.numberOfMatches(in: $1.text, range: NSRange($1.text.startIndex..., in: $1.text)) }
    }

    /// The words of one line: "" shows nothing at that time, and nil brings back what was heard. Every other line stays
    /// as it is, so its words keep the times at which they were heard.
    func write(_ text: String?, to line: ClipsLine, of id: String, as name: String? = nil) {
        guard var shown = clip.value, let place = shown.proposals.firstIndex(where: { $0.id == id }), let param = param(.lines, of: shown.proposals[place]) else { return }
        let proposal = shown.proposals[place], at = ClipsTime.fine(line.fromSec)
        var own = proposal.ownLines.filter { $0.toSec <= line.fromSec + 0.001 || $0.fromSec >= line.toSec - 0.001 }
        if own.count == proposal.ownLines.count { edit.heard[line.fromSec] = line.text }
        if let text { own.append(.init(fromSec: line.fromSec, toSec: line.toSec, text: text)) }
        own.sort { $0.fromSec < $1.fromSec }
        // On screen at once. The answer of the service comes later.
        let now = text ?? edit.heard[line.fromSec] ?? line.text
        shown.proposals[place].tuned = (proposal.tuned ?? [:]).merging([param.id: .lines(own)]) { $1 }
        shown.proposals[place].values?[param.id] = .lines(proposal.allLines.map { $0.fromSec == line.fromSec ? .init(fromSec: $0.fromSec, toSec: $0.toSec, text: now) : $0 }.filter { !$0.text.isEmpty })
        clip = .loaded(filled(shown))
        change(name ?? (text == nil ? "The Words Heard at \(at)" : text == "" ? "Hide the Words at \(at)" : "Words at \(at)")) { [backend] clip in
            try await backend.call(ClipsAPI.Tune.self, .init(clipId: clip, id: id, values: [param.id: .lines(own)]))
        }
    }
}

extension ClipsAPI {
    enum Words: ClipsMethod {
        static let name = "clip.words"
        typealias Params = ClipRef
        struct Result: Decodable { let lines: [ClipsSaidLine] }
    }

    struct WordsAnswer: Decodable { let lines: [ClipsSaidLine]; let warnings: [String] }

    /// Writes a line anew. The captions and every effect that shows its words come out with them, as one step.
    enum SetWords: ClipsMethod {
        static let name = "clip.words.set"
        struct Line: Encodable { let n: Int; let text: String }
        struct Params: Encodable { let clipId: String; let n: Int; let text: String; let also: [Line]; let always: Bool? }
        typealias Result = WordsAnswer
    }

    /// The same word everywhere in the clip.
    enum ReplaceWords: ClipsMethod {
        static let name = "clip.words.replace"
        struct Params: Encodable { let clipId: String; let find: String; let replace: String; let always: Bool? }
        typealias Result = WordsAnswer
    }
}

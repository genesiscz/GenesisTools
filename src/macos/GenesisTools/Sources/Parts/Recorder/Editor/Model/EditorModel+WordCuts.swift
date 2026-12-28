import AVFoundation
import SwiftUI

/// One word of the transcript: its line and its place in it.
struct WordPlace: Comparable, Hashable {
    let line: Int
    let word: Int

    static func < (a: WordPlace, b: WordPlace) -> Bool { (a.line, a.word) < (b.line, b.word) }
}

/// What the words say can go: silence between them, fillers, and words said twice. Each is counted before anything is cut.
struct WordCuts: Equatable {
    enum Kind: String, CaseIterable, Identifiable {
        case pauses, fillers, twice
        var id: String { rawValue }

        var title: String { [.pauses: "Pauses", .fillers: "Filler words", .twice: "Said twice"][self] ?? "" }
        /// The noun of a notice.
        func noun(_ count: Int) -> String {
            switch self {
            case .pauses: Plural.count(count, "pause")
            case .fillers: Plural.count(count, "filler word")
            case .twice: count == 1 ? "1 word said twice" : "\(count) words said twice"
            }
        }
    }

    /// Longer silences between two words are pauses.
    static let overKey = "recorder.words.pauseSeconds"
    /// So much silence stays at each side of a cut pause.
    static let airKey = "recorder.words.airMs"

    /// The stretches of the movie that each kind would take out, only where the edit still plays them.
    private(set) var spans: [Kind: [Range<Int64>]] = [:]
    /// How much of them plays now: a pause can be cut in part already.
    private(set) var playsUs: [Kind: Int64] = [:]

    init(_ lines: [TranscriptLineWords], clips: [EditProject.Clip], over: Double, airMs: Double, level: FillerLevel) {
        let kept = clips.map { $0.fromUs..<max($0.fromUs, $0.toUs) }, us = { (seconds: Double) in Int64((seconds * 1_000_000).rounded()) }
        // How much of a stretch plays now.
        let plays = { (span: Range<Int64>) in kept.reduce(Int64(0)) { $0 + max(0, min($1.upperBound, span.upperBound) - max($1.lowerBound, span.lowerBound)) } }

        var pauses: [Range<Int64>] = [], heard: Double?
        for word in lines.flatMap(\.words).sorted(by: { $0.start < $1.start }) {
            if let end = heard, word.start - end >= over, plays(us(end)..<us(word.start)) >= us(over) {
                let from = us(end + airMs / 1000), to = us(word.start - airMs / 1000)
                if to - from >= 50_000 { pauses.append(from..<to) }
            }
            // Two people can talk at once: silence starts when the last of them stops.
            heard = max(heard ?? word.end, word.end)
        }

        var fillers: [Range<Int64>] = [], twice: [Range<Int64>] = []
        for line in lines {
            var run: Range<Int64>?
            for (at, word) in line.words.enumerated() {
                let span = us(word.start)..<max(us(word.start) + 1, us(word.end))
                if let filler = word.filler, level == .all || filler == .sounds {
                    run = (run?.lowerBound ?? span.lowerBound)..<span.upperBound
                } else if let done = run {
                    fillers.append(done)
                    run = nil
                }
                // A comma between two equal words is a way of speaking ("no, no"), and none is a slip ("že že").
                if at + 1 < line.words.count, word.fold.count > 1, word.fold == line.words[at + 1].fold, word.word.last?.isPunctuation != true {
                    twice.append(span.lowerBound..<max(span.upperBound, us(line.words[at + 1].start)))
                }
            }
            if let run { fillers.append(run) }
        }
        let half = { (span: Range<Int64>) in plays(span) * 2 >= span.upperBound - span.lowerBound }
        spans = [.pauses: pauses, .fillers: fillers.filter(half), .twice: twice.filter(half)]
        playsUs = spans.mapValues { $0.reduce(0) { $0 + plays($1) } }
    }

    func count(_ kind: Kind) -> Int { spans[kind]?.count ?? 0 }
    func seconds(_ kind: Kind) -> Double { Double(playsUs[kind] ?? 0) / 1_000_000 }
}

/// Cutting by the words, and the words that are chosen in the text.
extension EditorModel {
    /// Cuts every one of a kind in one step of Undo.
    func cut(_ kind: WordCuts.Kind, of cuts: WordCuts) {
        let spans = cuts.spans[kind] ?? []
        guard !spans.isEmpty else {
            show("There is nothing to cut: no \(kind.title.lowercased()) in what plays now.", error: false)
            return
        }
        // The engine finds the fillers itself, with the lists and the air of its command.
        if kind == .fillers { return cutFillers() }
        let before = durationUs
        edit(spans.map { .cut(EditOp.Cut(from: EditOpDiff.seconds($0.lowerBound), to: EditOpDiff.seconds($0.upperBound))) }) { [weak self] _, _ in
            guard let self else { return }
            self.show("Cut \(kind.noun(spans.count)), \(Self.seconds(before - self.durationUs)). ⌘Z brings them back.", error: false)
        }
    }

    // MARK: Chosen words

    /// The chosen words that are still there, in the order of the text.
    var picked: [TranscriptLineWords.Word] {
        guard let pickedWords, let lines = lineWords else { return [] }
        return lines.indices.filter { pickedWords.lowerBound.line...pickedWords.upperBound.line ~= $0 }.flatMap { line in
            lines[line].words.enumerated().filter { pickedWords.contains(WordPlace(line: line, word: $0.offset)) }.map(\.element)
        }
    }

    /// The part of the movie that the chosen words take.
    var pickedSpan: Range<Int64>? {
        let words = picked
        guard let first = words.map(\.start).min(), let last = words.map(\.end).max(), last > first else { return nil }
        return Int64((first * 1_000_000).rounded())..<Int64((last * 1_000_000).rounded())
    }

    /// A click on a word chooses it and shows its moment; with Shift every word up to it. A second click takes it back.
    func pick(_ place: WordPlace, extending: Bool) {
        if extending, let pickedWords {
            self.pickedWords = min(pickedWords.lowerBound, place)...max(pickedWords.upperBound, place)
        } else {
            pickedWords = pickedWords == place...place ? nil : place...place
        }
        if selection != .none { selection = .none }
        showPicked()
    }

    func pickLines(_ lines: Range<Int>) {
        let said = lines.filter { line in lineWords.map { $0.indices.contains(line) && !$0[line].words.isEmpty } ?? false }
        guard let first = said.first, let last = said.last, let words = lineWords?[last].words else { return }
        let all = WordPlace(line: first, word: 0)...WordPlace(line: last, word: words.count - 1)
        pickedWords = pickedWords == all ? nil : all
        if selection != .none { selection = .none }
        showPicked()
    }

    private func showPicked() {
        guard !isPlaying, let span = pickedSpan, let at = TimelineMap.outputTime(ofSource: span.lowerBound, in: project) else { return }
        seek(at)
    }

    /// Whether the edit has cut a word out: its middle does not play.
    func isOut(_ word: TranscriptLineWords.Word) -> Bool {
        TimelineMap.outputTime(ofSource: Int64((word.start + word.end) * 500_000), in: project) == nil
    }

    func cutPickedWords() {
        guard let pickedWords, let lines = lineWords, let span = pickedSpan else { return }
        if pickedWords.lowerBound.line == pickedWords.upperBound.line, lines.indices.contains(pickedWords.lowerBound.line) {
            // The service checks that the line still says them there.
            return cutWords(lines[pickedWords.lowerBound.line], picked: pickedWords.lowerBound.word...pickedWords.upperBound.word)
        }
        edit([.cut(EditOp.Cut(from: EditOpDiff.seconds(span.lowerBound), to: EditOpDiff.seconds(span.upperBound)))])
    }

    /// Writes other words in the place of the chosen ones, in the line that they are in.
    func correctPicked(_ words: String) {
        guard let pickedWords, pickedWords.lowerBound.line == pickedWords.upperBound.line, let lines = lineWords, lines.indices.contains(pickedWords.lowerBound.line) else { return }
        let line = lines[pickedWords.lowerBound.line], chosen = pickedWords.lowerBound.word...pickedWords.upperBound.word, start = Int64((line.start * 1_000_000).rounded())
        guard chosen.upperBound < line.words.count, let caption = zoom.captionLines.first(where: { abs($0.fromUs - start) <= 1_000 }) else { return }
        let text = Self.corrected(line.words.map(\.word), chosen, words)
        if let refusal = EditLimits.captionFix.refusal(text) { return show(refusal, error: true) }
        fixCaption(caption, text: text)
    }

    nonisolated static func corrected(_ words: [String], _ chosen: ClosedRange<Int>, _ next: String) -> String {
        (words[..<chosen.lowerBound] + [next.trimmingCharacters(in: .whitespacesAndNewlines)] + words[(chosen.upperBound + 1)...]).filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// Plays only this part of the edit and stops.
    func play(fromUs: Int64, untilUs: Int64) {
        let from = max(0, fromUs), until = min(durationUs, untilUs)
        player.pause()
        seek(from)
        player.play()
        isPlaying = player.rate != 0
        let item = player.currentItem
        Task { @MainActor [weak self] in
            // A hand that seeks away or pauses ends the watch.
            while let self, self.player.rate != 0, self.player.currentItem === item {
                let now = Int64(self.player.currentTime().seconds * 1_000_000)
                if now >= until { return self.togglePlay() }
                if now < from - 500_000 { return }
                try? await Task.sleep(for: .milliseconds(30))
            }
        }
    }
}

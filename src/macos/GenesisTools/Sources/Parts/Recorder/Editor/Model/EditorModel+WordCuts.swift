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
    /// Fillers that stand together are one cut, and each of their words counts.
    private var fillerWords = 0

    init(_ lines: [TranscriptLineWords], clips: [EditProject.Clip], over: Double, airMs: Double, level: FillerLevel) {
        let span = HubPerf.begin("recorder.words.cuts", "\(lines.count) lines")
        defer { span.end() }
        let kept = clips.map { $0.fromUs..<max($0.fromUs, $0.toUs) }, us = { (seconds: Double) in Int64((seconds * 1_000_000).rounded()) }
        // How much of a stretch plays now.
        let plays = { (span: Range<Int64>) in kept.reduce(Int64(0)) { $0 + max(0, min($1.upperBound, span.upperBound) - max($1.lowerBound, span.lowerBound)) } }

        var pauses: [Range<Int64>] = [], heard: Double?
        for word in lines.flatMap(\.words).sorted(by: { $0.start < $1.start }) {
            if let end = heard, word.start - end >= over, plays(us(end)..<us(word.start)) >= us(over) {
                let from = us(end + airMs / 1000), to = us(word.start - airMs / 1000)
                // A part that is cut already can take all the air leaves of it.
                if to - from >= 50_000, plays(from..<to) >= 50_000 { pauses.append(from..<to) }
            }
            // Two people can talk at once: silence starts when the last of them stops.
            heard = max(heard ?? word.end, word.end)
        }

        let half = { (span: Range<Int64>) in plays(span) * 2 >= span.upperBound - span.lowerBound }
        var fillers: [(span: Range<Int64>, words: [Range<Int64>])] = [], twice: [Range<Int64>] = []
        for line in lines {
            var run: (span: Range<Int64>, words: [Range<Int64>])?
            for (at, word) in line.words.enumerated() {
                let span = us(word.start)..<max(us(word.start) + 1, us(word.end))
                if let filler = word.filler, level == .all || filler == .sounds {
                    run = ((run?.span.lowerBound ?? span.lowerBound)..<span.upperBound, (run?.words ?? []) + [span])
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
        let kept50 = fillers.filter { half($0.span) }
        fillerWords = kept50.reduce(0) { $0 + $1.words.filter(half).count }
        spans = [.pauses: pauses, .fillers: kept50.map(\.span), .twice: twice.filter(half)]
        playsUs = spans.mapValues { $0.reduce(0) { $0 + plays($1) } }
    }

    func count(_ kind: Kind) -> Int { kind == .fillers ? fillerWords : spans[kind]?.count ?? 0 }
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
        let own = place...lastPlace(of: place)
        if extending, let pickedWords {
            self.pickedWords = min(pickedWords.lowerBound, own.lowerBound)...max(pickedWords.upperBound, own.upperBound)
        } else {
            pickedWords = pickedWords == own ? nil : own
        }
        if selection != .none { selection = .none }
        showPicked()
    }

    /// A corrected word can stand for several heard ones, and all of them are its time.
    private func lastPlace(of place: WordPlace) -> WordPlace {
        guard let words = lineWords?[place.line].words else { return place }
        let next = words.indices.first { $0 > place.word && !words[$0].isMerged } ?? words.count
        return WordPlace(line: place.line, word: max(place.word, next - 1))
    }

    func pickLines(_ lines: Range<Int>) {
        let said = lines.filter { line in lineWords.map { $0.indices.contains(line) && !$0[line].words.isEmpty } ?? false }
        guard let first = said.first, let last = said.last, let words = lineWords?[last].words else { return }
        let all = WordPlace(line: first, word: 0)...WordPlace(line: last, word: words.count - 1)
        pickedWords = pickedWords == all ? nil : all
        if selection != .none { selection = .none }
        showPicked()
    }

    /// The chosen words as seconds of the source, also while the text of them is read again.
    var pickedSeconds: ClosedRange<Double>? {
        guard lineWords != nil else { return awaitedWords }
        return pickedSpan.map { Double($0.lowerBound) / 1_000_000...Double($0.upperBound) / 1_000_000 }
    }

    /// Chooses the words that are said in these seconds of the source, for a window that shows the words too.
    func pick(seconds: ClosedRange<Double>?) {
        guard let lines = lineWords else { return awaitedWords = seconds }
        awaitedWords = nil
        guard let seconds else { return pickedWords = nil }
        let said = lines.enumerated().flatMap { line, words in words.words.enumerated().filter { seconds.contains(($0.element.start + $0.element.end) / 2) }.map { WordPlace(line: line, word: $0.offset) } }
        guard let first = said.min(), let last = said.max() else { return pickedWords = nil }
        pickedWords = first...last
    }

    private func showPicked() {
        guard !isPlaying, let span = pickedSpan, let at = TimelineMap.outputTime(ofSource: span.lowerBound, in: project) else { return }
        seek(at)
    }

    /// Whether the edit has cut a word out: its middle does not play.
    func isOut(_ word: TranscriptLineWords.Word) -> Bool {
        TimelineMap.outputTime(ofSource: Int64((word.start + word.end) * 500_000), in: project) == nil
    }

    /// Whether the time of some words holds much more than the words: a transcript gives the last word of a line the pause after it,
    /// and "Cut it out" took 4.6 s for one word. Nobody needs half a second for a letter, and a slow word may last a second and a half.
    nonisolated static func takesMore(_ span: Range<Int64>, than said: String) -> Bool {
        span.upperBound - span.lowerBound > max(1_500_000, Int64(said.count) * 250_000)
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
        let text = Self.corrected(line.words.map { $0.isHidden ? "" : $0.reads }, chosen, words)
        if let refusal = EditLimits.captionFix.refusal(text) { return show(refusal, error: true) }
        fixCaption(caption, text: text)
        // The text shows it at once. What the engine says about the line comes after the write, and also when the write failed.
        for index in chosen {
            lineWords?[pickedWords.lowerBound.line].words[index].hidden = nil
            lineWords?[pickedWords.lowerBound.line].words[index].now = index == chosen.lowerBound ? words.trimmingCharacters(in: .whitespacesAndNewlines) : ""
        }
        lineWordsSource = nil
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            self?.readLineWordsIfChanged()
        }
    }

    nonisolated static func corrected(_ words: [String], _ chosen: ClosedRange<Int>, _ next: String) -> String {
        (words[..<chosen.lowerBound] + [next.trimmingCharacters(in: .whitespacesAndNewlines)] + words[(chosen.upperBound + 1)...]).filter { !$0.isEmpty }.joined(separator: " ")
    }

    /// Plays only this part of the edit and stops.
    func play(fromUs: Int64, untilUs: Int64) { play([fromUs..<max(fromUs, untilUs)]) }

    /// Plays these stretches of the edit one after another, in the order of the movie, and stops after the last one.
    /// Each call ends the watch of the one before, or it would stop this play at the old end.
    func play(_ spans: [Range<Int64>]) {
        playWatch?.cancel()
        let parts = Self.playParts(spans, durationUs: durationUs)
        guard let first = parts.first else { return }
        HubMainBusy.measure("recorder.play.stretch")
        player.pause()
        seek(first.lowerBound)
        player.play()
        isPlaying = player.rate != 0
        let item = player.currentItem
        playWatch = Task { @MainActor [weak self] in
            var at = 0
            await self?.arrive(in: first)
            // A hand that seeks away or pauses ends the watch.
            while !Task.isCancelled, let self, self.player.rate != 0, self.player.currentItem === item {
                let now = Int64(self.player.currentTime().seconds * 1_000_000)
                switch Self.playStep(now, parts, at: at) {
                case .wait: try? await Task.sleep(for: .milliseconds(30))
                case .next:
                    at += 1
                    self.seek(parts[at].lowerBound)
                    await self.arrive(in: parts[at])
                case .stop: return self.togglePlay()
                case .gone: return
                }
            }
        }
    }

    /// Until the player is there it still tells the old time, which would read as a hand's seek or as the end of the part.
    private func arrive(in part: Range<Int64>) async {
        for _ in 0..<50 where !Task.isCancelled && !((part.lowerBound - 100_000)..<part.upperBound).contains(Int64(player.currentTime().seconds * 1_000_000)) {
            try? await Task.sleep(for: .milliseconds(20))
        }
    }

    enum PlayStep: Equatable { case wait, next, stop, gone }

    /// What the watch does at `now` while it plays the part `at`.
    nonisolated static func playStep(_ now: Int64, _ parts: [Range<Int64>], at: Int) -> PlayStep {
        if now >= parts[at].upperBound { return at + 1 < parts.count ? .next : .stop }
        return now < parts[at].lowerBound - 500_000 ? .gone : .wait
    }

    /// The stretches inside the movie, with the ones that touch made one.
    nonisolated static func playParts(_ spans: [Range<Int64>], durationUs: Int64) -> [Range<Int64>] {
        spans.reduce(into: []) { parts, span in
            let from = max(0, span.lowerBound), until = min(durationUs, span.upperBound)
            guard until > from else { return }
            if let last = parts.last, from >= last.lowerBound, from <= last.upperBound + 1_000 {
                parts[parts.count - 1] = last.lowerBound..<max(last.upperBound, until)
            } else {
                parts.append(from..<until)
            }
        }
    }
}

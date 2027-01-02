import AppKit
import GenesisKitEditing
import SwiftUI

/// One transcript line as `tools recorder words` prints it: the words as the `cutWords` op splits, folds and times them
/// (src/recorder/lib/edit.ts `transcriptWords`), so the window never splits a line itself.
struct TranscriptLineWords: Decodable, Equatable {
    struct Word: Decodable, Equatable {
        let word: String
        /// The form `cutWords` matches: lowercase, without the punctuation around it.
        let fold: String
        /// Source seconds.
        let start: Double
        let end: Double
        /// Timed from where its letters sit in the line, not by the transcriber.
        let estimated: Bool
        /// The level at which `cutFillers` takes it; nil for every other word.
        var filler: FillerLevel?
        /// What the corrected line says here; "" where the word before says it too. Nil while the line says what was heard.
        var now: String?
        /// The corrected line leaves it out: he says it, and no caption shows it.
        var hidden: Bool?
        /// How the window around writes it (EditorDesk.heard).
        var listed: String?

        /// The word as the text shows it. A cut is made with `word`, which has the time.
        var reads: String { now ?? listed ?? word }
        var isHidden: Bool { hidden == true }
        /// The word before stands for this one too, as "navíc" does for "na" and "víc".
        var isMerged: Bool { now?.isEmpty == true }
    }

    /// Source seconds.
    let start: Double
    let end: Double
    let text: String
    var words: [Word]

    /// With the words of the window around, which only stand for the heard ones when they are as many.
    func written(as heard: [Int: [String]]) -> Self {
        let theirs = heard[Int((start * 1000).rounded())], fits = theirs?.count == words.count
        var line = self
        for index in words.indices { line.words[index].listed = fits ? theirs?[index] : nil }
        return line
    }
}

/// What a read of the transcript's words came from: the cached transcript file's date and the edit's line fixes.
/// Either changing makes the words stale.
struct TranscriptWordsSource: Equatable {
    let written: Date?
    let fixes: EditProject.TranscriptSettings?
}

/// Which filler words "Cut fillers" takes: the sounds only (ehm, hm, um), or also the fillers that are real words
/// (jako, like). The `cutFillers` op's `level`.
enum FillerLevel: String, Codable, CaseIterable, Identifiable {
    case sounds, all
    var id: String { rawValue }

    var title: String {
        switch self {
        case .sounds: "Sounds"
        case .all: "Sounds and words"
        }
    }

    /// The noun of a notice: "filler sounds", "filler sounds and words".
    var noun: String {
        switch self {
        case .sounds: "filler sounds"
        case .all: "filler sounds and words"
        }
    }
}

/// Cut by the transcript: words picked in a caption line, or every filler at once. Both run the TypeScript op through
/// `tools recorder apply` (`cutWords`, `cutFillers`), the same as `tools recorder cut-words|cut-fillers` and the REPL.
extension EditorModel {
    /// Opinionated, so a setting: what Cut fillers takes. The sounds by default, because "jako" and "like" are also
    /// real words; the Captions tab sets it.
    nonisolated static let fillerLevelKey = "recorder.captions.fillerLevel"
    nonisolated static var fillerLevel: FillerLevel {
        UserDefaults.standard.string(forKey: fillerLevelKey).flatMap(FillerLevel.init(rawValue:)) ?? .sounds
    }

    /// What the words come from now: the transcript file's date and the edit's line fixes.
    func transcriptWordsSource() -> TranscriptWordsSource {
        let file = CaptionTrack.cacheURL(video: project.source.video)
        let written = (try? FileManager.default.attributesOfItem(atPath: file.path))?[.modificationDate] as? Date
        return TranscriptWordsSource(written: written, fixes: project.transcript)
    }

    /// Reads every line's words once (and again after a transcription), off the main thread.
    func readLineWords() {
        guard hasTranscript, !isReadingLineWords else { return }
        isReadingLineWords = true
        lineWordsFailure = nil
        let source = transcriptWordsSource()
        let target = FileManager.default.fileExists(atPath: store.url.path) ? store.url.path : project.source.video
        ask("lineWords", recording: target, argv: ["recorder", "words", target]) { [weak self] result in
            guard let self else { return }
            self.isReadingLineWords = false
            let decoded = result.flatMap { data in
                Result { try HubPerf.measure("recorder.words.decode", "\(data.count) bytes") { try JSONDecoder().decode([TranscriptLineWords].self, from: data) } }.mapError { ApplyFailure(reason: $0.localizedDescription) }
            }
            switch decoded {
            case let .success(lines):
                self.lineWords = lines.map { $0.written(as: self.heard) }
                self.lineWordsSource = source
                if let awaited = self.awaitedWords { self.pick(seconds: awaited) }
            case let .failure(failure):
                self.lineWordsFailure = failure.reason
                self.show("The transcript's words did not load: \(failure.reason)", error: true)
            }
        }
    }

    /// The scissors' read of the words: before the first pick, and again when the transcript file was written again
    /// (another transcription) or the edit's line fixes changed since the words were read.
    func readLineWordsIfChanged() {
        guard lineWords == nil || lineWordsSource != transcriptWordsSource() else { return }
        readLineWords()
    }

    /// The words of a caption line, found by its start (the caption track keeps whole microseconds).
    func words(of line: CaptionTrack.Line) -> TranscriptLineWords? {
        lineWords?.first { abs(Int64(($0.start * 1_000_000).rounded()) - line.fromUs) <= 1_000 }
    }

    /// Which place in the line the picked words are, as `cutWords` numbers them: it cuts every run of the same folded
    /// words, so the place is one more than the earlier runs. The folds come from `tools recorder words`.
    nonisolated static func occurrence(of picked: ClosedRange<Int>, in words: [TranscriptLineWords.Word]) -> Int {
        let wanted = words[picked].map(\.fold)
        let earlier = (0..<picked.lowerBound).filter { start in
            start + wanted.count <= words.count && words[start..<(start + wanted.count)].map(\.fold) == wanted
        }
        return earlier.count + 1
    }

    /// The `cutWords` op for the picked words of a line: only that place, so a word the line says twice stays once.
    /// The place goes by its count and by the picked words' times (`from`, `to`): when the transcript changed since the
    /// words were read, the service cuts the words at those times, or refuses when the line no longer says them there.
    nonisolated static func cutWordsOp(_ line: TranscriptLineWords, picked: ClosedRange<Int>) -> String {
        let op: [String: Any] = [
            "op": "cutWords", "at": line.start,
            "words": line.words[picked].map(\.word).joined(separator: " "),
            "occurrence": occurrence(of: picked, in: line.words),
            "from": line.words[picked.lowerBound].start, "to": line.words[picked.upperBound].end,
        ]
        return (try? JSONSerialization.data(withJSONObject: op, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
    }

    func cutWords(_ line: TranscriptLineWords, picked: ClosedRange<Int>) {
        guard !isCuttingTranscript, picked.upperBound < line.words.count else { return }
        let text = line.words[picked].map(\.word).joined(separator: " ")
        isCuttingTranscript = true
        applyOps(Self.cutWordsOp(line, picked: picked)) { [weak self] result in
            guard let self else { return }
            self.isCuttingTranscript = false
            switch result {
            case let .success(saved):
                self.show("Cut “\(text)” (\(String(format: "%.1f s", Double(saved) / 1_000_000))). ⌘Z brings it back.", error: false)
            case let .failure(failure):
                self.show("“\(text)” was not cut: \(failure.reason)", error: true)
                // The words shown may come from an older transcript (a refusal says so): read them again.
                self.readLineWords()
            }
        }
    }

    /// Cuts every filler of the transcript in one undo step, at the level the Captions tab sets.
    func cutFillers() {
        guard !isCuttingTranscript else { return }
        let level = Self.fillerLevel
        isCuttingTranscript = true
        applyOps(#"{"op":"cutFillers","level":"\#(level.rawValue)"}"#) { [weak self] result in
            guard let self else { return }
            self.isCuttingTranscript = false
            switch result {
            case let .success(saved) where saved > 0:
                self.show("Cut \(String(format: "%.1f s", Double(saved) / 1_000_000)) of \(level.noun). ⌘Z brings them back.", error: false)
            case .success:
                self.show("No \(level.noun) were found in the kept movie.", error: false)
            case let .failure(failure):
                self.show("No fillers were cut: \(failure.reason)", error: true)
            }
        }
    }
}

/// The fillers row of the Captions tab: which fillers, and the button that cuts them all.
struct FillerCutRow: View {
    @Bindable var model: EditorModel
    @AppStorage(EditorModel.fillerLevelKey) private var level: FillerLevel = .sounds

    var body: some View {
        let _ = RenderProbe.hit("recorder.fillerCutRow")
        VStack(alignment: .leading, spacing: 6) {
            SectionLabel(text: "Cut filler words")
            GenSegmentedTabs("Fillers", items: FillerLevel.allCases.map { .init($0, $0.title) }, selection: $level,
                             minSegmentWidth: 60, identifier: "recorder.captions.fillerLevel", fillsWidth: true)
                .instantTooltip("Sounds: ehm, hm, um, uh. Sounds and words: also jako, jakože and like, which are real words too")
            PageKey(model.isCuttingTranscript ? "Cutting…" : "Cut fillers", symbol: "scissors",
                    tooltip: "Cut every \(level == .sounds ? "filler sound" : "filler sound and word") of the transcript in one step; ⌘Z brings them back",
                    fullWidth: true, identifier: "recorder.captions.cutFillers") { model.cutFillers() }
                .disabled(model.isCuttingTranscript)
        }
        .padding(.bottom, 4)
    }
}

/// The words did not load: what went wrong, and another try.
struct LineWordsFailed: View {
    let model: EditorModel
    let reason: String

    var body: some View {
        let _ = RenderProbe.hit("recorder.lineWordsFailed")
        FailureInline(message: reason, outcome: "The words did not load", action: "Read the words of the transcript", area: "recorder", identifier: "recorder.words.failure", retry: { model.readLineWords() })
    }
}

/// The scissors of a caption line: a popover with the line's words to pick and cut.
struct CaptionLineCutButton: View {
    let model: EditorModel
    let line: CaptionTrack.Line
    @State private var open = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionLineCutButton")
        IconButton(systemName: "scissors", tooltip: "Cut words of this line", size: 10) {
            model.readLineWordsIfChanged()
            HubMainBusy.measure("recorder.wordCut.open")
            open = true
        }
        .popover(isPresented: $open, arrowEdge: .leading) {
            TranscriptWordPicker(model: model, line: line) { open = false }
        }
    }
}

/// A line's words as chips: a click picks a word, a Shift-click picks every word up to it; Cut sends `cutWords` for
/// that place of the words only.
struct TranscriptWordPicker: View {
    let model: EditorModel
    let line: CaptionTrack.Line
    let close: () -> Void
    @State private var picked: ClosedRange<Int>?

    init(model: EditorModel, line: CaptionTrack.Line, picked: ClosedRange<Int>? = nil, close: @escaping () -> Void) {
        self.model = model
        self.line = line
        self.close = close
        _picked = State(initialValue: picked)
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.transcriptWordPicker")
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Cut words of this line").font(.system(size: 13, weight: .semibold))
                Text(verbatim: TimelineMap.outputTime(ofSource: line.fromUs, in: model.project).map { "At \(formatClock($0, tenths: true)). Click a word; Shift-click picks every word up to it." }
                     ?? "This line is in a part that was cut.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let words = model.words(of: line) {
                WordChips(words.words.map(\.word), hint: "Picks this word to cut; with Shift, every word up to it", picked: $picked)
                if let picked, words.words[picked].contains(where: \.estimated) {
                    Text("These times are estimated from the letters of the line; play the cut to check it.")
                        .font(.system(size: 10.5)).foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack {
                    Spacer()
                    Button("Cancel") { close() }
                        .keyboardShortcut(.cancelAction)
                    Button(role: .destructive) {
                        if let picked { model.cutWords(words, picked: picked) }
                        close()
                    } label: {
                        Text(verbatim: picked.map { "Cut “\(words.words[$0].map(\.word).joined(separator: " "))”" } ?? "Cut")
                            .lineLimit(1)
                    }
                    .disabled(picked == nil || model.isCuttingTranscript)
                    .accessibilityIdentifier("recorder.captions.cutWords")
                }
            } else if !model.isReadingLineWords, let failure = model.lineWordsFailure, model.lineWords == nil {
                LineWordsFailed(model: model, reason: failure)
            } else if model.isReadingLineWords || model.lineWords == nil {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("Reading the line's words…").font(.system(size: 11.5)).foregroundStyle(.secondary)
                }
            } else {
                Text("The transcript has no words for this line; transcribe the movie again.")
                    .font(.system(size: 11.5)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(12)
        .frame(width: 320, alignment: .leading)
    }
}

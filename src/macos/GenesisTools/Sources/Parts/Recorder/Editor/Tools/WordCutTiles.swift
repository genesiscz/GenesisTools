import SwiftUI

/// What the words say can go, as large counts; a click cuts all of one kind. A kind with nothing to cut has no tile.
struct WordCutTiles: View {
    let model: EditorModel
    let cuts: WordCuts?
    /// The page of the pieces has the split among them.
    var hasSplit = false

    private struct Tile: Identifiable {
        let id: String
        let title: String
        let kind: WordCuts.Kind?
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.wordCutTiles")
        let found = cuts.map(Self.found) ?? WordCuts.Kind.allCases
        if found.isEmpty { calm } else { row((hasSplit ? [Tile(id: "split", title: "Split here", kind: nil)] : []) + found.map { Tile(id: $0.rawValue, title: $0.title, kind: $0) }) }
    }

    static func found(_ cuts: WordCuts) -> [WordCuts.Kind] { WordCuts.Kind.allCases.filter { cuts.count($0) > 0 } }

    private var calm: some View {
        // One column: the head of a page lays its parts over each other.
        VStack(alignment: .leading, spacing: 6) {
            if hasSplit { WideButton(title: "Split at the playhead", systemImage: "scissors") { model.splitAtPlayhead() }.instantTooltip("Splits the piece under the playhead in two (S)") }
            Label("Nothing to cut: no long pause, no filler, no slip", systemImage: "checkmark").font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(.black.opacity(0.7))
                .accessibilityIdentifier("recorder.words.nothing")
        }
    }

    private func row(_ tiles: [Tile]) -> some View {
        ToolTiles(tiles, chosen: nil, columns: max(2, tiles.count), height: 50, title: \.title, pick: { tile in
            guard let kind = tile.kind else { return model.splitAtPlayhead() }
            guard let cuts else {
                if model.lineWordsFailure != nil, !model.isReadingLineWords { return model.readLineWords() }
                return model.show("The words are not read yet.", error: false)
            }
            model.cut(kind, of: cuts)
        }) { tile in
            if let kind = tile.kind {
                if let cuts {
                    Text(verbatim: Self.count(kind, cuts)).font(.system(size: 21, weight: .heavy, design: .rounded)).foregroundStyle(.white)
                } else if model.lineWordsFailure != nil, !model.isReadingLineWords {
                    // The read failed: no spinner that never ends. A click reads again.
                    Image(systemName: "arrow.clockwise").font(.system(size: 18, weight: .bold)).foregroundStyle(.white)
                } else {
                    ProgressView().controlSize(.small).environment(\.colorScheme, .dark)
                }
            } else {
                Image(systemName: "scissors").font(.system(size: 20, weight: .bold)).foregroundStyle(ToolNames[.cut].color)
            }
        }
        .disabled(model.isCuttingTranscript)
    }

    /// Silence is a length, words are a number.
    static func count(_ kind: WordCuts.Kind, _ cuts: WordCuts) -> String {
        guard kind == .pauses else { return "\(cuts.count(kind))×" }
        let seconds = cuts.seconds(kind)
        return seconds < 10 ? "\(NumberWords.plain(seconds, 1)) s" : "\(Int(seconds.rounded())) s"
    }
}

/// The three kinds with their numbers, and what each would cut.
struct WordCutValues: View {
    let model: EditorModel
    let cuts: WordCuts?
    @AppStorage(WordCuts.overKey) private var over = 0.6
    @AppStorage(WordCuts.airKey) private var airMs = 80.0
    @AppStorage(EditorModel.fillerLevelKey) private var level: FillerLevel = .sounds

    var body: some View {
        let _ = RenderProbe.hit("recorder.wordCutValues")
        ToolSection("Cut by words") {
            HStack(spacing: 8) {
                ToolSlider("Pauses over", over, in: 0.2...3, step: 0.05, id: "recorder.words.pauseSeconds", spoken: "Pauses longer than", words: NumberWords.seconds) { over = $0 }
                key(.pauses)
            }
            ToolSlider("Air at a cut", airMs, in: 0...300, step: 10, id: "recorder.words.air", help: "So much silence stays before and after a cut pause, so that no word is clipped", words: NumberWords.ms) { airMs = $0 }
            ToolLine("Fillers") {
                GenSegmentedTabs("Fillers", items: [.init(FillerLevel.sounds, "ehm, um"), .init(.all, "and jako, like")], selection: $level, minSegmentWidth: 50, identifier: "recorder.captions.fillerLevel")
                    .instantTooltip("The second one also takes fillers that are real words")
                key(.fillers)
            }
            ToolLine("Said twice") {
                Text(verbatim: "a slip, as in \u{201C}the the\u{201D}").font(.system(size: 12)).foregroundStyle(RecorderPalette.dim).lineLimit(1)
                key(.twice)
            }
        }
    }

    private func key(_ kind: WordCuts.Kind) -> some View {
        let count = cuts?.count(kind) ?? 0
        return Button { cuts.map { model.cut(kind, of: $0) } } label: { Text(verbatim: count == 0 ? "None" : "Cut \(count)").frame(minWidth: 34) }.buttonStyle(EditorKeyStyle(height: 28))
            .disabled(count == 0 || model.isCuttingTranscript)
            .accessibilityLabel(count == 0 ? "\(kind.title), none" : "Cut \(kind.noun(count))").accessibilityIdentifier("recorder.words.cut.\(kind.rawValue)")
            .padding(.vertical, 2)
    }
}

/// Counts what the words say can go, with the numbers that a person set, and reads the words when it appears.
struct WithWordCuts<Content: View>: View {
    let model: EditorModel
    @ViewBuilder let content: (WordCuts?) -> Content
    @AppStorage(WordCuts.overKey) private var over = 0.6
    @AppStorage(WordCuts.airKey) private var airMs = 80.0
    @AppStorage(EditorModel.fillerLevelKey) private var level: FillerLevel = .sounds

    var body: some View {
        let _ = RenderProbe.hit("recorder.withWordCuts")
        content(model.lineWords.map { WordCuts($0, clips: model.project.clips, over: over, airMs: airMs, level: level) })
            .onChange(of: model.project.transcript, initial: true) { if model.hasTranscript { model.readLineWordsIfChanged() } }
            // A transcription from outside the window writes the words without a change of the edit.
            .onChange(of: model.hasTranscript) { _, has in if has { model.readLineWordsIfChanged() } }
            .onChange(of: model.lineWords == nil) { _, isGone in if isGone, model.hasTranscript { model.readLineWordsIfChanged() } }
    }
}

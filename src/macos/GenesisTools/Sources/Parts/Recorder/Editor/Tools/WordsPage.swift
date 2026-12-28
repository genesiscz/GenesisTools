import SwiftUI

/// What is said: the words, to correct them and to cut by them. A correction here is in the captions too.
struct WordsPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        WithWordCuts(model: model) { cuts in
            ToolPage(.words, says: Self.says(model)) {
                if model.hasTranscript { WordCutTiles(model: model, cuts: cuts) } else { TranscribeRow(model: model) }
            } chosen: {
                if model.hasTranscript {
                    if model.pickedSpan != nil {
                        PickedWords(model: model)
                    } else {
                        ToolSection { InspectorNote("Choose a word in the text to cut it out, hear it or correct it. With Shift you choose every word up to it.") }
                    }
                    WordCutValues(model: model, cuts: cuts)
                    ToolSection { ReplaceWordsRow(model: model) }
                } else {
                    ToolSection { InspectorNote("The words come from the sound once. After that you can cut the movie by its text.") }
                }
            }
        }
    }

    static func says(_ model: EditorModel) -> String {
        guard model.hasTranscript else { return "No words yet" }
        guard let lines = model.lineWords else { return CaptionLineRows.count(model) }
        return Plural.count(lines.reduce(0) { $0 + $1.words.count }, "word")
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.words, key: RecorderTools.key(.words), says: { _ in says(model) }, list: { _ in AnyView(WordsList(model: model)) }) { AnyView(WordsPage(model: model, context: $0)) }
    }
}

/// The text of the movie, or its lines one by one: a line can be typed over and hidden from the captions.
private struct WordsList: View {
    @Bindable var model: EditorModel
    @AppStorage("recorder.words.asLines") private var asLines = false

    var body: some View {
        if model.hasTranscript {
            ToolSection("What is said") {
                if asLines { CaptionLineRows(model: model) } else { TranscriptPaper(model: model) }
            } trailing: {
                GenSegmentedTabs("What is said", items: [.init(false, "Text"), .init(true, "Lines")], selection: $asLines, minSegmentWidth: 40, identifier: "recorder.words.asLines")
            }
        }
    }
}

/// The chosen words: what he says there, and what can be done with them.
private struct PickedWords: View {
    @Bindable var model: EditorModel

    var body: some View {
        let words = model.picked, isOneLine = model.pickedWords.map { $0.lowerBound.line == $0.upperBound.line } ?? false
        if let span = model.pickedSpan {
            let isOut = words.allSatisfy(model.isOut)
            ToolSection(words.count == 1 ? "This word" : "These \(words.count) words") {
                if isOneLine {
                    InspectorTextField("He says", value: words.map(\.word).joined(separator: " "), move: { _ in }, settle: { model.correctPicked($0) })
                        .accessibilityIdentifier("recorder.words.says").instantTooltip("Type what is really said there. The captions say it too")
                } else {
                    Text(verbatim: words.map(\.word).joined(separator: " ")).font(.system(size: 13, weight: .semibold)).foregroundStyle(RecorderPalette.text).lineLimit(3)
                }
                HStack(spacing: 8) {
                    if isOut {
                        Button { model.bringBack(fromUs: span.lowerBound, toUs: span.upperBound) } label: { Label("Put it back", systemImage: "arrow.uturn.backward") }
                            .buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("The movie plays there again").accessibilityIdentifier("recorder.words.back")
                    } else {
                        Button { model.cutPickedWords() } label: { Label("Cut it out", systemImage: "scissors") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).disabled(model.isCuttingTranscript)
                            .instantTooltip("Takes these words out of the movie (⌫)").accessibilityIdentifier("recorder.words.cut")
                        Button { listen(span) } label: { Label("Listen", systemImage: "play.fill") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("Plays only these words")
                            .accessibilityIdentifier("recorder.words.listen")
                    }
                }
                .padding(.vertical, 3)
                if words.contains(where: \.estimated) { InspectorNote("The times of these words are estimated from their letters. Listen before you cut.") }
            } trailing: { Text(verbatim: isOut ? "cut out" : "\(model.shownStart(span)), \(EditorModel.seconds(span.upperBound - span.lowerBound))") }
        }
    }

    private func listen(_ span: Range<Int64>) {
        let spans = TimelineMap.outputSpans(fromUs: span.lowerBound, toUs: span.upperBound, in: model.project)
        if let first = spans.first, let last = spans.last { model.play(fromUs: first.fromUs, untilUs: last.toUs) }
    }
}

extension EditorModel {
    /// "0:12.4", where a part of the movie starts to play.
    func shownStart(_ span: Range<Int64>) -> String {
        TimelineMap.outputSpans(fromUs: span.lowerBound, toUs: span.upperBound, in: project).first.map { shownClock($0.fromUs, tenths: true) } ?? "cut out"
    }
}

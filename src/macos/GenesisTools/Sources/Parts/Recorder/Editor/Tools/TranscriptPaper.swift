import SwiftUI

/// Everything that is said, as a text to work with: a click chooses a word, and what is cut out is struck through.
struct TranscriptPaper: View {
    @Bindable var model: EditorModel
    @AppStorage(EditorModel.fillerLevelKey) private var level: FillerLevel = .sounds

    static let ink = Color(red: 0.09, green: 0.085, blue: 0.075)

    /// The lines of a transcript are as short as a caption. A paragraph ends where he stops to talk, and a long one at the
    /// end of a sentence.
    static func paragraphs(_ lines: [TranscriptLineWords]) -> [Range<Int>] {
        var paragraphs: [Range<Int>] = [], from = 0, words = 0
        for at in lines.indices {
            words += lines[at].words.count
            let next = at + 1, ends = lines[at].text.last.map { ".!?\u{2026}".contains($0) } ?? false
            if next == lines.count || lines[next].start - lines[at].end > 1 || words >= 70 || (ends && words >= 22) {
                paragraphs.append(from..<next)
                (from, words) = (next, 0)
            }
        }
        return paragraphs
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.transcriptPaper")
        if let lines = model.lineWords {
            LazyVStack(alignment: .leading, spacing: 13) {
                ForEach(Self.paragraphs(lines), id: \.lowerBound) { paragraph($0, lines).equatable() }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 15)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolNames[.captions].color, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .environment(\.colorScheme, .light)
        } else if !model.isReadingLineWords, let failure = model.lineWordsFailure {
            LineWordsFailed(model: model, reason: failure)
        } else {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 90)
        }
    }

    /// What one paragraph shows, as values: a choice draws again only the paragraphs whose words changed.
    private func paragraph(_ lines: Range<Int>, _ all: [TranscriptLineWords]) -> PaperParagraph {
        let picked = model.pickedWords, placed = TimelineMap.placed(model.project)
        // The time of the first word that plays: a paragraph can start in a part that is cut out.
        let first = lines.lazy.flatMap { all[$0].words }.first { !model.isOut($0) }
        let words = lines.flatMap { line in
            all[line].words.indices.filter { !all[line].words[$0].isMerged }.map { index -> PaperParagraph.Word in
                let word = all[line].words[index], place = WordPlace(line: line, word: index)
                return .init(place: place, word: word, plays: TimelineMap.outputTime(ofSource: Int64(word.start * 1_000_000), placed: placed),
                             isOut: model.isOut(word), isPicked: picked?.contains(place) == true,
                             isFiller: word.filler.map { level == .all || $0 == .sounds } ?? false)
            }
        }
        return PaperParagraph(lines: lines, plays: first.flatMap { TimelineMap.outputTime(ofSource: Int64(($0.start + $0.end) * 500_000), in: model.project) },
                              words: words, pickAll: { model.pickLines(lines) }, pick: { model.pick($0, extending: NSEvent.modifierFlags.contains(.shift)) })
    }
}

struct PaperParagraph: View, Equatable {
    struct Word: Equatable {
        let place: WordPlace
        let word: TranscriptLineWords.Word
        let plays: Int64?
        let isOut: Bool
        let isPicked: Bool
        let isFiller: Bool
    }

    let lines: Range<Int>
    let plays: Int64?
    let words: [Word]
    /// They act on the model and take no part in the comparison.
    let pickAll: () -> Void
    let pick: (WordPlace) -> Void

    nonisolated static func == (a: PaperParagraph, b: PaperParagraph) -> Bool {
        a.lines == b.lines && a.plays == b.plays && a.words == b.words
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.paperParagraph")
        HStack(alignment: .top, spacing: 8) {
            LiveButton(tooltip: "Choose all of it", pressable: true, action: pickAll) {
                Text(verbatim: plays.map { formatClock($0) } ?? "cut").font(.system(size: 11.5, weight: .semibold, design: .rounded).monospacedDigit()).foregroundStyle(TranscriptPaper.ink.opacity(0.55))
                    .frame(width: 38, alignment: .leading).padding(.top, 4)
            }
            .accessibilityLabel("Words from \(plays.map { formatClock($0) } ?? "a part that is cut out")")
            .accessibilityIdentifier("recorder.words.lines.\(lines.lowerBound)")
            WrapLayout(spacing: 0, lineSpacing: 1) {
                ForEach(words, id: \.place) { item in
                    PaperWord(word: item.word, plays: item.plays, isOut: item.isOut, isPicked: item.isPicked, isFiller: item.isFiller) { pick(item.place) }
                        .accessibilityIdentifier("recorder.words.\(item.place.line).\(item.place.word)")
                }
            }
        }
        .contentShape(Rectangle())
        .liveRow(selected: words.contains(where: \.isPicked))
    }
}

private struct PaperWord: View {
    let word: TranscriptLineWords.Word
    /// Where it is heard in the edited movie; nil when it is cut out.
    let plays: Int64?
    let isOut: Bool
    let isPicked: Bool
    let isFiller: Bool
    let pick: () -> Void
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.paperWord")
        let ink = TranscriptPaper.ink
        // lint-rules-ignore: live with its paragraph, whose outer view has the `.liveRow`
        LiveButton(tooltip: nil, pressable: true, action: pick) {
            Text(verbatim: word.reads)
                .font(.system(size: 14, weight: .semibold))
                .italic(word.isHidden)
                .strikethrough(isOut, color: isPicked ? .white.opacity(0.8) : ink.opacity(0.5))
                .foregroundStyle(isPicked ? .white : ink.opacity(isOut ? 0.42 : word.isHidden ? 0.6 : 1))
                .overlay(alignment: .bottom) {
                    if isFiller, !isPicked, !isOut { Line().stroke(ink.opacity(0.55), style: StrokeStyle(lineWidth: 1.5, dash: [3.5, 2.5])).frame(height: 1.5).offset(y: 2) }
                }
                .padding(.horizontal, 2.5)
                .padding(.vertical, 2.5)
                .background(isPicked ? ink : ink.opacity(isPointed ? 0.12 : 0), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .contentShape(Rectangle())
        }
        .onHover { isPointed = $0 }
        .accessibilityLabel([word.reads, plays.map { formatClock($0) }].compactMap { $0 }.joined(separator: ", "))
        .accessibilityValue([isOut ? "cut out" : nil, word.isHidden ? "not in the captions" : nil, isFiller ? "a filler" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path { Path { $0.move(to: CGPoint(x: rect.minX, y: rect.midY)); $0.addLine(to: CGPoint(x: rect.maxX, y: rect.midY)) } }
    }
}

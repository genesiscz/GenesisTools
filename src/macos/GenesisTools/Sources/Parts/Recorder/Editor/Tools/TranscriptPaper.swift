import SwiftUI

/// Everything that is said, as a text to work with: a click chooses a word, and what is cut out is struck through.
struct TranscriptPaper: View {
    @Bindable var model: EditorModel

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
        if let lines = model.lineWords {
            LazyVStack(alignment: .leading, spacing: 13) {
                ForEach(Self.paragraphs(lines), id: \.lowerBound) { PaperParagraph(model: model, lines: $0, all: lines) }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 15)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolNames[.captions].color, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            .environment(\.colorScheme, .light)
        } else {
            ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 90)
        }
    }
}

private struct PaperParagraph: View {
    let model: EditorModel
    let lines: Range<Int>
    let all: [TranscriptLineWords]
    @AppStorage(EditorModel.fillerLevelKey) private var level: FillerLevel = .sounds

    var body: some View {
        // The time of the first word that plays: a paragraph can start in a part that is cut out.
        let picked = model.pickedWords, first = lines.lazy.flatMap { all[$0].words }.first { !model.isOut($0) }
        let plays = first.flatMap { TimelineMap.outputTime(ofSource: Int64(($0.start + $0.end) * 500_000), in: model.project) }
        HStack(alignment: .top, spacing: 8) {
            LiveButton(tooltip: "Choose all of it", action: { model.pickLines(lines) }) {
                Text(verbatim: plays.map { shownClock($0) } ?? "cut").font(.system(size: 11.5, weight: .semibold, design: .rounded).monospacedDigit()).foregroundStyle(TranscriptPaper.ink.opacity(0.55))
                    .frame(width: 38, alignment: .leading).padding(.top, 4)
            }
            .accessibilityLabel("Words from \(plays.map { shownClock($0) } ?? "a part that is cut out")")
            .accessibilityIdentifier("recorder.words.lines.\(lines.lowerBound)")
            WrapLayout(spacing: 0, lineSpacing: 1) {
                ForEach(lines.flatMap { line in all[line].words.indices.map { WordPlace(line: line, word: $0) } }, id: \.self) { place in
                    let word = all[place.line].words[place.word]
                    PaperWord(word: word, isOut: model.isOut(word), isPicked: picked?.contains(place) == true, isFiller: isFiller(word)) { model.pick(place, extending: NSEvent.modifierFlags.contains(.shift)) }
                        .accessibilityIdentifier("recorder.words.\(place.line).\(place.word)")
                }
            }
        }
        .rowLive(true)
    }

    private func isFiller(_ word: TranscriptLineWords.Word) -> Bool { word.filler.map { level == .all || $0 == .sounds } ?? false }
}

private struct PaperWord: View {
    let word: TranscriptLineWords.Word
    let isOut: Bool
    let isPicked: Bool
    let isFiller: Bool
    let pick: () -> Void
    @State private var isPointed = false

    var body: some View {
        let ink = TranscriptPaper.ink
        // lint-rules-ignore: a word of the text, in a lazy list of lines
        Button(action: pick) {
            Text(verbatim: word.word)
                .font(.system(size: 14, weight: .semibold))
                .strikethrough(isOut, color: isPicked ? .white.opacity(0.8) : ink.opacity(0.5))
                .foregroundStyle(isPicked ? .white : ink.opacity(isOut ? 0.42 : 1))
                .overlay(alignment: .bottom) {
                    if isFiller, !isPicked, !isOut { Line().stroke(ink.opacity(0.55), style: StrokeStyle(lineWidth: 1.5, dash: [3.5, 2.5])).frame(height: 1.5).offset(y: 2) }
                }
                .padding(.horizontal, 2.5)
                .padding(.vertical, 2.5)
                .background(isPicked ? ink : ink.opacity(isPointed ? 0.12 : 0), in: RoundedRectangle(cornerRadius: 5, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .accessibilityLabel(word.word)
        .accessibilityValue([isOut ? "cut out" : nil, isFiller ? "a filler" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(isPicked ? .isSelected : [])
    }

    private struct Line: Shape {
        func path(in rect: CGRect) -> Path { Path { $0.move(to: CGPoint(x: rect.minX, y: rect.midY)); $0.addLine(to: CGPoint(x: rect.maxX, y: rect.midY)) } }
    }
}

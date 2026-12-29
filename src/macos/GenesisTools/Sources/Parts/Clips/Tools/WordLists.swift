import GenesisKit
import GenesisKitEditing
import SwiftUI

/// What a person looks through once in a clip: words that may be wrong, and what was taken out.
struct WordLists: View {
    let model: ClipsWindowModel
    /// The page of the recording editor has the cuts and says itself what a click on a word does.
    var isAlone = true
    @State private var doubts: [WordDoubts.Doubt]?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wordLists")
        let out = model.takenOut
        // No Group: while all three parts are empty it holds no view, and then its task never ran, so the doubts were never read.
        VStack(alignment: .leading, spacing: 0) {
            if let doubts, !doubts.isEmpty {
                ToolSection("Right words?") {
                    // lint-rules-ignore: short list (at most six words)
                    ForEach(doubts) { DoubtRow(model: model, doubt: $0) { read() } }
                }
            }
            if isAlone, !out.isEmpty {
                ToolSection("Taken out") {
                    // lint-rules-ignore: short list (the cuts of one clip)
                    ForEach(out, id: \.join.id) { cut in
                        WordRow(model: model, at: cut.join.from, words: cut.words.isEmpty ? "Nobody speaks" : cut.words, isPale: cut.words.isEmpty) {
                            Text(verbatim: ClipsWindowModel.seconds(cut.join.length)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second))
                            Button("Back") { model.close(cut.join) }.buttonStyle(.clipsKey()).instantTooltip("It plays again")
                        }
                    }
                }
            }
            if isAlone, doubts?.isEmpty ?? true, model.audience?.words.isEmpty ?? true, out.isEmpty, model.chosenWord == nil, model.clip.value?.words?.isEmpty == false {
                ToolSection { Text("Click a word beside the clip to correct it, to cut it or to beep it. With ⇧ you choose all words up to the next one.").font(ClipsFont.read()).lineSpacing(1.5).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
            }
        }
        .task(id: Seen(words: model.clip.value?.words, played: model.playedSeconds)) { read() }
    }

    private struct Seen: Equatable { let words: [ClipsSpoken]?; let played: Double? }

    private func read() {
        let span = HubPerf.begin("clips.words.doubts", "\(model.clip.value?.words?.count ?? 0) words")
        defer { span.end() }
        let words = (model.clip.value?.words ?? []).filter { model.plays(($0.fromSec + $0.toSec) / 2) }
        doubts = WordDoubts.find(in: words, language: model.clip.value?.clip.language, defaults: model.defaults)
    }
}

/// When, which words, and what can be done with them. A click goes there.
private struct WordRow<Keys: View>: View {
    let model: ClipsWindowModel
    let at: Double
    let words: String
    var isPale = false
    @ViewBuilder let keys: Keys
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wordRow")
        HStack(spacing: 8) {
            // lint-rules-ignore: short list (the doubtful and the taken out words of one clip)
            Button { model.show(at) } label: {
                HStack(spacing: 10) {
                    Text(verbatim: ClipsTime.clock(at)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).frame(width: 32, alignment: .leading).fixedSize()
                    Text(verbatim: words).font(ClipsFont.label(13.5)).foregroundStyle(skin(isPale ? .second : .text)).lineLimit(1)
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .instantTooltip("Go there")
            keys
        }
        .frame(minHeight: 34)
    }
}

/// A word that the dictionary does not have, in a field: a person writes the right one, or says that it is right.
private struct DoubtRow: View {
    let model: ClipsWindowModel
    let doubt: WordDoubts.Doubt
    let done: () -> Void
    @State private var typed = ""
    @FocusState private var types: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.doubtRow")
        let isChanged = typed.trimmingCharacters(in: .whitespaces) != doubt.text && !typed.trimmingCharacters(in: .whitespaces).isEmpty
        HStack(spacing: 8) {
            Button { model.choose(ItemRef(kind: ClipsKind.word, id: String(doubt.word.index))) } label: {
                Text(verbatim: ClipsTime.clock(doubt.word.fromSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).frame(width: 32, height: 34, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain).instantTooltip("Hear it")
            TextField(doubt.text, text: $typed).textFieldStyle(.plain).font(ClipsFont.label(14)).foregroundStyle(skin(.text)).focused($types)
                .padding(.horizontal, 10).frame(height: 32)
                .background(skin(.text).opacity(0.075), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay { if types { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(ToolNames[.words].color, lineWidth: 2) } }
                .onSubmit { if isChanged { write() } }
                .onExitCommand { (typed, types) = (doubt.text, false) }
                .accessibilityLabel("What he says at \(ClipsTime.clock(doubt.word.fromSec))")
            if doubt.count > 1 { Text(verbatim: "\(doubt.count)×").font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)) }
            if isChanged {
                Button("Correct") { write() }.buttonStyle(.clipsKey(.main)).instantTooltip(doubt.count > 1 ? "At all \(doubt.count) places" : "In the captions and in every effect that shows it")
            } else {
                Button("Right") {
                    WordDoubts.isRight(doubt.text, defaults: model.defaults)
                    done()
                }
                .buttonStyle(.clipsKey()).instantTooltip("He says exactly this. The word is never asked for again")
            }
        }
        .frame(minHeight: 36)
        .onAppear { typed = doubt.text }
    }

    private func write() {
        model.replace(words: doubt.text, with: typed.trimmingCharacters(in: .whitespaces))
        types = false
    }
}

extension ClipsWindowModel {
    /// What a person cut out inside the clip, with what is said there.
    var takenOut: [(join: ClipsJoin, words: String)] {
        joins.filter { $0.isOpen && clip.value?.trim?.own($0) != nil }.map { join in
            (join, (clip.value?.words ?? []).filter { join.from <= ($0.fromSec + $0.toSec) / 2 && ($0.fromSec + $0.toSec) / 2 < join.to }.map(\.text).joined(separator: " "))
        }
    }
}

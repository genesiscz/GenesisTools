import SwiftUI

/// What he says. The page is the one of the recording editor: the text, the cuts by its words, the way back. A clip adds what only
/// a clip has: words that may be wrong, rude words, and a correction that goes on into the captions, the title and every effect.
struct WordsPage: View {
    let model: ClipsWindowModel
    let shared: EditorTool?
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsPage")
        if let shared, model.hasText {
            let extras = ["words.chosen": AnyView(ChosenInClip(model: model)), "words": AnyView(WordsOfClip(model: model))]
            shared.page(context).environment(\.toolExtras, extras.merging(InEveryShape.head(model, "A cut or a correction here changes the clip in every shape.")) { first, _ in first })
        } else {
            WordsAlone(model: model)
        }
    }
}

/// The text beside the clip, or at the end of the page of a wide one.
struct WordsDesk: View {
    let model: ClipsWindowModel
    let shared: EditorTool?
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsDesk")
        if let list = shared?.list, model.hasText { list(context) } else { StreamPart(model: model) }
    }
}

/// A clip whose words nobody wrote down yet, and any clip until its live edit is open.
private struct WordsAlone: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsAlone")
        ToolPage(.words, says: model.wordsWords) {
            if let question = model.wordsQuestion, question.clip == model.clipID { WordsBanner(question: question, confirm: { model.confirmTranscription() }, putAway: model.clip.value?.brokenWords == nil ? nil : { model.wordsQuestion = nil }).foregroundStyle(skin(.ink)) }
        } chosen: {
            if let word = model.chosenWord { WordValues(model: model, word: word).id(word.index) }
            WordsOfClip(model: model, isAlone: true)
        }
    }
}

/// Under the chosen words: what a clip can do with them beside a cut.
private struct ChosenInClip: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.chosenInClip")
        let words = model.chosenWords
        if let first = words.first {
            if let streamer = model.clip.value?.clip.streamer {
                InspectorRows([InspectorRow("clips.word.always", "Also in every later clip of \(model.streamerName(streamer))", .toggle(model.edit.keepsWords) { model.edit.keepsWords = $0 })])
            }
            HStack(spacing: 8) {
                Button("Hide") { model.hide(said: words) }.instantTooltip("A tone over the word, and dots in the captions. Any word can be hidden, also for a joke")
                Button("Hide in the captions") { model.hideInCaptions(words) }.instantTooltip("He still says it, and nobody reads it")
            }
            .buttonStyle(.clipsKey())
            .padding(.vertical, 3)
        }
    }
}

/// What only a clip has on the page of the words.
private struct WordsOfClip: View {
    let model: ClipsWindowModel
    /// Without the text of the recording editor on the page: then the lists say what a click on a word does.
    var isAlone = false

    var body: some View {
        let _ = RenderProbe.hit("clips.wordsOfClip")
        if let correction = model.edit.correction { MorePlaces(model: model, correction: correction) }
        RudeWordsSection(model: model)
        WordLists(model: model, isAlone: isAlone)
    }
}

private struct WordValues: View {
    let model: ClipsWindowModel
    let word: ClipsSpoken
    @State private var typed = ""
    @FocusState private var isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wordValues")
        let words = model.chosenWords, isOne = words.count == 1
        ToolSection(isOne ? "This word" : Plural.count(words.count, "word")) {
            if isOne {
                TextField("He says", text: $typed).textFieldStyle(.plain).font(ClipsFont.name(16)).foregroundStyle(skin(.text)).focused($isTyping)
                    .padding(.horizontal, 12).frame(height: 38)
                    .background(skin(.text).opacity(0.075), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                    .overlay { if isTyping { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(ToolNames[.words].color, lineWidth: 2) } }
                    .onSubmit { save() }
                    .onExitCommand { typed = word.text; isTyping = false }
                    .accessibilityLabel("He says")
                if let streamer = model.clip.value?.clip.streamer {
                    InspectorRows([InspectorRow("clips.word.always", "Also in every later clip of \(model.streamerName(streamer))", .toggle(model.edit.keepsWords) { model.edit.keepsWords = $0 })])
                }
            } else {
                Text(verbatim: words.map(\.text).joined(separator: " ")).font(ClipsFont.name(15)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            }
            ToolLine("Said at") { Text(verbatim: "\(ClipsTime.fine(words.first?.fromSec ?? 0)) to \(ClipsTime.fine(words.last?.toSec ?? 0))").font(ClipsFont.label(13)).monospacedDigit().foregroundStyle(skin(.text)) }
            HStack(spacing: 8) {
                Button { model.cutChosenWords() } label: { KeyLabel(title: "Cut out", letter: "⌫") }.instantTooltip("The word goes, and the picture jumps over it")
                Button("Hide") { model.hide(said: words) }.instantTooltip("A tone over the word, and dots in the captions. Any word can be hidden, also for a joke")
                Button("Hide in the captions") { model.write(word.text.isEmpty ? "" : model.block(of: word.index).filter { one in !words.contains { $0.index == one.index } }.map(\.text).joined(separator: " "), for: word.index) }
                    .instantTooltip("He still says it, and nobody reads it")
                if isOne, !word.text.isEmpty { MenuButton(items: { LearnedWord.items(model, word.text, isRude: false) }) { Image(systemName: "ellipsis") }.accessibilityLabel("More for “\(word.text)”") }
            }
            .buttonStyle(.clipsKey())
            .padding(.top, 6)
        }
        .onAppear { typed = word.text }
        .onChange(of: model.typesWord, initial: true) { _, wanted in
            guard wanted else { return }
            model.typesWord = false
            // The field came with the word, and a field that is not on the page yet takes no keys.
            Task {
                try? await Task.sleep(for: .milliseconds(60))
                isTyping = true
            }
        }
        .onChange(of: isTyping) { if !isTyping { save() } }
    }

    private func save() {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text != word.text else { return }
        let block = model.block(of: word.index)
        model.write(block.map { $0.index == word.index ? text : $0.text }.joined(separator: " "), for: word.index)
    }
}

/// The mistake that was corrected stands in more places.
private struct MorePlaces: View {
    let model: ClipsWindowModel
    let correction: WordCorrection
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.morePlaces")
        ToolSection("The same mistake") {
            Text(verbatim: "“\(correction.find)” stands in \(Plural.count(correction.more, "more place")).").font(ClipsFont.read()).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Correct \(correction.more == 1 ? "it" : "all")") { model.correctEverywhere() }.buttonStyle(.clipsKey(.main))
                Button("Leave them") { model.edit.correction = nil }.buttonStyle(.clipsKey(.quiet))
            }
            .padding(.top, 5)
        }
    }
}

extension ClipsWindowModel {
    var chosenWord: ClipsSpoken? {
        guard let element, element.kind == ClipsKind.word, let index = Int(element.id) else { return nil }
        return clip.value?.words?.first { $0.index == index }
    }

    /// The chosen word and the ones up to the end of the choice.
    var chosenWords: [ClipsSpoken] {
        guard let word = chosenWord else { return [] }
        let end = lastWord ?? word.index, range = min(word.index, end)...max(word.index, end)
        return (clip.value?.words ?? []).filter { range.contains($0.index) }
    }

    /// A click on the lane of the words: the caption line there, or the word itself where no captions stand or the words are open.
    func press(word index: Int) {
        guard let word = clip.value?.words?.first(where: { $0.index == index }) else { return }
        let middle = (word.fromSec + word.toSec) / 2
        if tool != .words, let line = captionItems.first(where: { $0.holds(middle) }) { return choose(line.ref) }
        choose(ItemRef(kind: ClipsKind.word, id: String(index)))
    }

    func isChosen(_ word: ClipsSpoken) -> Bool { chosenWords.contains { $0.index == word.index } }

    func chooseWords(to index: Int) {
        guard chosenWord != nil else { return choose(ItemRef(kind: ClipsKind.word, id: String(index))) }
        lastWord = index
    }

    func cutChosenWords() {
        let words = chosenWords
        guard let first = words.first, let last = words.last else { return }
        element = nil
        takeOut(first.fromSec...max(first.fromSec + 0.05, last.toSec))
    }

    /// Whether the clip plays this second of the movie.
    func plays(_ second: Double) -> Bool { pieces.isEmpty || pieces.contains { $0.fromSec <= second && second <= $0.toSec } }

    /// The words are written down, so the text can stand there. The recording editor would offer to write them down by itself, and
    /// for a clip the service asks first.
    var hasText: Bool { clip.value?.transcript == true && wordsQuestion == nil }

    /// These words are said and stand in no caption.
    func hideInCaptions(_ words: [ClipsSpoken]) {
        guard let first = words.first else { return }
        write(block(of: first.index).filter { one in !words.contains { $0.index == one.index } }.map(\.text).joined(separator: " "), for: first.index)
    }

    /// A correction on the page of the recording editor. It goes the way of every correction of a clip, so that the captions, the
    /// title and the effects follow it.
    func correct(_ fix: WordsFix) {
        switch fix {
        case .everywhere(let find, let words): replace(words: find, with: words)
        case .line(let second, let text):
            guard let line = saidLines?.min(by: { abs($0.fromSec - second) < abs($1.fromSec - second) }), abs(line.fromSec - second) < 0.5, line.text != text else { return }
            let said = Self.difference(line.words.map(\.text), text.split(whereSeparator: \.isWhitespace).map(String.init)), always = edit.keepsWords
            change(text.isEmpty ? "Hide the Line at \(ClipsTime.clock(line.fromSec))" : said.find.isEmpty ? "Words at \(ClipsTime.fine(line.fromSec))" : "“\(said.find)” to “\(said.replace)”") { [weak self, backend] clip in
                let answer = try await backend.call(ClipsAPI.SetWords.self, .init(clipId: clip, n: line.n, text: text, also: [], always: always ? true : nil))
                self?.took(answer, of: clip)
                let more = said.replace.isEmpty || said.find.isEmpty ? 0 : Self.count(said.find, in: answer.lines)
                self?.edit.correction = more > 0 ? .init(find: said.find, replace: said.replace, more: more) : nil
                return .init(warnings: answer.warnings)
            }
        }
    }

    /// The text of the recording editor and the lane of the words show one choice.
    func follow(words seconds: ClosedRange<Double>?) {
        guard let seconds else {
            if element?.kind == ClipsKind.word { element = nil }
            return
        }
        let said = own(words: seconds)
        guard let first = said.first, let last = said.last, chosenWords.map(\.index) != said.map(\.index) else { return }
        edit.word = nil
        selectedProposal = nil
        element = ItemRef(kind: ClipsKind.word, id: String(first.index))
        lastWord = last.index
        if tool != .words { tool = .words }
    }

    /// The words of the clip that the text has in these seconds of its own.
    private func own(words seconds: ClosedRange<Double>) -> [ClipsSpoken] {
        let all = clip.value?.words ?? [], text = desk?.words ?? []
        guard !text.isEmpty else { return all.filter { seconds.contains(($0.fromSec + $0.toSec) / 2) } }
        let places = SameWords.places(of: text.map(\.text), in: all.map(\.text))
        let taken = text.indices.filter { seconds.contains((text[$0].seconds.lowerBound + text[$0].seconds.upperBound) / 2) }.compactMap { places[$0] }
        guard let from = taken.map(\.lowerBound).min(), let to = taken.map(\.upperBound).max() else { return [] }
        return Array(all[from...to])
    }

    /// The chosen words in the seconds of the text beside the clip; nil while it is read.
    var chosenWordSeconds: ClosedRange<Double>? {
        guard let first = chosenWords.first, let last = chosenWords.last, let text = desk?.words, !text.isEmpty else { return nil }
        let all = clip.value?.words ?? [], places = SameWords.places(of: all.map(\.text), in: text.map(\.text))
        let taken = all.indices.filter { first.index...last.index ~= all[$0].index }.compactMap { places[$0] }
        guard let from = taken.map(\.lowerBound).min(), let to = taken.map(\.upperBound).max() else { return nil }
        return text[from].seconds.lowerBound...max(text[from].seconds.lowerBound, text[to].seconds.upperBound)
    }
}

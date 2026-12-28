import SwiftUI

/// What he says: what can go out in one step, and the chosen word with its correction and its time.
struct WordsPage: View {
    let model: ClipsWindowModel
    @State private var loose: ClipsAPI.LooseWords.Result?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        ToolPage(.words, says: model.wordsWords) {
            if let question = model.wordsQuestion, question.clip == model.clipID {
                WordsBanner(question: question) { model.confirmTranscription() }.foregroundStyle(skin(.ink))
            } else if let loose {
                HStack(spacing: 10) {
                    LooseTile(title: "Pauses", says: Self.length(loose.pauses), count: loose.pauses.count, help: "Every pause over 0.6 s goes out, with a breath left on each side") { model.takeOut(loose.pauses, named: "Pauses") }
                    LooseTile(title: "Uh and ehm", says: "\(loose.sounds.count)×", count: loose.sounds.count, help: "Sounds that are no words") { model.takeOut(loose.sounds, named: "Uh and Ehm") }
                    LooseTile(title: Self.sample(loose.fillers), says: "\(loose.fillers.count)×", count: loose.fillers.count, help: "Filler words. Look at them first: one can be meant") { model.takeOut(loose.fillers, named: "Filler Words") }
                }
            }
        } chosen: {
            if let word = model.chosenWord { WordValues(model: model, word: word).id(word.index) }
            if let correction = model.edit.correction { MorePlaces(model: model, correction: correction) }
            RudeWordsSection(model: model)
            WordLists(model: model)
        }
        .task(id: Asked(clip: model.clipID, words: model.clip.value?.words?.count ?? 0, plays: model.playedSeconds ?? 0)) {
            guard let id = model.clipID else { return }
            let read = try? await model.backend.call(ClipsAPI.LooseWords.self, .init(clipId: id))
            if !Task.isCancelled { loose = read }
        }
    }

    private struct Asked: Equatable { let clip: String?; let words: Int; let plays: Double }
    private static func length(_ spans: [ClipsAPI.LooseWords.Span]) -> String { ClipsWindowModel.seconds(spans.reduce(0) { $0 + $1.toSec - $1.fromSec }) }

    /// The fillers of this clip in his own words: "jako".
    private static func sample(_ spans: [ClipsAPI.LooseWords.Span]) -> String {
        let words = spans.flatMap { $0.text.lowercased().split(separator: " ").map { $0.trimmingCharacters(in: .punctuationCharacters) } }
        guard let most = Dictionary(grouping: words, by: { $0 }).max(by: { $0.value.count < $1.value.count })?.key else { return "Fillers" }
        return "“\(most)”"
    }
}

/// A large number and what it counts; a click takes all of them out in one step.
private struct LooseTile: View {
    let title: String
    let says: String
    let count: Int
    let help: String
    let act: () -> Void
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        Button(action: act) {
            VStack(spacing: 7) {
                Text(verbatim: says).font(ClipsFont.part(20)).foregroundStyle(.white).monospacedDigit().lineLimit(1).minimumScaleFactor(0.7)
                    .frame(maxWidth: .infinity).frame(height: 54)
                    .background(Color(red: 0.067, green: 0.067, blue: 0.078), in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).fill(.white.opacity(isPointed && count > 0 ? 0.12 : 0)))
                Text(verbatim: title).font(ClipsFont.label(12)).foregroundStyle(skin(.ink)).lineLimit(1).minimumScaleFactor(0.85)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .disabled(count == 0)
        .opacity(count == 0 ? 0.45 : 1)
        .onHover { isPointed = $0 }
        .instantTooltip(count == 0 ? "None in this clip" : "\(help). One click takes \(count == 1 ? "it" : "them") out, ⌘Z brings \(count == 1 ? "it" : "them") back")
        .accessibilityLabel("\(title), \(says). Take them out")
    }
}

private struct WordValues: View {
    let model: ClipsWindowModel
    let word: ClipsSpoken
    @State private var typed = ""
    @FocusState private var isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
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

/// The text of the clip as a page. A click goes to a word and chooses it; what was cut out is pale.
struct WordsDesk: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let words = model.clip.value?.words ?? [], phrases = TimelineWords.phrases(words)
        if words.isEmpty {
            StreamPart(model: model)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text("What he says").font(ClipsFont.part(17)).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 0)
                    Text("Click a word. ⇧ chooses up to the next one").font(ClipsFont.strong(12)).opacity(0.62).lineLimit(1)
                }
                .padding(.bottom, 9)
                LazyVStack(alignment: .leading, spacing: 9) {
                    ForEach(Self.lines(phrases, words), id: \.0) { first, range in
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(verbatim: ClipsTime.clock(words[first].fromSec)).font(ClipsFont.label(12)).monospacedDigit().opacity(0.55).frame(width: 34, alignment: .trailing).fixedSize()
                            FlowRow(gap: 0, lineGap: 3) { ForEach(range, id: \.self) { SaidWord(model: model, word: words[$0]) } }.frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
            .foregroundStyle(skin(.ink))
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(skin(.said), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            .padding(.bottom, 8)
        }
    }

    /// Some sentences to a line, so that the page reads as a text and not as a list.
    private static func lines(_ phrases: [TimelineWords.Phrase], _ words: [ClipsSpoken]) -> [(Int, Range<Int>)] {
        var lines: [Range<Int>] = []
        for phrase in phrases {
            if let last = lines.last, phrase.words.upperBound - last.lowerBound <= 16, words[phrase.words.lowerBound].fromSec - words[last.upperBound - 1].toSec < 1.2 {
                lines[lines.count - 1] = last.lowerBound..<phrase.words.upperBound
            } else { lines.append(phrase.words) }
        }
        return lines.map { ($0.lowerBound, $0) }
    }
}

/// One word on the page. It looks at the playhead alone, so a playing clip draws two words again and not the page.
private struct SaidWord: View {
    let model: ClipsWindowModel
    let word: ClipsSpoken
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let isChosen = model.isChosen(word), isOut = model.clip.value?.trim?.gaps.contains { $0.contains((word.fromSec + word.toSec) / 2) } == true || !model.plays((word.fromSec + word.toSec) / 2)
        Text(verbatim: word.text)
            .font(.system(size: 15.5, weight: isChosen ? .bold : .medium, design: .rounded))
            .padding(.horizontal, 3).padding(.vertical, 1)
            .background { if isChosen { RoundedRectangle(cornerRadius: 5, style: .continuous).fill(ToolNames[.words].color) } else if isPointed { RoundedRectangle(cornerRadius: 5, style: .continuous).fill(.black.opacity(0.08)) } }
            .overlay(alignment: .bottom) { NowMark(player: model.player, word: word) }
            .strikethrough(isOut, color: skin(.ink).opacity(0.5))
            .opacity(isOut ? 0.4 : 1)
            .contentShape(Rectangle())
            .onHover { isPointed = $0 }
            .onTapGesture(count: 2) {
                model.choose(ItemRef(kind: ClipsKind.word, id: String(word.index)))
                model.typesWord = true
            }
            .simultaneousGesture(TapGesture().onEnded { NSEvent.modifierFlags.contains(.shift) ? model.chooseWords(to: word.index) : model.choose(ItemRef(kind: ClipsKind.word, id: String(word.index))) })
            .accessibilityElement()
            .accessibilityLabel(word.text)
            .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
            .accessibilityAction { model.choose(ItemRef(kind: ClipsKind.word, id: String(word.index))) }
    }

    private struct NowMark: View {
        let player: ClipsPlayer
        let word: ClipsSpoken

        var body: some View {
            if player.isPlaying, word.fromSec <= player.second, player.second < word.toSec { Capsule().fill(.black).frame(height: 2.5).padding(.horizontal, 3) }
        }
    }
}

// MARK: - The chosen words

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

    /// Many short parts out, as one step.
    func takeOut(_ spans: [ClipsAPI.LooseWords.Span], named name: String) {
        guard let first = spans.first else { return }
        let rest = spans.dropFirst().map { ClipsAPI.CutPiece.Part(fromSec: $0.fromSec, toSec: $0.toSec) }
        player.pause()
        change("Take Out \(name)", then: { [weak self] in
            let seconds = spans.reduce(0) { $0 + $1.toSec - $1.fromSec }
            self?.notice = Notice(text: "\(Plural.count(spans.count, "part")) out, \(Self.seconds(seconds)) in all.", link: .undo)
        }) { [backend] id in try await backend.call(ClipsAPI.CutPiece.self, .init(clipId: id, fromSec: first.fromSec, toSec: first.toSec, also: rest.isEmpty ? nil : Array(rest))) }
    }
}

extension ClipsAPI {
    /// What can go out without losing a word that says something.
    enum LooseWords: ClipsMethod {
        static let name = "clip.words.loose"
        struct Params: Encodable { let clipId: String; var pauseSec: Double? }
        struct Span: Decodable, Equatable { let fromSec: Double; let toSec: Double; let text: String }
        struct Result: Decodable, Equatable { let pauses: [Span]; let sounds: [Span]; let fillers: [Span]; var swears: [Span]? }
    }
}

import SwiftUI

/// The captions: the styles of the library, every value of the look, and for whom a value is: all lines or the chosen one.
struct CaptionsPage: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.captionsPage")
        let isOff = model.look?.captions.value == "off", item = model.chosenLine
        Group {
            if let question = model.wordsQuestion, question.clip == model.clipID, model.clip.value?.brokenWords == nil {
                ToolPage(.captions) { WordsBanner(question: question) { model.confirmTranscription() }.foregroundStyle(skin(.ink)) } chosen: { EmptyView() }
            } else {
                LookPage(model.captionShelf) {
                    Toggle("Captions", isOn: .init(get: { !isOff }, set: { model.turnCaptions(on: $0) })).toggleStyle(ClipsSwitch()).labelsHidden()
                        .instantTooltip(isOff ? "Show what he says" : "No captions in this clip")
                }
            }
        }
        .task { if model.captionShelf.styles == nil { await model.captionShelf.library.load() } }
        .task(id: Read(item: item, undo: model.clip.value?.undo, redo: model.clip.value?.redo)) {
            model.captionShelf.read(item)
            // The look of all lines comes with the styles.
            model.gallery.read(model.clipID)
        }
    }

    private struct Read: Equatable { let item: ClipsItem?; let undo: String?; let redo: String? }
}

/// One line about the words that came through broken, with the way to hear them again.
struct BrokenWordsLine: View {
    let model: ClipsWindowModel
    let broken: ClipsBrokenWords
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.brokenWords")
        let isRunning = model.jobs.contains { $0.isOpen && $0.kind == ClipsAPI.Transcribe.name && $0.target.clipId == model.clipID }
        if let question = model.wordsQuestion, question.clip == model.clipID {
            WordsBanner(question: question, confirm: { model.confirmTranscription() }, putAway: { model.wordsQuestion = nil }).foregroundStyle(skin(.ink))
        } else {
            line(isRunning)
        }
    }

    private func line(_ isRunning: Bool) -> some View {
        HStack(alignment: .center, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(skin(.warning)).accessibilityHidden(true)
            Text(verbatim: broken.say).font(ClipsFont.read(12.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            if let again = broken.hearAgain {
                VStack(spacing: 2) {
                    Button(isRunning ? "Hearing it" : "Hear it again") { model.hearAgain() }.buttonStyle(.clipsKey()).fixedSize().disabled(isRunning)
                        .instantTooltip("This Mac listens to it once more")
                    Text(verbatim: "About \(ClipsBrokenWords.time(again.sec))").font(ClipsFont.read(11)).foregroundStyle(skin(.second)).fixedSize()
                }
            }
        }
        .accessibilityElement(children: .contain)
    }
}

/// Every line beside the clip. A click goes to it and chooses it.
struct CaptionLines: View {
    let model: ClipsWindowModel
    @State private var find = ""
    @State private var replace = ""
    @State private var asksToReplace = false
    /// The stretches that are cut out and that a person wants to see.
    @State private var opened: Set<String> = []
    @Environment(\.clipsSkin) private var skin
    @Environment(\.toolListPlace) private var place

    var body: some View {
        let _ = RenderProbe.hit("clips.captionLines")
        let all = model.captionItems, words = find.trimmingCharacters(in: .whitespaces), lines = words.isEmpty ? all : all.filter { $0.title.localizedCaseInsensitiveContains(words) }
        VStack(alignment: .leading, spacing: 0) {
            if let broken = model.clip.value?.brokenWords { BrokenWordsLine(model: model, broken: broken).padding(.bottom, 8) }
            DeskHead(all.isEmpty ? "No captions" : words.isEmpty ? Plural.count(all.count, "line") : "\(lines.count) of \(all.count) lines") {
                if !all.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "magnifyingglass").font(.system(size: 11, weight: .bold)).foregroundStyle(skin(.second))
                        TextField("Find", text: $find, prompt: Text("Find")).textFieldStyle(.plain).font(ClipsFont.read(13)).frame(width: 96)
                    }
                    .padding(.horizontal, 9).frame(height: 27).background(Color.roomPlate, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                    Button("Replace…") {
                        HubMainBusy.measure("clips.captions.replaceSheet")
                        asksToReplace = true
                    }.buttonStyle(.clipsKey(.room)).disabled(words.isEmpty).instantTooltip("The found words in the whole clip")
                        .popover(isPresented: $asksToReplace, arrowEdge: .bottom) { replacing(words) }
                }
            }
            if all.isEmpty {
                StreamPart(model: model).padding(.top, 14)
            } else {
                // Beside the picture the list follows him. At the end of a page it would pull the whole page along.
                // The line that is heard changes every few seconds, and the list is read again only then.
                ClockReader({ model.captionNow }) { heard in
                    VStack(spacing: 0) {
                        // As many as the desk shows, and the lines under its edge pass by pass.
                        PartsInTurns(atOnce: 12, place: ToolTurn.below) {
                            // lint-rules-ignore: short list (the lines of one clip, and what is cut out is one row)
                            ForEach(Self.stretches(lines, plays: { model.plays(($0.fromSec + $0.toSec) / 2) })) { stretch in
                                if stretch.isOut, words.isEmpty, !opened.contains(stretch.id) {
                                    FoldedLines(id: stretch.id, count: stretch.lines.count, from: stretch.lines[0].fromSec) { opened.insert(stretch.id) }.equatable()
                                } else {
                                    // lint-rules-ignore: short list (the same lines)
                                    ForEach(stretch.lines) { line in
                                        CaptionRow(model: model, item: line, isOn: model.isChosen(line), isOut: stretch.isOut).equatable()
                                            .background { if line.id == heard, place == .desk { ScrollHere(token: model.clipID ?? "") } }
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 5).padding(.horizontal, -2)
                }
            }
        }
        .padding(3)
        .padding(.bottom, 8)
    }

    struct Stretch: Identifiable, Equatable { let lines: [ClipsItem]; let isOut: Bool; var id: String { lines[0].id } }

    /// Lines that play and lines that are cut out, in turns.
    static func stretches(_ lines: [ClipsItem], plays: (ClipsItem) -> Bool) -> [Stretch] {
        lines.reduce(into: []) { all, line in
            let isOut = !plays(line)
            if let last = all.last, last.isOut == isOut { all[all.count - 1] = Stretch(lines: last.lines + [line], isOut: isOut) } else { all.append(Stretch(lines: [line], isOut: isOut)) }
        }
    }

    private func replacing(_ words: String) -> some View {
        HStack(spacing: 8) {
            Text(verbatim: "“\(words)” becomes").font(ClipsFont.strong(13))
            TextField("New words", text: $replace, prompt: Text("New words")).textFieldStyle(.roundedBorder).labelsHidden().frame(width: 170).onSubmit { change(words) }.typesAtOnce()
            Button("Replace") { change(words) }.keyboardShortcut(.defaultAction)
        }
        .padding(14)
    }

    private func change(_ words: String) {
        model.replace(words: words, with: replace.trimmingCharacters(in: .whitespaces))
        (find, replace, asksToReplace) = ("", "", false)
    }
}

/// Lines that nobody hears in the clip. A click shows them.
private struct FoldedLines: View, Equatable {
    nonisolated static func == (a: FoldedLines, b: FoldedLines) -> Bool { MainActor.assumeIsolated { a.id == b.id && a.count == b.count && a.from == b.from } }

    let id: String
    let count: Int
    let from: Double
    let open: () -> Void
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.foldedLines")
        // lint-rules-ignore: short list (one row for each piece that is cut out of a clip)
        Button(action: open) {
            HStack(spacing: 12) {
                Text(verbatim: ClipsTime.clock(from)).monospacedDigit().frame(width: 38, alignment: .leading)
                Text(verbatim: count == 1 ? "1 line is cut out" : "\(count) lines are cut out")
                Spacer(minLength: 4)
                Image(systemName: "chevron.down").font(.system(size: 10, weight: .heavy))
            }
            .font(ClipsFont.label(12.5)).foregroundStyle(skin(.second))
            .padding(.horizontal, 11).frame(height: 31)
            .background(skin(.text).opacity(isPointed ? 0.06 : 0), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .instantTooltip("Show them")
    }
}

/// Brings its row into view once, when the list opens.
private struct ScrollHere: NSViewRepresentable {
    let token: String

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        // The lines under it give the room below, so they come first.
        BuildTurns.shared.wait(ToolTurn.whole) { view.scrollToVisible(view.bounds.insetBy(dx: 0, dy: -90)) }
        return view
    }
    func updateNSView(_ view: NSView, context: Context) {}
}

/// A row takes values and reads the model only in its action: an undo changes the clip, and every row was drawn again.
private struct CaptionRow: View, Equatable {
    nonisolated static func == (a: CaptionRow, b: CaptionRow) -> Bool {
        // What the row shows of its line. A change of the look moves the box of every line, and no row shows that.
        MainActor.assumeIsolated {
            a.model === b.model && a.item.ref == b.item.ref && a.item.title == b.item.title && a.item.fromSec == b.item.fromSec && a.item.toSec == b.item.toSec
                && a.item.by.who == b.item.by.who && a.isOn == b.isOn && a.isOut == b.isOut
        }
    }

    let model: ClipsWindowModel
    let item: ClipsItem
    let isOn: Bool
    let isOut: Bool
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.captionRow")
        let color = ToolNames[.captions].color
        // Pressable at rest too: after a scroll a row lies under the pointer without having heard of it.
        LiveButton(tooltip: nil, pressable: true) { model.choose(item.ref) } label: {
            HStack(spacing: 12) {
                Text(verbatim: ClipsTime.clock(item.fromSec)).font(ClipsFont.label(12.5)).monospacedDigit().foregroundStyle(isOn ? skin(.inkSecond) : skin(.second)).frame(width: 38, alignment: .leading)
                Text(verbatim: item.title).font(ClipsFont.label(14)).foregroundStyle(isOn ? skin(.ink) : skin(.text)).lineLimit(1)
                if item.by.who == .you {
                    Text("yours").font(ClipsFont.name(11)).foregroundStyle(isOn ? .white : skin(.ink)).padding(.horizontal, 7).padding(.vertical, 2).background(isOn ? skin(.ink) : color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                Spacer(minLength: 4)
                Text(verbatim: isOut ? "cut out" : ClipsWindowModel.seconds(item.toSec - item.fromSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(isOn ? skin(.inkSecond) : skin(.second))
            }
            .padding(.horizontal, 11)
            .frame(height: 31)
            .background(isOn ? color : skin(.text).opacity(isPointed ? 0.06 : 0), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(alignment: .leading) { NowMark(player: model.player, item: item) }
            .opacity(isOut ? 0.4 : 1)
            .contentShape(Rectangle())
        }
        .onHover { isPointed = $0 }
        .accessibilityLabel("\(item.title), \(ClipsTime.clock(item.fromSec))")
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .liveRow(selected: isOn)
    }

    /// The line that is on the picture now. It alone reads the running second.
    private struct NowMark: View {
        let player: ClipsPlayer
        let item: ClipsItem

        var body: some View {
            ClockReader(key: item, { item.holds(player.second) }) { isNow in
                if isNow { Capsule().fill(ToolNames[.captions].color).frame(width: 3, height: 17) }
            }
        }
    }
}

/// A word in the chosen style, for the row of the captions in the list of all tools.
struct CaptionGlance: View {
    let model: ClipsWindowModel

    var body: some View {
        if let style = model.captionShelf.chosenStyle, let image = model.captionShelf.picture(of: style) {
            Image(decorative: image, scale: 1).resizable().aspectRatio(contentMode: .fit).padding(.horizontal, 6).frame(width: 86, height: 38)
                .background(Color(red: 0.067, green: 0.067, blue: 0.078), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
    }
}

extension ClipsWindowModel {
    /// The line that is heard when the list opens: the chosen one, or the one at the playhead, or the next one.
    var captionNow: String? { chosenLine?.id ?? captionItems.first { $0.toSec > player.second }?.id }

    /// The same words everywhere in the clip, as one step.
    func replace(words: String, with next: String) {
        guard !words.isEmpty, words != next else { return }
        let always = edit.keepsWords
        change("“\(words)” to “\(next)”") { [weak self, backend] clip in
            let answer = try await backend.call(ClipsAPI.ReplaceWords.self, .init(clipId: clip, find: words, replace: next, always: always ? true : nil))
            await self?.readWords(clip)
            return .init(warnings: answer.warnings)
        }
    }
}

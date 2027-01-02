import SwiftUI

/// One sentence of a video: its picture, its words, who says so, what the picture costs, and the sign.
struct SentenceRow: View {
    let model: StudioModel
    let row: StudioRow
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    private var isChosen: Bool { model.chosen == row.id }
    private var isOpen: Bool { isChosen && model.showsSource }
    private var isTyped: Bool { model.draft?.scene == row.id }

    var body: some View {
        let _ = RenderProbe.hit("clips.sentenceRow")
        HStack(alignment: .top, spacing: 15) {
            StudioCard(path: model.stills[row.id], tint: row.tint)
            VStack(alignment: .leading, spacing: 0) {
                if isTyped { SentenceEditor(model: model).padding(.vertical, 6) } else { words }
                if isOpen, !isTyped { SourcePart(model: model, row: row).padding(.top, 8).padding(.bottom, 8) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .trailing, spacing: 2) {
                Text(verbatim: row.picture).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).truncationMode(.middle)
                if row.lacksPhoto, model.canFindPictures { Button("Find one") { model.findPicture(row.id) }.buttonStyle(.clipsKey(.quiet)).instantTooltip("Searches the free archives") }
                // The foot of the page says that it is free, so a row speaks only of money that it costs.
                if row.price != .free { Text(verbatim: row.price.words).font(ClipsFont.name(13.5)).monospacedDigit().foregroundStyle(skin(.text)) }
            }
            .lineLimit(1)
            .frame(maxWidth: 150, minHeight: 66, alignment: .trailing)
            .fixedSize(horizontal: true, vertical: false)
            Button { model.choose(row.id, source: !isOpen) } label: { StudioSign(sign: row.sign).frame(width: 32, height: 66).contentShape(Rectangle()) }
                .buttonStyle(CardPress())
                .instantTooltip(row.sign.words)
                .accessibilityLabel(row.sign.words)
                .accessibilityHint("Shows what the source says")
        }
        .padding(.leading, 10)
        .padding(.trailing, 13)
        .padding(.vertical, 10)
        .background(skin(.field).opacity(isChosen ? 1 : isPointed ? 0.5 : 0), in: RoundedRectangle(cornerRadius: 21, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture(count: 2) { model.edit(row.id) }
        .simultaneousGesture(TapGesture().onEnded { if !isChosen { model.choose(row.id) } })
        .onHover { isPointed = $0 }
        .contextMenu { SentenceMenu(model: model, row: row) }
        .accessibilityElement(children: isOpen || isTyped ? .contain : .ignore)
        .accessibilityLabel(spoken)
        .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { model.choose(row.id) }
        .accessibilityAction(named: "Change the words") { model.edit(row.id) }
        .accessibilityAction(named: "Show the source") { model.choose(row.id, source: true) }
        .accessibilityAction(named: "Find a picture") { model.findPicture(row.id) }
        .accessibilityAction(named: "Take out") { model.takeOut(row.id) }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: row.say).font(.system(size: 16.5, weight: .bold, design: .rounded)).tracking(-0.13).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Image(systemName: symbol).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(skin(.second)).accessibilityHidden(true)
                Text(verbatim: line).font(isLoud ? ClipsFont.strong(12.5) : ClipsFont.read(12.5)).foregroundStyle(isLoud ? skin(.text) : skin(.second)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(minHeight: 66, alignment: .leading)
    }

    private var isLoud: Bool { row.sign == .wrong || row.trouble != nil }
    private var line: String { row.sign == .wrong ? row.line : row.trouble?.words ?? (row.needsWords ? "The voice needs the number in words." : row.line) }

    private var symbol: String {
        if row.sign == .wrong { return "hand.raised.fill" }
        if row.trouble != nil { return "exclamationmark.triangle.fill" }
        if row.needsWords { return "mic.fill" }
        if row.sign == .read { return "eye.fill" }
        return row.proofs.isEmpty ? "sparkles" : "book.fill"
    }

    private var spoken: String { "Sentence \(row.number) of \(model.rows.count). \(row.say) \(row.sign.words). \(line) \(row.picture), \(row.price.words)." }
}

/// Every action of a sentence, for the right button.
struct SentenceMenu: View {
    let model: StudioModel
    let row: StudioRow

    var body: some View {
        let _ = RenderProbe.hit("clips.sentenceMenu")
        Button("Change the Words") { model.edit(row.id) }
        Button("Show the Source") { model.choose(row.id, source: true) }
        if model.canFindPictures { Button("Find a Picture\u{2026}") { model.findPicture(row.id) } }
        if !model.takes(of: row.id).isEmpty { Button("Older Takes\u{2026}") { model.showTakes(row.id) } }
        if model.canOrderPictures { Button("Let a Service Make It\u{2026}") { model.orderPicture(row.id) } }
        if !model.photos.isEmpty {
            Menu("Show a Photo") { ForEach(model.photos) { photo in Button(photo.title) { model.show(photo: photo.id, in: row.id) } } }
        }
        Divider()
        Button("Move Up") { model.move(row.id, by: -1) }.disabled(row.number == 1)
        Button("Move Down") { model.move(row.id, by: 1) }.disabled(row.number == model.rows.count)
        Divider()
        Button("Take Out") { model.takeOut(row.id) }
    }
}

/// The words while they are typed. Return keeps them and Esc leaves them.
struct SentenceEditor: View {
    let model: StudioModel
    @Environment(\.clipsSkin) private var skin
    private enum Field { case say, spoken }
    @FocusState private var focus: Field?

    var body: some View {
        let _ = RenderProbe.hit("clips.sentenceEditor")
        VStack(alignment: .leading, spacing: 9) {
            TextField("What is said", text: Binding(get: { model.draft?.say ?? "" }, set: { model.type($0) }), axis: .vertical)
                .font(.system(size: 16.5, weight: .bold, design: .rounded)).tracking(-0.13)
                .fixedSize(horizontal: false, vertical: true)
                .focused($focus, equals: .say)
                .modifier(TypedField(isTyping: focus == .say))
            if model.draft?.spoken != nil {
                VStack(alignment: .leading, spacing: 4) {
                    Text("How the voice says it").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    TextField("In words, without digits", text: Binding(get: { model.draft?.spoken ?? "" }, set: { model.type(spoken: $0) }), axis: .vertical)
                        .font(ClipsFont.read(13.5))
                        .fixedSize(horizontal: false, vertical: true)
                        .focused($focus, equals: .spoken)
                        .modifier(TypedField(isTyping: focus == .spoken))
                }
            }
            if !model.voiceCues.isEmpty { bar(.cues) }
            if let failure = model.cuesFailure {
                HStack(spacing: 8) {
                    Text(verbatim: "The pauses and moods of this voice are not here. \(failure.sentence)").font(ClipsFont.read(12.5)).foregroundStyle(skin(.warning)).fixedSize(horizontal: false, vertical: true)
                    if !failure.detail.isEmpty { DetailKey(text: failure.detail) }
                    Button("Try again") { model.readCues() }.buttonStyle(.clipsKey(.quiet)).fixedSize().instantTooltip("Reads what this voice can be asked for again")
                }
            }
            HStack(spacing: 8) {
                Button("Keep it") { model.save() }.buttonStyle(.clipsKey(.main))
                Button("Leave it") { model.draft = nil }.buttonStyle(.clipsKey())
                Spacer(minLength: 0)
                bar(.keys)
            }
        }
        .textFieldStyle(.plain)
        .foregroundStyle(skin(.text))
        .onSubmit { model.save() }
        .onExitCommand { model.draft = nil }
        .onAppear { focus = .say }
    }

    private func bar(_ part: CueBar.Part) -> some View {
        let text = Binding(get: { model.draft?.spoken ?? model.draft?.say ?? "" }, set: { voiceSays($0) })
        return CueBar(part, cues: model.voiceCues, text: text) { focus = model.draft?.spoken == nil ? .say : .spoken }.buttonStyle(.clipsKey(.quiet))
    }

    private func voiceSays(_ words: String) { if model.draft?.spoken == nil { model.type(words) } else { model.type(spoken: words) } }
}

struct TypedField: ViewModifier {
    let isTyping: Bool
    @Environment(\.clipsSkin) private var skin

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(skin(.window), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(isTyping ? skin(.text) : skin(.hairline), lineWidth: isTyping ? 2 : 1))
    }
}

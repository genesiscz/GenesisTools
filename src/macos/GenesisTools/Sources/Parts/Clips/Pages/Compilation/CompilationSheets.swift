import SwiftUI

/// A small page over the board. It has the colours of the window and not the ones of a system panel.
struct SheetFace<Content: View>: View {
    let title: String
    let width: CGFloat
    @ViewBuilder let content: Content
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.sheetFace")
        VStack(alignment: .leading, spacing: 14) {
            Text(verbatim: title).font(ClipsFont.part(17)).foregroundStyle(skin(.text)).lineLimit(2).fixedSize(horizontal: false, vertical: true).accessibilityAddTraits(.isHeader)
            content
        }
        .padding(18)
        .frame(width: width, alignment: .leading)
    }
}

/// Every way to go from one clip to the next, with its length.
struct JoinSheet: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry

    var body: some View {
        let _ = RenderProbe.hit("clips.joinSheet")
        SheetFace(title: "Before \u{201C}\(entry.clip.title)\u{201D}", width: 384) { JoinChoices(model: model, entry: model.open?.entries.first { $0.id == entry.id } ?? entry, columns: 4) }
    }
}

struct JoinChoices: View {
    let model: CompilationModel
    /// The clip that comes in.
    let entry: ClipsCompilation.Entry
    let columns: Int

    var body: some View {
        let _ = RenderProbe.hit("clips.joinChoices")
        VStack(alignment: .leading, spacing: 12) {
            if model.joinStyles.isEmpty { MissingStyles() } else {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: columns), spacing: 10) {
                    // lint-rules-ignore: short list (the transitions of the library)
                    ForEach(model.joinStyles) { JoinTile(model: model, entry: entry, style: $0) }
                }
            }
            HStack(spacing: 10) {
                JoinLength(model: model, entry: entry)
                Spacer(minLength: 0)
                if entry.shows.transition?.byHand != true, entry.transition != nil {
                    Button("As the others") { model.change(.join(entry.id, nil)) }.buttonStyle(.clipsKey()).instantTooltip("Takes the transition of the whole video")
                }
            }
        }
    }
}

/// The ways on one line, the one that holds always among them. The rest opens over it.
struct JoinRow: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    @State private var showsAll = false

    var body: some View {
        let _ = RenderProbe.hit("clips.joinRow")
        let styles = model.joinStyles, now = entry.shows.transition?.look, first = Array(styles.filter { $0.id == now } + styles.filter { $0.id != now }.prefix(4)).prefix(5), order = styles.filter { style in first.contains { $0.id == style.id } }
        if styles.isEmpty { MissingStyles() } else {
            HStack(alignment: .top, spacing: 4) {
                // lint-rules-ignore: short list (five transitions)
                ForEach(order) { JoinTile(model: model, entry: entry, style: $0) }
                if styles.count > order.count {
                    Button("All \(styles.count)") { showsAll = true }.buttonStyle(.clipsKey(.room)).padding(.top, 10).fixedSize()
                        .popover(isPresented: $showsAll, arrowEdge: .leading) { JoinSheet(model: model, entry: entry) }
                }
            }
        }
    }
}

struct JoinTile: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    let style: ClipsStyle
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.joinTile")
        let isOn = entry.shows.transition?.look == style.id
        Button { model.change(.join(entry.id, .init(look: style.id, ms: nil))) } label: {
            VStack(spacing: 6) {
                Image(systemName: JoinSign.symbol(style.id)).font(.system(size: 16, weight: .bold)).foregroundStyle(isOn ? skin(.ink) : skin(.keyText))
                    .frame(width: 40, height: 40)
                    .background { ZStack { Circle().fill(isOn ? skin(streamer: 2) : skin(.keyEdge)).brightness(isOn ? -0.35 : 0).offset(y: 2.5); Circle().fill(isOn ? skin(streamer: 2) : skin(.key)) } }
                    .overlay { if isOn { Circle().inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                Text(verbatim: style.title).font(.system(size: 11.5, weight: isOn ? .bold : .semibold, design: .rounded)).foregroundStyle(isOn ? skin(.text) : skin(.second)).lineLimit(1).minimumScaleFactor(0.75)
            }
            .padding(.top, 5).frame(maxWidth: .infinity).contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .modifier(TooltipWhen(text: style.about))
        .accessibilityLabel("Transition: \(style.title)")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// How long the join is. One that was changed in the editor can only go back to the plan.
struct JoinLength: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry

    var body: some View {
        let _ = RenderProbe.hit("clips.joinLength")
        if let shown = entry.shows.transition {
            if shown.byHand { ResetKey(model: model, entry: entry.id, what: .join) } else if shown.look != "cut" {
                NumberBoxes([NumberBoxes.row("Length", Double(shown.ms), "ms", in: 50...2000, step: 10) { model.change(.join(entry.id, .init(look: shown.look, ms: Int($0)))) }]).frame(width: 128)
            }
        }
    }
}

/// The library of looks comes from the service, and an older one has none.
struct MissingStyles: View {
    @Environment(\.clipsSkin) private var skin

    var body: some View { Text("The looks come with the next update of GenesisTools.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
}

/// Gives back to the plan what somebody changed in the editor.
struct ResetKey: View {
    let model: CompilationModel
    let entry: String
    /// How the plan names the things that it writes (src/clips/lib/compilation/top-items.ts).
    enum What: String { case note = "plan-note-", join = "join-plan-" }
    let what: What

    var body: some View {
        let _ = RenderProbe.hit("clips.resetKey")
        let items = (model.open?.byHand ?? []).filter { $0.entry == entry && $0.item.hasPrefix(what.rawValue) }.map(\.item)
        Button("Reset") { model.reset(items) }.buttonStyle(.clipsKey()).disabled(items.isEmpty || !model.can(ClipsAPI.CompilationReset.name)).instantTooltip("You changed it in the editor. This gives it back to the plan")
    }
}

/// A name and what is typed for it, on one line.
struct LineField: View {
    let name: String
    let hint: String
    @Binding var text: String
    let done: () -> Void
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.lineField")
        HStack(spacing: 10) {
            Text(verbatim: name).font(ClipsFont.label(12.5)).foregroundStyle(skin(.second)).frame(width: 64, alignment: .leading)
            TextField(name, text: $text, prompt: Text(verbatim: hint).foregroundColor(skin(.third))).textFieldStyle(.plain).font(ClipsFont.read(14)).foregroundStyle(skin(.text)).focused($isTyping).onSubmit(done)
        }
        .padding(.horizontal, 12).frame(height: 38)
        .background(skin(.roomKey).opacity(0.7), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(skin(.text), lineWidth: isTyping ? 2.5 : 0))
        .contentShape(Rectangle())
        .onTapGesture { isTyping = true }
        .onChange(of: isTyping) { if !isTyping { done() } }
    }
}

/// One more clip for this place. The sheet stays open, so that several go in one after the other.
struct AddSheet: View {
    let model: CompilationModel
    let at: Int
    @State private var added = 0
    @Environment(\.dismiss) private var dismiss
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.addSheet")
        let used = Set(model.open?.entries.map(\.clipId) ?? []), cards = model.offered { $0.stage }.filter { !used.contains($0.id) }
        SheetFace(title: added == 0 ? "Which clip?" : "One more?", width: 424) {
            if cards.isEmpty {
                Text("Every clip that you have is in this video.").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
            } else {
                ScrollView(.vertical) {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(88), spacing: 12, alignment: .top), count: 4), alignment: .leading, spacing: 26) {
                        ForEach(cards) { card in
                            PickCard(card: card, width: 88, number: nil) {
                                model.change(.add([card.id], at: at + added))
                                added += 1
                            }
                        }
                    }
                    .padding(.init(top: 20, leading: 4, bottom: 10, trailing: 4))
                }
                .frame(height: 316)
                .padding(.horizontal, -4)
            }
            HStack {
                Spacer(minLength: 0)
                Button("Done") { dismiss() }.buttonStyle(.clipsKey(added == 0 ? .plain : .main))
            }
        }
    }
}

/// A clip that can be taken. The number says that it is, and at which place.
struct PickCard: View {
    let card: ClipCard
    let width: CGFloat
    let number: Int?
    let act: () -> Void
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.pickCard")
        let size = CGSize(width: width, height: (width * 1.22).rounded())
        // lint-rules-ignore: short list (a lazy grid has the two or three rows of cards that are on screen)
        Button(action: act) {
            VStack(alignment: .leading, spacing: 9) {
                ClipCover(card: card, size: size, head: width * 0.16, isPointed: isPointed && moves.isFull)
                    .background { if number != nil { RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                    .overlay(alignment: .topLeading) { if let number { NumberTag(number: number, size: 31).offset(x: -10, y: -11).transition(moves.isFull ? .scale(scale: 1.7).combined(with: .opacity) : .opacity) } }
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: ClipsWords.title(card.title)).font(ClipsFont.name(12.5)).foregroundStyle(skin(.text)).lineLimit(2, reservesSpace: true).multilineTextAlignment(.leading)
                    Text(verbatim: ClipsTime.clock(card.stageSec)).font(ClipsFont.read(12)).monospacedDigit().foregroundStyle(skin(.second))
                    // A clip without a title and without a clear line has only its second as a name, and this says why it is here.
                    Text(verbatim: card.shortWords).font(ClipsFont.read(11.5)).foregroundStyle(skin(.second)).lineLimit(1).truncationMode(.tail)
                }
            }
            .frame(width: width, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .animation(moves.animation(ClipsMotion.stamp), value: number)
        .accessibilityLabel("\(card.title), \(ClipsTime.length(card.stageSec))\(card.words.isEmpty ? "" : ", \(card.words)")\(number.map { ", number \($0)" } ?? "")")
        .accessibilityAddTraits(number == nil ? .isButton : [.isButton, .isSelected])
    }
}

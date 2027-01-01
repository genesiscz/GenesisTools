import GenesisKitEditing
import SwiftUI

/// How the picture goes from one clip to the next, as a sign. A look of the person's own has the sign of a wand.
enum JoinSign {
    static func symbol(_ look: String) -> String {
        ["cut": "scissors", "crossfade": "square.on.square", "whip": "rectangle.righthalf.inset.filled.arrow.right", "zoom": "plus.magnifyingglass", "dip-black": "circle.lefthalf.filled", "dip-white": "sun.max.fill",
         "slide": "arrow.left.arrow.right", "blur": "drop.fill",
         "push-up": "arrow.up", "spin": "arrow.clockwise", "sweep": "arrow.down.to.line", "swing": "door.left.hand.open", "stack": "square.stack.fill"][look] ?? "wand.and.stars"
    }
}

/// The coupling of two wagons. A click offers the other ways.
struct JoinChip: View, Equatable {
    let model: CompilationModel
    /// The clip that comes in.
    let entry: ClipsCompilation.Entry
    let join: ClipsCompilation.Entry.ShownJoin
    let size: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isOpen = false
    @State private var isPointed = false

    nonisolated static func == (a: JoinChip, b: JoinChip) -> Bool { a.entry == b.entry && a.join == b.join && a.size == b.size }

    var body: some View {
        let _ = RenderProbe.hit("clips.joinChip")
        let teal = skin(streamer: 2), title = model.title(ofJoin: join.look)
        Button { isOpen.toggle() } label: {
            Image(systemName: JoinSign.symbol(join.look)).font(.system(size: size * 0.44, weight: .bold)).foregroundStyle(skin(.ink))
                .frame(width: size, height: size)
                .background { ZStack { Circle().fill(teal).brightness(-0.35).offset(y: 2.5); Circle().fill(teal) } }
                .overlay { if isOpen { Circle().inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                .scaleEffect(isPointed && moves.isFull ? 1.1 : 1)
                .contentShape(Circle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .instantTooltip("\(title), \(join.ms) ms")
        .popover(isPresented: $isOpen, arrowEdge: .bottom) { JoinSheet(model: model, entry: entry) }
        .accessibilityLabel("\(title) before \(entry.clip.title)")
        .accessibilityHint("Offers other transitions")
    }
}

/// The intro or the end on the board: the card itself, in small. A click opens its controls, and an empty place makes one.
struct CardCell: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let kind: VideoCard.Kind
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.cardCell")
        let card = video.card(kind), isChosen = model.chosen == kind.entry, corner = min(18, size.height * 0.16)
        Button { card == nil ? model.add(kind) : model.choose(isChosen ? nil : kind.entry) } label: {
            VStack(alignment: .leading, spacing: 9) {
                Group {
                    if let card { CardPicture(card: card, path: model.cardPictures.paths[kind], size: size, corner: corner) } else { DashedPlace(words: kind == .intro ? "Intro" : "End", size: size, isLit: isPointed) }
                }
                .overlay { if isChosen { RoundedRectangle(cornerRadius: corner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                .scaleEffect(isPointed && moves.isFull ? 1.04 : 1)
                if let card { Text(verbatim: ClipsTime.clock(card.seconds)).font(ClipsFont.name(13)).monospacedDigit().foregroundStyle(skin(.text)) }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .contextMenu { if card != nil { Button("Take It Out") { model.change(.card(kind, nil)) } } }
        .accessibilityLabel(card.map { "\(kind.title): \($0.words), \(ClipsTime.length($0.seconds))" } ?? "Add \(kind == .intro ? "an intro" : "an end")")
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

/// The card as the service draws it. Until its first picture is there, its colour and its words stand in.
struct CardPicture: View {
    let card: VideoCard
    let path: String?
    let size: CGSize
    let corner: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.cardPicture")
        ZStack {
            HexColor.color(card.look.color ?? card.kind.color)
            if let path { ClipsPicture(filling: path, pixels: max(size.width, size.height) * 2) } else {
                Text(verbatim: card.words).font(.system(size: max(9, size.height * 0.15), weight: .heavy, design: .rounded)).foregroundStyle(skin(.ink)).multilineTextAlignment(.center).minimumScaleFactor(0.6).padding(size.height * 0.08)
            }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
        .contentShape(Rectangle())
    }
}

/// A place that is still free.
struct DashedPlace: View {
    let words: String
    let size: CGSize
    var isLit = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: min(18, size.height * 0.16), style: .continuous)
        VStack(spacing: size.height < 90 ? 3 : 7) {
            Image(systemName: "plus").font(.system(size: size.height < 90 ? 12 : 15, weight: .bold))
            Text(verbatim: words).font(ClipsFont.name(13)).lineLimit(1)
        }
        .foregroundStyle(isLit ? skin(.text) : skin(.second))
        .frame(width: size.width, height: size.height)
        .background(shape.fill(skin(.window)).overlay(shape.fill(skin(.text).opacity(isLit ? 0.08 : 0))))
        .overlay(shape.strokeBorder(isLit ? skin(.text) : skin(.third), style: StrokeStyle(lineWidth: 2, dash: [6, 5])))
        .contentShape(shape)
    }
}

/// The place for one more clip.
struct AddCard: View {
    let model: CompilationModel
    let at: Int
    let size: CGSize
    @State private var isOpen = false
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.addCard")
        if size.width > 0 {
            Button { isOpen = true } label: { DashedPlace(words: "Clip", size: size, isLit: isPointed || isOpen) }
                .buttonStyle(CardPress())
                .onHover { isPointed = $0 }
                .popover(isPresented: $isOpen, arrowEdge: .bottom) { AddSheet(model: model, at: at) }
                .accessibilityLabel("Add a clip as number \(at + 1)")
        }
    }
}

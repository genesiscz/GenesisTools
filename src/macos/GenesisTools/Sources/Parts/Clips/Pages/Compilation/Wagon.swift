import AppKit
import SwiftUI

/// One clip of the video: its picture, as long as it plays, with its number and two grips. Under it the whole clip as a line,
/// of which the coloured part plays, its name, and the words of its note.
struct WagonFace: View, Equatable {
    let entry: ClipsCompilation.Entry
    let face: ClipFace
    let number: Int
    let size: CGSize
    let saysNote: Bool
    /// The ends while a hand pulls them.
    var pulled: ClipsCompilation.Span?
    @Environment(\.clipsSkin) private var skin

    static func == (a: WagonFace, b: WagonFace) -> Bool {
        a.entry == b.entry && a.face == b.face && a.number == b.number && a.size == b.size && a.saysNote == b.saysNote && a.pulled == b.pulled
    }

    private var played: ClipsCompilation.Span { pulled ?? entry.played }

    var body: some View {
        let _ = RenderProbe.hit("clips.wagonFace")
        VStack(alignment: .leading, spacing: 0) {
            WidePoster(face: face, size: size, corner: size.height * 0.13)
                .equatable()
                .overlay(alignment: .leading) { GripMark(height: size.height * 0.4).padding(.leading, 5) }
                .overlay(alignment: .trailing) { GripMark(height: size.height * 0.4).padding(.trailing, 5) }
                .overlay(alignment: .topLeading) { NumberTag(number: number, size: size.height >= 120 ? 31 : 25).offset(x: -9, y: -10) }
            UsedLine(played: played, whole: entry.clip.durationSec, reason: face.reason).frame(width: size.width - 4, height: 4).padding(.leading, 2).padding(.top, 8)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: entry.clip.title).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 0)
                if entry.part.draft == .failed { Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 10.5)).foregroundStyle(skin(.warning)).instantTooltip("This clip could not be drawn") }
                Text(verbatim: ClipsTime.clock((played.toSec - played.fromSec).rounded())).font(ClipsFont.name(13)).monospacedDigit().foregroundStyle(skin(.second)).fixedSize()
            }
            .padding(.top, 6)
            if saysNote { NoteLine(note: entry.shows.note).padding(.top, 4) }
        }
        .frame(width: size.width, alignment: .topLeading)
    }
}

private struct GripMark: View {
    let height: CGFloat

    var body: some View { Capsule().fill(.white).frame(width: 5, height: height).shadow(color: .black.opacity(0.45), radius: 2, y: 1).accessibilityHidden(true) }
}

/// The whole clip as a line. Its coloured part is what plays.
struct UsedLine: View {
    let played: ClipsCompilation.Span
    let whole: Double
    let reason: ClipsReason?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.usedLine")
        GeometryReader { place in
            let scale = place.size.width / max(0.1, whole)
            ZStack(alignment: .leading) {
                Capsule().fill(skin(.text).opacity(0.16))
                Capsule().fill(skin(reason)).frame(width: max(4, (played.toSec - played.fromSec) * scale)).offset(x: played.fromSec * scale)
            }
        }
        .accessibilityHidden(true)
    }
}

private struct NoteLine: View {
    let note: ClipsCompilation.Entry.ShownNote
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.noteLine")
        HStack(spacing: 7) {
            NoteStamp(style: note.isShown ? note.style : ClipsCompilation.Note.none)
            Text(verbatim: note.isShown ? note.filled.joined(separator: ", ") : "No note").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1).truncationMode(.tail)
            if note.byHand {
                Image(systemName: "hand.raised.fill").font(.system(size: 10)).foregroundStyle(skin(.second)).instantTooltip("You changed this note in the editor, so the plan leaves it")
            }
            Spacer(minLength: 0)
        }
        .frame(height: 20)
    }
}

/// A wagon on the board: a click chooses it, a second one opens the clip, a drag lifts it, and a grip sets where it starts or ends.
/// Two of them are the same when they show the same, so a drag draws only the ones that move aside.
struct Wagon: View, Equatable {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    let face: ClipFace
    let number: Int
    let frame: CGRect
    let measure: TrainMeasure
    let isHole: Bool
    let lift: (String, CGPoint) -> Void

    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var pull: Pull?
    @State private var isPointed = false
    @GestureState private var isDown = false

    nonisolated static func == (a: Wagon, b: Wagon) -> Bool {
        a.entry == b.entry && a.face == b.face && a.number == b.number && a.frame == b.frame && a.measure == b.measure && a.isHole == b.isHole
    }

    struct Pull: Equatable { let isStart: Bool; var span: ClipsCompilation.Span }

    private var isChosen: Bool { model.chosen == entry.id }

    var body: some View {
        let _ = RenderProbe.hit("clips.wagon")
        let width = pull.map { measure.wagon($0.span.toSec - $0.span.fromSec) } ?? frame.width, corner = frame.height * 0.13
        ZStack(alignment: .topLeading) {
            if isHole {
                RoundedRectangle(cornerRadius: corner, style: .continuous).fill(skin(face.reason).opacity(0.12))
                    .overlay(RoundedRectangle(cornerRadius: corner, style: .continuous).strokeBorder(skin(face.reason), style: StrokeStyle(lineWidth: 2.5, dash: [7, 5])))
                    .frame(width: frame.width, height: frame.height)
            }
            Button { model.choose(isChosen ? nil : entry.id) } label: {
                WagonFace(entry: entry, face: face, number: number, size: CGSize(width: width, height: frame.height), saysNote: measure.saysNote, pulled: pull?.span)
                    .equatable()
                    .contentShape(Rectangle())
            }
            .buttonStyle(CardPress())
            .simultaneousGesture(TapGesture(count: 2).onEnded { model.edit(entry.id) })
            .highPriorityGesture(carry)
            .background(alignment: .top) {
                if isChosen { RoundedRectangle(cornerRadius: corner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3).frame(width: width, height: frame.height) }
            }
            .opacity(isHole ? 0 : 1)
            if !isHole {
                grip(isStart: true).frame(width: 16, height: frame.height).offset(x: -1)
                grip(isStart: false).frame(width: 16, height: frame.height).offset(x: width - 15)
            }
        }
        // The other end stays where it is, so the grip is always under the finger.
        .offset(x: pull?.isStart == true ? frame.width - width : 0)
        .frame(width: frame.width, alignment: .topLeading)
        .onHover { isPointed = $0 }
        .contextMenu { WagonActions(model: model, entry: entry) }
        .onChange(of: isDown) { if !isDown { model.hand.drop { model.move($0, to: $1) } } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .accessibilityHint("Option and the arrows move it")
        .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { model.choose(entry.id) }
        .accessibilityActions { WagonActions(model: model, entry: entry, isSpoken: true) }
    }

    private var carry: some Gesture {
        DragGesture(minimumDistance: TrainHand.least, coordinateSpace: .named(TrainBoard.space))
            .updating($isDown) { _, down, _ in down = true }
            .onChanged { drag in
                let hand = model.hand
                guard !hand.isLetGo, pull == nil else { return }
                if hand.carried?.id != entry.id || hand.isLanding { lift(entry.id, drag.startLocation) }
                hand.move(to: drag.location, speed: drag.velocity.width)
            }
    }

    private func grip(isStart: Bool) -> some View {
        Color.clear.contentShape(Rectangle())
            .editorResizeCursor()
            .highPriorityGesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(TrainBoard.space))
                .onChanged { drag in
                    StepPace.step("clips.wagon.trim.drag")
                    if pull == nil { model.choose(entry.id) }
                    let span = Self.pulled(entry, isStart: isStart, by: drag.translation.width, perSecond: measure.perSecond)
                    if pull?.span != span { model.show(second: isStart ? span.fromSec : max(span.fromSec, span.toSec - 0.1)) }
                    pull = Pull(isStart: isStart, span: span)
                }
                .onEnded { _ in
                    StepPace.end("clips.wagon.trim.drag")
                    if let span = pull?.span { model.trim(entry.id, from: span.fromSec, to: span.toSec) }
                    withAnimation(moves == .none ? nil : TrainBoard.aside) { pull = nil }
                })
            .instantTooltip(isStart ? "Drag to start later or earlier" : "Drag to end earlier or later")
    }

    /// The ends of the clip after a grip went so many points, to a tenth of a second.
    static func pulled(_ entry: ClipsCompilation.Entry, isStart: Bool, by way: CGFloat, perSecond: CGFloat) -> ClipsCompilation.Span {
        let by = Double(way / max(0.1, perSecond)), whole = entry.clip.durationSec
        func round(_ second: Double) -> Double { (second * 10).rounded() / 10 }
        return isStart ? .init(fromSec: round(max(0, min(entry.played.toSec - 1, entry.played.fromSec + by))), toSec: entry.played.toSec)
            : .init(fromSec: entry.played.fromSec, toSec: min(whole, round(max(entry.played.fromSec + 1, entry.played.toSec + by))))
    }

    private var spoken: String {
        let count = model.open?.entries.count ?? number
        return ["Clip \(number) of \(count)", entry.clip.title, entry.clip.streamer, ClipsTime.length(entry.playsSec), entry.shows.note.isShown ? "note: \(entry.shows.note.filled.joined(separator: ", "))" : "no note",
                entry.shows.note.byHand ? "note changed by hand" : nil, entry.part.draft == .toMake ? "not drawn yet" : nil, face.isGone ? "its movie is gone" : nil].compactMap { $0 }.joined(separator: ", ")
    }
}

/// What can be done with a clip of the video, for the right button and for VoiceOver.
struct WagonActions: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    /// VoiceOver cannot pull a grip, so it gets the ends as actions.
    var isSpoken = false

    var body: some View {
        let _ = RenderProbe.hit("clips.wagonActions")
        let ids = model.open?.entries.map(\.id) ?? [], now = ids.firstIndex(of: entry.id) ?? 0
        if now > 0 { Button("Move earlier") { model.move(entry.id, to: now - 1) } }
        if now < ids.count - 1 { Button("Move later") { model.move(entry.id, to: now + 1) } }
        if now > 1 { Button("Move to the front") { model.move(entry.id, to: 0) } }
        if now < ids.count - 2 { Button("Move to the end") { model.move(entry.id, to: ids.count - 1) } }
        if isSpoken {
            Button("Start one second later") { model.trim(entry.id, from: entry.played.fromSec + 1, to: entry.played.toSec) }
            Button("Start one second earlier") { model.trim(entry.id, from: entry.played.fromSec - 1, to: entry.played.toSec) }
            Button("End one second earlier") { model.trim(entry.id, from: entry.played.fromSec, to: entry.played.toSec - 1) }
            Button("End one second later") { model.trim(entry.id, from: entry.played.fromSec, to: entry.played.toSec + 1) }
        } else { Divider() }
        Button("Change This Clip…") { model.edit(entry.id) }
        Button("Take It Out") { model.remove(entry.id) }
    }
}

import SwiftUI

/// A card that a person can take: it answers the pointer, a click puts the clip on the stage, a second one opens it, and the
/// right button has every action. Its signs hang over the edge, viewers at the upper right and what happens at the lower left.
struct ClipCell: View {
    let shell: ShellModel
    let card: ClipCard
    var size = ClipsMeasure.card
    var head = ClipsMeasure.head
    /// A row tells why each clip is here, the wall only shows them, and on the night there is no room for words.
    /// Among the clips that are ready to go out every one is kept, so there is no stamp, and the sign of its reason stands there.
    enum Setting { case row, wall, night, land, ready }
    var setting = Setting.row
    var isLarge: Bool { size.width >= 100 }

    @Environment(\.clipsSkin) private var skin
    @Environment(\.colorScheme) private var face
    @ClipsMoves private var moves
    @State private var isPointed = false
    @State private var plays = false
    @Environment(\.clipsIsLookedAt) private var isLookedAt

    private var stage: ClipCard.Stage { shell.stage(of: card) }
    private var isChosen: Bool { shell.mark(card.id).isChosen }
    /// Who does not want clips to play when he chooses one does not want them to play under the pointer either.
    private var mayPlay: Bool { (isPointed || shell.mark(card.id).isPointed) && isLookedAt && moves.isFull && shell.choices.hoverMovies == .all && shell.playsChosen }

    var body: some View {
        let _ = RenderProbe.hit("clips.clipCell")
        Button { shell.choose(card.id) } label: {
            VStack(alignment: .leading, spacing: setting == .wall ? 10 : 13) {
                cover
                if setting != .night, setting != .land { words }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .simultaneousGesture(TapGesture(count: 2).onEnded { shell.open(clip: card.id) })
        .onHover { inside in
            withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside }
        }
        .task(id: mayPlay) {
            guard mayPlay else { return plays = false }
            // A pointer that only passes over a card starts nothing.
            try? await Task.sleep(for: ClipsMotion.hoverDelay)
            guard !Task.isCancelled else { return }
            plays = true
            // A pointer that was left lying on a card does not keep the Mac at work.
            try? await Task.sleep(for: .seconds(HoverMovie.seconds * HoverMovie.rounds))
            if !Task.isCancelled { withAnimation(moves.animation(ClipsMotion.fade)) { plays = false } }
        }
        .contextMenu { ClipActions(shell: shell, card: card) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
        .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
        .accessibilityAction { shell.choose(card.id) }
        .accessibilityAction(named: "Keep") { shell.decide(card.id, .kept) }
        .accessibilityAction(named: "Drop") { shell.decide(card.id, .dropped) }
        .accessibilityAction(named: "Change") { shell.open(clip: card.id) }
        .id(card.id)
    }

    private var cover: some View {
        ClipCover(card: card, size: size, head: head, isPointed: isPointed && moves.isFull, plays: plays && stage != .dropped, saysStep: setting == .night || setting == .land)
            .background { if isChosen { ring } }
            .overlay(alignment: .topTrailing) { viewers }
            .overlay(alignment: .trailing) {
                if card.danger?.isRed == true { DangerMark(size: 15).frame(width: 24, height: 24).background(skin(.window), in: Circle()).offset(x: 8) }
            }
            .overlay { if card.gone != nil { GoneSign(size: min(44, size.width * 0.36)) } }
            .overlay(alignment: .bottomLeading) { state }
            .overlay(alignment: setting == .night ? .topLeading : .bottomLeading) { stamp }
            // A dropped one falls back: grey, faint and smaller. It stays solid, or the night would show through his face.
            .grayscale(stage == .dropped ? 1 : 0)
            .contrast(stage == .dropped ? 0.42 : 1)
            .brightness(stage == .dropped ? (face == .dark ? -0.3 : 0.26) : 0)
            .scaleEffect(stage == .dropped ? 0.92 : 1, anchor: .bottom)
            .rotationEffect(.degrees(stage == .dropped ? 3 : 0))
            .offset(y: stage == .dropped ? 4 : 0)
            .scaleEffect(isPointed && moves.isFull && stage != .dropped ? 1.06 : 1)
    }

    private var ring: some View {
        RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3)
    }

    @ViewBuilder private var viewers: some View {
        if let count = card.viewers, card.isShown, setting == .row {
            let side = (32 + min(10, CGFloat(count) * 0.42)) * (isLarge ? 1 : 0.8)
            ReasonSign(reason: .viewers, size: side, number: count, tilt: SignDrawing.tilt(card.id, 1), says: card.viewersSay ?? "")
                .offset(x: 11, y: -11)
        }
    }

    /// Where it is out wins over what happens in it.
    @ViewBuilder private var state: some View {
        if let out = card.out, !out.isEmpty {
            HStack(spacing: 4) {
                ForEach(out, id: \.platform) { SiteSign(platform: $0.platform, size: 15) }
                if let views = out.compactMap(\.views).max() {
                    Text(verbatim: ClipsNumbers.whole(views)).font(ClipsFont.part(12.5)).foregroundStyle(skin(.ink)).monospacedDigit().padding(.trailing, 3)
                }
            }
            .padding(.horizontal, 5)
            .frame(height: 26)
            .background(skin(.paper), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .shadow(color: .black.opacity(0.28), radius: 4.5, y: 3)
            .offset(x: 8, y: -8)
        } else if card.isShown, stage == .new || stage == .dropped || setting == .ready, let happens = card.happens, setting == .row || setting == .ready, isLarge {
            ReasonSign(reason: happens, size: 38, tilt: SignDrawing.tilt(card.id, 2), says: card.why.first { $0.reason == happens }?.say)
                .offset(x: -9, y: 9)
        }
    }

    @ViewBuilder private var stamp: some View {
        if stage == .planned || stage == .kept && setting != .ready && (setting != .wall || shell.stampsWall) {
            StampSign(words: stage == .kept ? "kept" : "planned", by: stage == .kept && shell.tellsWho ? card.agent : nil, size: isLarge ? 50 : 40, tilt: SignDrawing.tilt(card.id, 3))
                .offset(x: setting == .night ? -12 : -10, y: setting == .night ? 14 : setting == .land ? -6 : 2)
                .transition(moves.isFull ? .scale(scale: 2.3).combined(with: .opacity) : .opacity)
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 1) {
            // A name says what happens, and its second half is the joke, so it gets a second line and no three dots.
            Text(verbatim: ClipsWords.title(card.title)).font(ClipsFont.name(13.5)).foregroundStyle(card.isShown ? skin(.text) : skin(.second)).lineLimit(isLarge ? 2 : 1).multilineTextAlignment(.leading)
            if setting == .row || setting == .ready || !card.ready {
                // A narrow card says the same in fewer words, and never half a word.
                // No ForEach in here: two equal sentences have one id, and ViewThatFits stops the app for that.
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: line(card.words)).lineLimit(1)
                    Text(verbatim: line(card.shortWords)).lineLimit(1).truncationMode(.tail)
                }
                .font(ClipsFont.read(11.5))
                .foregroundStyle(skin(.second))
            }
        }
        .truncationMode(.tail)
        .allowsTightening(true)
        .frame(width: size.width + 6, alignment: .leading)
        .frame(width: size.width, alignment: .leading)
    }

    /// Why it cannot be played comes before why it was chosen.
    private func line(_ words: String) -> String {
        if card.gone != nil { return "Its movie is gone" }
        if card.ready { return words }
        if let making = card.making { return "Being made, \(making.at) of \(making.of)" }
        return shell.isAtWork(on: card) ? "Waits for its turn" : "Not ready yet"
    }

    private var spoken: String {
        [card.danger?.isRed == true ? "Dangerous" : "", card.title, line(card.words), card.isShown ? "" : card.step ?? "", ClipsTime.length(card.stageSec), stage == .new ? "not decided" : stage.rawValue + (card.agent.map { " by \($0)" } ?? "")].filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// A card goes down a little under the finger and has no other look of a button.
struct CardPress: ButtonStyle {
    @ClipsMoves private var moves

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && moves.isFull ? 0.98 : 1)
            .animation(configuration.isPressed ? ClipsMotion.press : ClipsMotion.release, value: configuration.isPressed)
    }
}

/// Every action of a clip, for the right button on its card.
struct ClipActions: View {
    let shell: ShellModel
    let card: ClipCard

    var body: some View {
        let stage = shell.stage(of: card)
        Button(stage == .kept ? "Not Decided" : "Keep") { shell.decide(card.id, stage == .kept ? .new : .kept) }.disabled(!card.ready)
        Button(stage == .dropped ? "Take It Back" : "Drop") { shell.decide(card.id, stage == .dropped ? .new : .dropped) }
        Divider()
        if !card.isShown { Button("Make It Ready") { shell.finish(card) } }
        Button("Change…") { shell.open(clip: card.id) }.disabled(card.gone != nil)
        Button("Text to Post…") { shell.open(text: card.id) }.disabled(!card.ready)
        if let recording = card.recordingId { Button("Show the Recording") { shell.open(recording: recording, at: card.atSec) } }
        if let cover = card.cover {
            Divider()
            Button(cover.poster == true ? "Use His Cut-out Anyway" : "Not This Face") { shell.cutOut(card.id, cover.poster == true) }.disabled(!shell.can(ClipsAPI.Cover.name))
        }
    }
}

/// Numbers as a card has room for them.
enum ClipsNumbers {
    private static let english = Locale(identifier: "en_US")

    /// "2,140"
    static func whole(_ number: Int) -> String { number.formatted(.number.locale(english)) }
    /// "2.1k", "840"
    static func short(_ number: Int) -> String {
        guard number >= 1000 else { return "\(number)" }
        let (value, unit) = number >= 1_000_000 ? (Double(number) / 1_000_000, "M") : (Double(number) / 1000, "k")
        return (value < 10 ? value.formatted(.number.precision(.fractionLength(0...1)).locale(english)) : "\(Int(value))") + unit
    }
}

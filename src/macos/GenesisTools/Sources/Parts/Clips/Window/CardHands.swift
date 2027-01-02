import GenesisKit
import GenesisKitEditing
import SwiftUI

/// The small face that lies on the game, under the hand: a drag moves it and a corner sizes it. It is drawn here from one
/// frame of the stream, so it follows the hand at once; the renderer's still takes over when the hand rests.
struct CardHands: View {
    let model: ClipsWindowModel
    let picture: CGRect
    /// The card and its values where the hand took it.
    @State private var start: ClipsLayout.Card?
    @State private var values: [String: ClipsValue] = [:]
    @State private var guides = HandleSnap.Guides()
    @State private var isPointed = false
    /// The card as the hand left it, until the still of the edit has it.
    @State private var isDrawn = false

    var body: some View {
        let _ = RenderProbe.hit("clips.cardHands")
        if let layout = model.layoutShown, let card = layout.card {
            ZStack(alignment: .topLeading) {
                if isDrawn {
                    LayoutPicture(layout: layout, image: model.layout.frame, canvas: Double(model.stageShape))
                        .frame(width: picture.width, height: picture.height).position(x: picture.midX, y: picture.midY).allowsHitTesting(false)
                }
                if start != nil { SafeZone(picture: picture, guides: guides) }
                hand(card)
            }
            .onChange(of: isShown) { _, isShown in if isShown, start == nil { isDrawn = false } }
            // A drag that another app breaks off never says that it ended.
            .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in breakOff() }
        }
    }

    private var isShown: Bool { model.edit.isCaughtUp && !model.edit.isBehind }

    private func hand(_ card: ClipsLayout.Card) -> some View {
        HandleBox(rect: WebcamFrame.rect(card.box, in: picture), look: HandleLook(line: .white.opacity(isPointed || start != nil ? 1 : 0), radius: 4),
                  corners: isPointed || start != nil ? HandleCorner.allCases : [], sizeTip: "Drag to change the size",
                  move: { _, by in move(by, card) }, resize: { corner, _, by in pull(corner, by, card) }, drop: drop) { hand in
            hand.shadow(color: .black.opacity(0.6), radius: 1)
                .simultaneousGesture(TapGesture().onEnded { model.choose(ItemRef(kind: ClipsKind.part, id: "camera")) })
                .onContinuousHover { phase in
                    if case .active = phase { NSCursor.openHand.set() } else { NSCursor.arrow.set() }
                }
                .accessibilityElement()
                .accessibilityLabel("Face")
                .accessibilityAction(named: "Higher") { step(.init(width: 0, height: -0.05), card) }
                .accessibilityAction(named: "Lower") { step(.init(width: 0, height: 0.05), card) }
                .accessibilityAction(named: "To the left") { step(.init(width: -0.05, height: 0), card) }
                .accessibilityAction(named: "To the right") { step(.init(width: 0.05, height: 0), card) }
        }
        // The corners stand on the frame, half outside of it: the pointer stays with the card on its way to them.
        .onContinuousHover(coordinateSpace: .local) { phase in
            guard start == nil else { return }
            let near = if case .active(let place) = phase { WebcamFrame.rect(card.box, in: picture).insetBy(dx: -10, dy: -10).contains(place) } else { false }
            if isPointed != near { isPointed = near }
        }
    }

    private func take(_ card: ClipsLayout.Card) -> ClipsLayout.Card {
        if let start { return start }
        model.player.pause()
        (start, isDrawn) = (card, model.layout.frame != nil)
        return card
    }

    private func move(_ by: CGSize, _ card: ClipsLayout.Card) {
        // A hand that clicks shakes by a point or two.
        guard start != nil || hypot(by.width, by.height) >= 3 else { return }
        NSCursor.closedHand.set()
        let (next, lines) = take(card).moved(by, in: picture.size, isFree: NSEvent.modifierFlags.contains(.command))
        if guides != lines { guides = lines }
        show(next)
    }

    private func pull(_ corner: HandleCorner, _ by: CGSize, _ card: ClipsLayout.Card) { show(take(card).pulled(corner, by, in: picture.size)) }

    private func show(_ next: [String: ClipsValue]) {
        StepPace.step("clips.layout.drag")
        values = next
        model.layout.hold(next)
    }

    private func drop() {
        guard let from = start else { return }
        StepPace.end("clips.layout.drag")
        HubMainBusy.measure("clips.editor.layoutDrop")
        let next = values
        (start, values, guides) = (nil, [:], HandleSnap.Guides())
        guard !next.isEmpty else { return }
        model.settle(from.name(of: next), values: next)
        if isShown { isDrawn = false }
    }

    /// Nobody let go of it anywhere, so it goes back to where it was.
    private func breakOff() {
        guard start != nil else { return }
        (start, values, guides, isDrawn) = (nil, [:], HandleSnap.Guides(), false)
        model.layout.release()
    }

    private func step(_ by: CGSize, _ card: ClipsLayout.Card) {
        let (next, _) = card.moved(.init(width: by.width * picture.width, height: by.height * picture.height), in: picture.size, isFree: true)
        model.settle(card.name(of: next), values: next)
    }
}

extension ClipsLayout {
    /// A part that lies on another one, where a person may put it.
    struct Card: Equatable {
        let box: ClipsBox
        let width: ClipsParam

        /// Its place after the hand went this far, held at the middle and at the edges of the picture unless it is free.
        func moved(_ by: CGSize, in size: CGSize, isFree: Bool) -> (values: [String: ClipsValue], guides: HandleSnap.Guides) {
            let free = box.around(.init(x: box.middle.x + by.width / size.width, y: box.middle.y + by.height / size.height)).inside
            let (next, guides) = MarkSnap.snapped(free, in: size, isFree: isFree)
            return (["place": .place(next.inside.middle)], guides)
        }

        /// The corner goes with the hand and the middle stays. The place is a value too: a card that stood where the service
        /// put it would look for another corner at another size.
        func pulled(_ corner: HandleCorner, _ by: CGSize, in size: CGSize) -> [String: ClipsValue] {
            let out = (by.width * (corner.isRight ? 1 : -1) + by.height * (corner.isBottom ? 1 : -1)) / 2
            return ["width": .number(width.fitted(box.width + 2 * out / size.width)), "place": .place(box.middle)]
        }

        func name(of values: [String: ClipsValue]) -> String {
            guard let next = values["width"]?.number else { return "Move the Face" }
            return next < box.width ? "Face Smaller" : "Face Larger"
        }
    }

    var card: Card? {
        guard let box = parts.first(where: \.over)?.canvas, let width = params.first(where: { $0.id == "width" }), params.contains(where: { $0.id == "place" }) else { return nil }
        return Card(box: box, width: width)
    }
}

extension ClipsWindowModel {
    /// A small face stands on the game at this second, and a hand can take it.
    var hasCard: Bool { !player.isPlaying && scene?.holds(player.second) == true && layoutShown?.card != nil }
}

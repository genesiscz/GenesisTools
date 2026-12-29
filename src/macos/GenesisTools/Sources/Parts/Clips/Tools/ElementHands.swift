import GenesisKit
import GenesisKitEditing
import SwiftUI

/// The texts and notes of a person on the clip. The pointer shows the frame of one, a click chooses it, a drag moves it, a
/// corner makes it larger and the dot over it turns it. Nothing stands on the letters.
struct ElementHands: View {
    let model: ClipsWindowModel
    let picture: CGRect
    @State private var held: Held?
    @State private var guides = HandleSnap.Guides()
    @State private var pointed: String?

    private struct Held {
        let item: ClipsItem
        let second: Double
        let start: ClipsBox
        var box: ClipsBox
        var factor = 1.0
        var turn: Double?
        var id: String { item.id }
        /// The values as the edit has them. They come a moment after the hand took it.
        var values: [String: ClipsJSON]?
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.elementHands")
        ZStack(alignment: .topLeading) {
            if held != nil { SafeZone(picture: picture, guides: guides) }
            if !model.player.isPlaying {
                // lint-rules-ignore: short list (the texts that stand on the picture at one second)
                ForEach(shown) { item in
                    if let box = item.box(at: model.player.second) {
                        // The chosen one is on top, so that its corners can be taken.
                        hand(item, box).zIndex(model.chosenText?.id == item.id ? 1 : 0).allowsHitTesting(!model.lets(through: item))
                    }
                }
            }
        }
        // A drag that another app or another choice breaks off never says that it ended, and its shade would stay on the clip.
        .onChange(of: model.chosenText?.id) { _, id in if let held, held.id != id { breakOff() } }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didResignActiveNotification)) { _ in breakOff() }
    }

    /// The text goes back to where it was: nobody let go of it anywhere.
    private func breakOff() {
        guard held != nil else { return }
        (held, guides) = (nil, HandleSnap.Guides())
        model.edit.drop(item: model.player.second)
    }

    /// What is held stays, also while the list of the elements is read again.
    private var shown: [ClipsItem] {
        let second = model.player.second
        return model.items.filter { $0.kind == "text" && $0.by.who != .effect && ($0.holds(second) || $0.id == held?.id) }
    }

    private func hand(_ item: ClipsItem, _ box: ClipsBox) -> some View {
        let isChosen = model.chosenText?.id == item.id, degrees = (held?.id == item.id ? held?.turn : nil) ?? item.turn(at: model.player.second), frame = WebcamFrame.rect(held?.id == item.id ? held?.box ?? box : box, in: picture)
        return HandleBox(rect: frame.insetBy(dx: min(-5, (frame.width - 24) / 2), dy: min(-4, (frame.height - 22) / 2)),
                         look: HandleLook(line: .white.opacity(isChosen ? 1 : pointed == item.id ? 0.7 : 0), radius: 4),
                         corners: isChosen ? HandleCorner.allCases : [], sizeTip: "Drag to change the size",
                         move: { _, by in drag(by, item, box) }, resize: { corner, _, by in pull(corner, by, item, box) }, drop: { release(item) }) { hand in
            hand.shadow(color: .black.opacity(0.6), radius: 1)
                .simultaneousGesture(SpatialTapGesture().onEnded { tap in
                    model.click(at: CGPoint(x: (tap.location.x - picture.minX) / picture.width, y: (tap.location.y - picture.minY) / picture.height), in: picture.size, on: model.ref(of: item))
                    if model.chosenText != nil { model.edit.holdsMark = true }
                })
                .onContinuousHover { phase in
                    if case .active = phase {
                        pointed = item.id
                        NSCursor.openHand.set()
                    } else {
                        if pointed == item.id { pointed = nil }
                        NSCursor.arrow.set()
                    }
                }
                .accessibilityElement()
                .accessibilityLabel(item.title)
                .accessibilityHint("The arrow keys move it")
                .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { model.choose(text: item) }
        }
        .turning(degrees, under: QuickBar.isOver(HandleArea(frame, turn: degrees).bounds.offsetBy(dx: 0, dy: -picture.minY)) ? picture.maxY : nil, set: isChosen ? { turned(to: $0, item, box) } : nil)
    }

    private func take(_ item: ClipsItem, _ box: ClipsBox) {
        guard held == nil else { return }
        if !model.isChosen(item) { model.choose(text: item) }
        model.player.pause()
        held = Held(item: item, second: model.player.second, start: box, box: box)
        Task {
            let read = await model.values(of: item)
            if held?.id == item.id { held?.values = read }
        }
    }

    private func drag(_ by: CGSize, _ item: ClipsItem, _ box: ClipsBox) {
        // A hand that clicks shakes by a point or two.
        guard held != nil || hypot(by.width, by.height) >= 3 else { return }
        take(item, box)
        guard let start = held?.start else { return }
        let free = start.around(.init(x: start.middle.x + by.width / picture.width, y: start.middle.y + by.height / picture.height))
        let (next, lines) = MarkSnap.snapped(free, in: picture.size, isFree: NSEvent.modifierFlags.contains(.command))
        held?.box = next
        if guides != lines { guides = lines }
        show(item)
    }

    private func pull(_ corner: HandleCorner, _ by: CGSize, _ item: ClipsItem, _ box: ClipsBox) {
        take(item, box)
        guard let start = held?.start else { return }
        // Away from the middle is larger, whichever corner the hand has.
        let half = CGSize(width: start.width * picture.width / 2 + 5, height: start.height * picture.height / 2 + 4)
        let out = CGSize(width: by.width * (corner.isRight ? 1 : -1), height: by.height * (corner.isBottom ? 1 : -1))
        let factor = min(6, max(0.2, 1 + (out.width * half.width + out.height * half.height) / (half.width * half.width + half.height * half.height)))
        let width = start.width * factor, height = start.height * factor
        held?.factor = factor
        held?.box = ClipsBox(x: start.middle.x - width / 2, y: start.middle.y - height / 2, width: width, height: height)
        show(item)
    }

    private func turned(to turn: Double, _ item: ClipsItem, _ box: ClipsBox) {
        take(item, box)
        held?.turn = turn
        show(item)
    }

    /// The still follows the hand; nothing is saved yet.
    private func show(_ item: ClipsItem) {
        guard let held, let values = Self.changed(held) else { return }
        model.edit.hold(item.id, values, at: held.second)
    }

    private func release(_ item: ClipsItem) {
        guides = HandleSnap.Guides()
        guard let last = held else { return }
        held = nil
        Task {
            var last = last
            if last.values == nil { last.values = await model.values(of: item) }
            guard let values = Self.changed(last) else { return }
            model.set(item, values, named: "\(last.turn != nil ? "Turn" : last.factor == 1 ? "Move" : last.factor > 1 ? "Larger" : "Smaller") \(item.title)")
        }
    }

    /// The place, the size or the turn that the hand gave it: as far from the old ones as the frame went. One with keys was where
    /// they had it at that second.
    private static func changed(_ held: Held) -> [String: ClipsJSON]? {
        guard let values = held.values else { return nil }
        let place = held.item.motion?.place(at: Int64(sec: held.second)), rounded = { (value: Double) in ClipsJSON.number((value * 10_000).rounded() / 10_000) }
        let next: [String: ClipsJSON]
        if let turn = held.turn {
            next = ["turn": .number(turn)]
        } else if held.factor != 1 {
            guard let size = place?.size ?? values["size"]?.amount else { return nil }
            // A picture has no words, and its size is its own (0.01 to 0.4).
            let most = values["text"]?.string.map { TextSize.most($0, behindPerson: values["behind"]?.string == "person") } ?? 0.4
            next = ["size": rounded(min(most, max(0.01, size * held.factor)))]
        } else {
            next = ["x": rounded((place?.x ?? values["x"]?.amount ?? held.start.middle.x) + held.box.middle.x - held.start.middle.x),
                    "y": rounded((place?.y ?? values["y"]?.amount ?? held.start.middle.y) + held.box.middle.y - held.start.middle.y)]
        }
        return held.item.placed(next, at: held.second)
    }
}

extension ClipsWindowModel {
    /// Every value of an element, as its own operation of the edit names them.
    func values(of item: ClipsItem) async -> [String: ClipsJSON]? {
        guard let id = clipID else { return nil }
        return try? await backend.call(ClipsAPI.GetItem.self, .init(clipId: id, id: item.id)).values
    }

    /// The arrow keys move the chosen text: small steps, and one change when they stop.
    func nudge(text item: ClipsItem, _ right: Double, _ down: Double) {
        let before = nudged?.id == item.id ? nudged : nil
        nudged = (item.id, (before?.x ?? 0) + right, (before?.y ?? 0) + down)
        nudging?.cancel()
        // The keys were meant for this clip: another one can have an element with the same id by the time they rest.
        let clip = clipID
        nudging = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard let self, !Task.isCancelled, self.clipID == clip else { self?.nudged = nil; return }
            guard let by = self.nudged, let values = await self.values(of: item), self.clipID == clip else { return }
            let second = self.player.second, place = item.motion?.place(at: Int64(sec: second))
            guard let x = place?.x ?? values["x"]?.amount, let y = place?.y ?? values["y"]?.amount else { return }
            self.nudged = nil
            self.set(item, item.placed(["x": .number(min(1, max(0, x + by.x))), "y": .number(min(1, max(0, y + by.y)))], at: second), named: "Move \(item.title)")
        }
    }
}

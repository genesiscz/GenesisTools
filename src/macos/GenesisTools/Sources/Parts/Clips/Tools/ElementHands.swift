import GenesisKit
import GenesisKitEditing
import SwiftUI

/// The texts and notes of a person on the clip. The pointer shows the frame of one, a click chooses it, a drag moves it, and a
/// corner makes it larger. Nothing stands on the letters.
struct ElementHands: View {
    let model: ClipsWindowModel
    let picture: CGRect
    @State private var held: Held?
    @State private var guides = HandleSnap.Guides()
    @State private var pointed: String?

    private struct Held {
        let id: String
        let start: ClipsBox
        var box: ClipsBox
        var factor = 1.0
        /// The values as the edit has them. They come a moment after the hand took it.
        var values: [String: ClipsJSON]?
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            if held != nil { SafeZone(picture: picture, guides: guides) }
            if !model.player.isPlaying {
                // lint-rules-ignore: short list (the texts that stand on the picture at one second)
                ForEach(shown) { item in if let box = item.box { hand(item, box) } }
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
        let isChosen = model.chosenText?.id == item.id, frame = WebcamFrame.rect(held?.id == item.id ? held?.box ?? box : box, in: picture)
        return HandleBox(rect: frame.insetBy(dx: min(-5, (frame.width - 24) / 2), dy: min(-4, (frame.height - 22) / 2)),
                         look: HandleLook(line: .white.opacity(isChosen ? 1 : pointed == item.id ? 0.7 : 0), radius: 4),
                         corners: isChosen ? HandleCorner.allCases : [], sizeTip: "Drag to change the size",
                         move: { _, by in drag(by, item, box) }, resize: { corner, _, by in pull(corner, by, item, box) }, drop: { release(item) }) { hand in
            hand.shadow(color: .black.opacity(0.6), radius: 1)
                .simultaneousGesture(TapGesture().onEnded {
                    model.choose(text: item)
                    model.edit.holdsMark = true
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
    }

    private func take(_ item: ClipsItem, _ box: ClipsBox) {
        guard held == nil else { return }
        if !model.isChosen(item) { model.choose(text: item) }
        model.player.pause()
        held = Held(id: item.id, start: box, box: box)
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

    /// The still follows the hand; nothing is saved yet.
    private func show(_ item: ClipsItem) {
        guard let held, let values = Self.changed(held) else { return }
        model.edit.hold(item.id, values, at: model.player.second)
    }

    private func release(_ item: ClipsItem) {
        guides = HandleSnap.Guides()
        guard let last = held else { return }
        held = nil
        Task {
            var last = last
            if last.values == nil { last.values = await model.values(of: item) }
            guard let values = Self.changed(last) else { return }
            model.set(item, values, named: last.factor == 1 ? "Move \(item.title)" : "\(last.factor > 1 ? "Larger" : "Smaller") \(item.title)")
        }
    }

    /// The place and the size that the hand gave it: as far from the old ones as the frame went.
    private static func changed(_ held: Held) -> [String: ClipsJSON]? {
        guard let values = held.values else { return nil }
        if held.factor != 1 {
            guard let size = values["size"]?.amount else { return nil }
            return ["size": .number(min(0.4, max(0.01, (size * held.factor * 10_000).rounded() / 10_000)))]
        }
        func moved(_ key: String, _ by: Double, _ start: Double) -> ClipsJSON { .number((((values[key]?.amount ?? start) + by) * 10_000).rounded() / 10_000) }
        return ["x": moved("x", held.box.middle.x - held.start.middle.x, held.start.middle.x), "y": moved("y", held.box.middle.y - held.start.middle.y, held.start.middle.y)]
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
        nudging = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(350))
            guard let self, !Task.isCancelled, let by = self.nudged, let values = await self.values(of: item), let x = values["x"]?.amount, let y = values["y"]?.amount else { return }
            self.nudged = nil
            self.set(item, ["x": .number(min(1, max(0, x + by.x))), "y": .number(min(1, max(0, y + by.y)))], named: "Move \(item.title)")
        }
    }
}

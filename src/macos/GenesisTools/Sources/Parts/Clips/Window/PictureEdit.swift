import SwiftUI

/// The still of the edit over the movie, and on it everything a hand can take: the two parts of a layout and the line
/// between them, every text and box, with their corners. Playing hides all of it.
struct PictureEdit: View {
    let model: ClipsWindowModel
    private var edit: ClipEdit { model.edit }

    var body: some View {
        let _ = RenderProbe.hit("clips.pictureEdit")
        GeometryReader { proxy in
            let picture = WebcamFrame.picture(model.canvasSize, in: proxy.size)
            ZStack(alignment: .topLeading) {
                if model.showsStill, let still = edit.picture {
                    Color.black
                    Image(decorative: still, scale: 1).resizable().frame(width: picture.width, height: picture.height)
                        .position(x: picture.midX, y: picture.midY)
                }
                // The two halves lie over everything else that a hand could take, so they are here only with their tool.
                if model.tool == .layout, let layout = model.layoutInHand {
                    ClockReader({ model.hasTwoParts }) { has in if has { LayoutHands(model: model, layout: layout, picture: picture) } }
                }
                if model.tool == .layout { ClockReader({ model.hasCard }) { has in if has { CardHands(model: model, picture: picture) } } }
                MarkHands(model: model, picture: picture)
                ElementHands(model: model, picture: picture)
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
        }
        .clockTask({ Rest(second: model.player.isPlaying ? -1 : (model.player.second * 20).rounded() / 20, isPlaying: model.player.isPlaying) }) {
            // The picture stands: a still says what can be taken on it, and shows the edit when the movie is older.
            guard !model.player.isPlaying, edit.isAhead || !model.preview.isResult && !model.isLive else { return }
            try? await Task.sleep(for: .milliseconds(120))
            if !Task.isCancelled, abs(edit.marksSecond - model.player.second) > 0.02 { edit.ask(model.player.second) }
        }
    }

    private struct Rest: Equatable { let second: Double; let isPlaying: Bool }
}

extension ClipsWindowModel {
    /// Nothing of the clip is on the stage yet: no still, and no movie of the result.
    var isFirstPictureDue: Bool { !isLive && edit.picture == nil && !preview.isResult && !player.isPlaying }

    /// The movie on screen is older than the edit, or is not there yet.
    var showsStill: Bool { !player.isPlaying && edit.picture != nil && (edit.isAhead || edit.idea != nil || !preview.isResult && !isLive) }

    /// The layout whose parts the hands on the picture move, unless another effect is in work.
    var layoutInHand: ClipsProposal? {
        if let proposal, proposal.isLayoutInClip { return proposal }
        // A person who looks at another effect can still take the layout: nothing else lies under the pointer there.
        return clip.value?.proposals.first(where: \.isLayoutInClip)
    }

    /// The face and the game stand over each other at this second. A stretch with another layout has no line between them, and
    /// a handle there would lie over his face and move something that nobody sees.
    var hasTwoParts: Bool {
        guard let scene = clip.value?.spans?.first(where: { $0.holds(player.second) }) else { return true }
        return ["split", "camera-below", "camera-full"].contains(scene.layout)
    }

    /// Selects what was taken on the picture. The movie goes on as it is.
    func grab(_ id: String) {
        let taken = clip.value?.proposals.first { $0.id == id }, second = player.second
        if let taken, tool(of: taken) == .captions, let line = captionItems.first(where: { $0.holds(second) }) {
            // The captions are one effect, and a person means the line that he clicks.
            if !isChosen(line) { choose(line.ref) }
        } else {
            if selectedProposal != id { selectedProposal = id }
            if let taken { tool = tool(of: taken) }
        }
        edit.holdsMark = true
        if player.isPlaying { player.pause() }
        HubMainBusy.measure("clips.editor.element")
    }

    /// The arrow keys on a taken thing: small steps, and one change when they stop.
    func nudge(_ right: Double, _ down: Double) -> Bool {
        if edit.holdsMark, let item = chosenText {
            nudge(text: item, right, down)
            return true
        }
        guard edit.holdsMark, let proposal = proposal ?? (chosenLine == nil ? nil : clip.value?.captions), let param = proposal.placeParam,
              let old = edit.value(param, of: proposal) else { return false }
        let saved = proposal.values?[param.id] ?? nil
        let next: ClipsValue
        switch old {
        case .place(let place): next = .place(.init(x: min(1, max(0, place.x + right)), y: min(1, max(0, place.y + down))))
        case .box(let box): next = .box(box.moved(right, down))
        default: return false
        }
        move(param, to: next, of: proposal)
        nudging?.cancel()
        nudging = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(450))
            guard let self, !Task.isCancelled else { return }
            self.settle(self.name(of: param, from: saved ?? old, to: next, in: proposal))
        }
        return true
    }
}

// MARK: - Texts and boxes

private struct MarkHands: View {
    let model: ClipsWindowModel
    let picture: CGRect
    @State private var held: Held?
    @State private var guides = HandleSnap.Guides()
    /// The text under the pointer shows its frame before a click.
    @State private var pointed: String?
    @State private var writes: String?
    private var edit: ClipEdit { model.edit }

    /// What the hand has: the box when it was taken, and the box now.
    private struct Held {
        let mark: ClipsMark
        let start: ClipsBox
        var box: ClipsBox
        /// The size control when a corner was taken.
        var size: (param: ClipsParam, start: Double)?
    }


    var body: some View {
        let _ = RenderProbe.hit("clips.markHands")
        ZStack(alignment: .topLeading) {
            if held != nil { SafeZone(picture: picture, guides: guides) }
            if !model.player.isPlaying {
                ForEach(shown) { mark in
                    if let proposal = model.clip.value?.proposals.first(where: { $0.id == mark.proposal }) {
                        hand(mark, proposal)
                    }
                }
            }
        }
    }

    /// What is held stays, also while a new still is on its way and names it anew.
    private var shown: [ClipsMark] {
        guard let held else { return model.marks }
        return [held.mark] + model.marks.filter { $0.proposal != held.mark.proposal }
    }

    private func hand(_ mark: ClipsMark, _ proposal: ClipsProposal) -> some View {
        let box = held?.mark.id == mark.id ? held?.box ?? mark.box : mark.box
        let frame = WebcamFrame.rect(box, in: picture)
        // The frame of the captions stands round the line that is on the picture now.
        let isSelected = proposal.id == model.selectedProposal || model.chosenLine != nil && model.tool(of: proposal) == .captions
        let title = model.title(ofEffect: proposal.effect)
        return ZStack(alignment: .topLeading) {
            let look = HandleLook(line: .white.opacity(isSelected ? 1 : pointed == mark.id ? 0.7 : 0), radius: 4)
            HandleBox(rect: frame.insetBy(dx: min(-5, (frame.width - 24) / 2), dy: min(-4, (frame.height - 22) / 2)), look: look,
                      corners: isSelected && canScale(proposal, mark) ? HandleCorner.allCases : [], sizeTip: "Drag to change the size",
                      move: { _, by in drag(by, mark, proposal) }, resize: { corner, _, by in pull(corner, by, mark, proposal) },
                      drop: { release(proposal) }) { hand in
                hand.shadow(color: .black.opacity(0.6), radius: 1)
                    // Beside the others: a double click that goes first holds back a drag that follows a click at once.
                    .simultaneousGesture(TapGesture(count: 2).onEnded { write(proposal) })
                    .simultaneousGesture(TapGesture().onEnded { model.grab(proposal.id) })
                    .onContinuousHover { point(at: mark, $0) }
                    .accessibilityElement()
                    .accessibilityLabel(title)
                    .accessibilityHint("The arrow keys move it")
                    .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
                    .accessibilityAction { model.grab(proposal.id) }
            }
            if writes == proposal.id, let param = proposal.param(mark.handle.words) {
                PictureText(text: edit.value(param, of: proposal)?.text ?? "") { text in
                    writes = nil
                    if let text, !text.isEmpty { model.handle(param, of: proposal).settle(.text(text)) }
                }
                .frame(width: max(160, min(picture.width - 16, frame.width + 40)))
                .position(x: min(picture.maxX - 90, max(picture.minX + 90, frame.midX)), y: frame.midY)
            }
        }
    }

    private func param(_ mark: ClipsMark, _ proposal: ClipsProposal) -> ClipsParam? { proposal.param(mark.handle.place) ?? proposal.placeParam }
    private func canScale(_ proposal: ClipsProposal, _ mark: ClipsMark) -> Bool { proposal.param(mark.handle.size) != nil || param(mark, proposal)?.kind == .box }

    private func point(at mark: ClipsMark, _ phase: HoverPhase) {
        if case .active = phase {
            if pointed != mark.id { pointed = mark.id }
            NSCursor.openHand.set()
        } else {
            if pointed == mark.id { pointed = nil }
            NSCursor.arrow.set()
        }
    }

    private func drag(_ by: CGSize, _ mark: ClipsMark, _ proposal: ClipsProposal) {
        // A hand that clicks shakes by a point or two.
        guard held != nil || hypot(by.width, by.height) >= 3, let param = param(mark, proposal) else { return }
        if held == nil {
            model.grab(proposal.id)
            held = Held(mark: mark, start: mark.box, box: mark.box)
        }
        StepPace.step("clips.mark.drag")
        guard let start = held?.start else { return }
        let free = start.around(.init(x: start.middle.x + by.width / picture.width, y: start.middle.y + by.height / picture.height))
        let (box, lines) = MarkSnap.snapped(free, in: picture.size, isFree: NSEvent.modifierFlags.contains(.command))
        held?.box = box
        if guides != lines { guides = lines }
        model.move(param, to: param.kind == .place ? .place(box.middle) : .box(box), of: proposal)
    }

    private func pull(_ corner: HandleCorner, _ by: CGSize, _ mark: ClipsMark, _ proposal: ClipsProposal) {
        if held == nil {
            model.grab(proposal.id)
            let size = proposal.param(mark.handle.size).flatMap { param in edit.value(param, of: proposal)?.number.map { (param, $0) } }
            held = Held(mark: mark, start: mark.box, box: mark.box, size: size)
        }
        guard let held else { return }
        StepPace.step("clips.mark.drag")
        if let size = held.size {
            // Away from the middle is larger, whichever corner the hand has.
            let half = CGSize(width: held.start.width * picture.width / 2 + 5, height: held.start.height * picture.height / 2 + 4)
            let out = CGSize(width: by.width * (corner.isRight ? 1 : -1), height: by.height * (corner.isBottom ? 1 : -1))
            let factor = max(0.2, 1 + (out.width * half.width + out.height * half.height) / (half.width * half.width + half.height * half.height))
            let next = size.param.fitted(size.start * factor), real = next / max(0.0001, size.start)
            let middle = held.start.middle, width = held.start.width * real, height = held.start.height * real
            self.held?.box = ClipsBox(x: middle.x - width / 2, y: middle.y - height / 2, width: width, height: height)
            model.move(size.param, to: .number(next), of: proposal)
        } else if let param = param(mark, proposal) {
            let box = held.start.pulled(corner, by.width / picture.width, by.height / picture.height)
            self.held?.box = box
            model.move(param, to: .box(box), of: proposal)
        }
    }

    private func release(_ proposal: ClipsProposal) {
        guard let taken = held else { return }
        guides = HandleSnap.Guides()
        held = nil
        StepPace.end("clips.mark.drag")
        HubMainBusy.measure("clips.editor.markDrop")
        guard let param = taken.size?.param ?? param(taken.mark, proposal), let value = edit.value(param, of: proposal) else { return }
        let saved = proposal.values?[param.id] ?? nil
        if param.part == .size, let old = saved?.number, let new = value.number {
            model.settle("\(model.title(ofEffect: proposal.effect)) \(new > old ? "Larger" : "Smaller")")
        } else {
            model.settle(model.name(of: param, from: saved, to: value, in: proposal))
        }
    }

    /// A caption is written word by word on the timeline; every other text is written where it stands.
    private func write(_ proposal: ClipsProposal) {
        model.grab(proposal.id)
        if proposal.params?.contains(where: { $0.kind == .text }) == true {
            writes = proposal.id
        } else if let word = model.clip.value?.words?.min(by: { abs($0.fromSec - model.player.second) < abs($1.fromSec - model.player.second) }) {
            model.pick(word: word.index)
        }
    }

}

enum MarkSnap {
    /// Pulls a box to the middle of the picture and to the edges of the part that no app covers.
    static func snapped(_ box: ClipsBox, in size: CGSize, isFree: Bool) -> (ClipsBox, HandleSnap.Guides) {
        guard !isFree else { return (box, HandleSnap.Guides()) }
        let picture = CGRect(origin: .zero, size: size), safe = WebcamFrame.rect(.safeZone, in: picture)
        let (held, guides) = HandleSnap.snapped(WebcamFrame.rect(box, in: picture),
                                                x: [.init(picture.midX, .middle), .init(safe.minX, .low), .init(safe.maxX, .high)],
                                                y: [.init(picture.midY, .middle), .init(safe.minY, .low), .init(safe.maxY, .high)], reach: 7)
        return (ClipsBox(x: held.minX / size.width, y: held.minY / size.height, width: box.width, height: box.height), guides)
    }
}

/// The part that no app covers with its buttons and text, and the lines that the box holds on to.
struct SafeZone: View {
    let picture: CGRect
    let guides: HandleSnap.Guides

    var body: some View {
        let _ = RenderProbe.hit("clips.safeZone")
        let safe = WebcamFrame.rect(.safeZone, in: picture)
        ZStack(alignment: .topLeading) {
            Path { path in
                path.addRect(picture)
                path.addRect(safe)
            }
            .fill(.black.opacity(0.28), style: FillStyle(eoFill: true))
            Rectangle().strokeBorder(.white.opacity(0.55), style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
                .frame(width: safe.width, height: safe.height).position(x: safe.midX, y: safe.midY)
            Text("Apps cover the dark part").font(.caption2).foregroundStyle(.white.opacity(0.85))
                .position(x: safe.midX, y: safe.minY - 9)
            HandleGuideLines(guides, size: picture.size).offset(x: picture.minX, y: picture.minY)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// The editor's corner with the pointer that sizes.
struct CornerDot: View {
    var body: some View {
        HandleDot(.corner)
            .onContinuousHover { if case .active = $0 { NSCursor.crosshair.set() } else { NSCursor.arrow.set() } }
            .accessibilityHidden(true)
    }
}

/// The text of an effect, written where it stands. Return keeps it, Esc leaves it as it was.
private struct PictureText: View {
    let text: String
    let done: (String?) -> Void
    @State private var typed = ""
    @FocusState private var types: Bool

    var body: some View {
        TextField("Text", text: $typed)
            .labelsHidden()
            .textFieldStyle(.plain)
            .font(.title3.weight(.semibold))
            .multilineTextAlignment(.center)
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .focused($types)
            .onAppear { (typed, types) = (text, true) }
            .onSubmit { done(typed) }
            .onExitCommand { done(nil) }
            .onChange(of: types) { _, types in if !types { done(typed == text ? nil : typed) } }
    }
}

extension ClipsProposal {
    func param(_ id: String?) -> ClipsParam? { params?.first { $0.id == id } }
    /// The control that says where it stands on the finished picture.
    var placeParam: ClipsParam? { params?.first { $0.kind == .place || $0.kind == .box && $0.of == .canvas } }
}

extension ClipsBox {
    /// The same numbers as src/clips/lib/safe-zone.ts: no app lays its buttons or its text over this part.
    static let safeZone = ClipsBox(x: 0.06, y: 0.15, width: 1 - 0.06 - 192 / 1080, height: 0.5)
}

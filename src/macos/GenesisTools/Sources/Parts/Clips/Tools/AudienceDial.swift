import SwiftUI

/// Who may watch the clip: four steps from "Raw" to "With children". While a hand moves the dial, the lane of the rude words
/// shows what would change and one sentence says it; the clip changes when the hand lets go.
struct AudienceSection: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.audienceSection")
        if let audience = model.audience, let shown = model.audienceShown, let step = audience.step(shown) {
            let isTried = shown != audience.level
            ToolSection("Who may watch it") {
                AudienceDial(steps: audience.levels.map { .init(id: $0.id, title: $0.title, about: $0.about) }, chosen: shown, isTried: isTried, move: { model.audienceTried = $0 }, choose: model.setAudience)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: step.about).font(ClipsFont.strong(13)).foregroundStyle(skin(.text))
                    Text(verbatim: isTried ? step.say : audience.say).font(ClipsFont.read()).foregroundStyle(skin(isTried ? .text : .second))
                }
                .lineLimit(3).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 6)
                if !audience.open.isEmpty, !isTried {
                    HStack(spacing: 10) {
                        Text(verbatim: audience.openSay ?? "Made before this level. \(Plural.count(audience.open.count, "word")) would change.").font(ClipsFont.read()).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 4)
                        // While the pointer rests on the key, the lane shows these words as they would be.
                        Button("Use it") { model.setAudience(audience.level) }.buttonStyle(.clipsKey(.main)).onHover { model.audienceTried = $0 ? audience.level : nil }
                    }
                    .frame(minHeight: 38)
                }
                if audience.byHand > 0 {
                    ToolLine("\(audience.byHand) by your hand") { Button("Give back") { model.giveBackWords() }.buttonStyle(.clipsKey(.quiet)).instantTooltip("The level decides about every word again") }
                }
                if let shape = model.shape {
                    Text(verbatim: "This is the level of the clip. “\(shape.name)” has a dial of its own for all of its clips.").font(ClipsFont.read()).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                }
                ToolLine("Text in the stream is not read") { Button("Hide a part") { model.tool = .hide }.buttonStyle(.clipsKey(.quiet)).instantTooltip("Put black, pixels or a blur over a part of the picture yourself") }
            }
        }
    }
}

/// The dial itself: for a clip, and for a video of many clips.
struct AudienceDial: View {
    struct Step: Equatable, Identifiable { let id: String; let title: String; let about: String }

    let steps: [Step]
    /// Nil: no step holds, as in a video whose clips keep their own.
    let chosen: String?
    let isTried: Bool
    let move: (String?) -> Void
    let choose: (String) -> Void

    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    private static let height: CGFloat = 44

    var body: some View {
        let _ = RenderProbe.hit("clips.audienceDial")
        VStack(spacing: 5) {
            GeometryReader { proxy in
                let each = proxy.size.width / CGFloat(max(1, steps.count)), color = ToolNames[.words].color
                ZStack(alignment: .leading) {
                    Capsule().fill(skin(.field))
                    // The further to the right, the more is covered.
                    Capsule().fill(color.opacity(0.32)).frame(width: each * (CGFloat(place ?? -1) + 1))
                    HStack(spacing: 0) {
                        ForEach(Array(steps.enumerated()), id: \.element.id) { index, step in
                            Image(systemName: Self.symbol(step.id)).font(.system(size: 15, weight: .bold))
                                .foregroundStyle(index == place ? skin(.ink) : skin(.second)).frame(maxWidth: .infinity)
                        }
                    }
                    .zIndex(1)
                    if let place {
                        ZStack {
                            Capsule().fill(color).overlay(Capsule().fill(.black.opacity(0.3))).offset(y: 3)
                            Capsule().fill(color)
                        }
                        .overlay { if isTried { Capsule().strokeBorder(skin(.text), lineWidth: 2.5).padding(-3) } }
                        .frame(width: each - 8, height: Self.height - 10)
                        .offset(x: each * CGFloat(place) + 4, y: -1)
                    }
                }
                .contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0)
                    .onChanged { drag in
                        StepPace.step("clips.audience.drag")
                        if let id = step(at: drag.location.x, each) { move(id) }
                    }
                    .onEnded { drag in
                        StepPace.end("clips.audience.drag")
                        if let id = step(at: drag.location.x, each) {
                            HubMainBusy.measure("clips.audience.choose")
                            choose(id)
                        } else { move(nil) }
                    })
                .animation(moves.animation(ClipsMotion.release), value: place)
            }
            .frame(height: Self.height)
            HStack(spacing: 0) {
                ForEach(steps) { step in
                    Text(verbatim: step.title).font(ClipsFont.label(11.5)).foregroundStyle(skin(step.id == chosen ? .text : .second)).lineLimit(1).minimumScaleFactor(0.8).frame(maxWidth: .infinity)
                }
            }
        }
        .focusable()
        .onMoveCommand { direction in if direction == .left { go(-1) } else if direction == .right { go(1) } }
        .accessibilityElement()
        .accessibilityLabel("Who may watch it")
        .accessibilityValue(place.map { "\(steps[$0].title). \(steps[$0].about)" } ?? "As each clip says")
        .accessibilityAdjustableAction { go($0 == .increment ? 1 : -1) }
    }

    private var place: Int? { steps.firstIndex { $0.id == chosen } }

    private func step(at x: CGFloat, _ each: CGFloat) -> String? {
        steps.isEmpty ? nil : steps[min(steps.count - 1, max(0, Int(x / max(1, each))))].id
    }

    private func go(_ by: Int) {
        let next = place.map { $0 + by } ?? 0
        if steps.indices.contains(next) { choose(steps[next].id) }
    }

    private static func symbol(_ id: String) -> String {
        switch id {
        case "raw": "flame.fill"
        case "grown-ups": "person.2.fill"
        case "every-app": "iphone"
        case "with-children": "teddybear.fill"
        default: "circle.fill"
        }
    }
}

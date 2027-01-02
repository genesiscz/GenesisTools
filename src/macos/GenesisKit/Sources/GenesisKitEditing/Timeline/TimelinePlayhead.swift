import GenesisKitBase
import SwiftUI

/// The playhead over every lane: a line, a knob to drag, and what the window hangs beside it (the editor's split
/// button). Only this view reads the clock, so a playing movie renders nothing else.
public struct TimelinePlayhead<Beside: View>: View {
    let clock: any TimelineClock
    let scale: TimelineScale
    let durationUs: Int64
    /// The y of the ruler's bottom edge and of the last lane's.
    let top: CGFloat
    let bottom: CGFloat
    /// The room that is seen after the end of the recording; the time plate stays inside it.
    let trailing: CGFloat
    let identifier: String
    let seek: (Int64) -> Void
    let beside: (Int64, CGFloat) -> Beside
    @Environment(\.editorSkin) private var skin
    /// Wide enough for "10:00.0", so that it does not change its width while the movie plays.
    private static var plate: CGFloat { 66 }

    public init(clock: any TimelineClock, scale: TimelineScale, durationUs: Int64, top: CGFloat, bottom: CGFloat,
                trailing: CGFloat, identifier: String, seek: @escaping (Int64) -> Void,
                @ViewBuilder beside: @escaping (_ us: Int64, _ x: CGFloat) -> Beside = { _, _ in EmptyView() }) {
        self.clock = clock
        self.scale = scale
        self.durationUs = durationUs
        self.top = top
        self.bottom = bottom
        self.trailing = trailing
        self.identifier = identifier
        self.seek = seek
        self.beside = beside
    }

    /// How far the ground goes past each side of the plate: over the whole of a time on the ruler that the plate touches. Half
    /// of one beside the plate reads as another time.
    static func covers(plateX: CGFloat, scale: TimelineScale, durationUs: Int64) -> (left: CGFloat, right: CGFloat) {
        let step = scale.labelStep(), half = CGFloat(TimelineTime.clock(durationUs, tenths: step < 1).count) * 3.7 + 1
        func place(near x: CGFloat, _ rule: FloatingPointRoundingRule) -> CGFloat {
            scale.x(Int64((Double(scale.us(x)) / 1_000_000 / step).rounded(rule) * step * 1_000_000))
        }
        let first = place(near: plateX - half, .up), last = place(near: plateX + plate + half, .down)
        return (max(0, plateX - first + half), max(0, last + half - plateX - plate))
    }

    /// The left edge of the time plate: centred on the line, and not past what is seen beside either end of the recording.
    static func plateX(at x: CGFloat, scale: TimelineScale, durationUs: Int64, trailing: CGFloat) -> CGFloat {
        min(max(0, x - plate / 2), max(0, scale.x(durationUs) + trailing - plate))
    }

    /// The time under the pointer, inside the recording.
    static func pointed(at x: CGFloat, scale: TimelineScale, durationUs: Int64) -> Int64 { min(durationUs, scale.us(x)) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.timelinePlayhead")
        let us = clock.outUs
        let x = scale.x(us)
        ZStack(alignment: .topLeading) {
            if skin.look == .cutout {
                let plateX = Self.plateX(at: x, scale: scale, durationUs: durationUs, trailing: trailing), covers = Self.covers(plateX: plateX, scale: scale, durationUs: durationUs)
                RoundedRectangle(cornerRadius: 1.5).fill(skin.colors.playhead).frame(width: 3, height: bottom - top + 18).offset(x: x - 1.5, y: top - 14).allowsHitTesting(false)
                // The time stands on the line itself, so nobody has to look for it beside the keys.
                Text(verbatim: skin.short(TimelineTime.clock(us, tenths: true))).font(.system(size: 13, weight: .heavy, design: skin.letters).monospacedDigit()).foregroundStyle(skin.colors.window)
                    .frame(width: Self.plate, height: 21).background(skin.colors.playhead, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .background { skin.colors.window.padding(.leading, -covers.left).padding(.trailing, -covers.right) }
                    .offset(x: plateX, y: top - 32)
                    .allowsHitTesting(false).accessibilityHidden(true)
            } else {
                Rectangle()
                    .fill(skin.colors.playhead)
                    .frame(width: 1.5, height: bottom - top + 8)
                    .offset(x: x - 0.75, y: top - 4)
                    .allowsHitTesting(false)
            }
            // The knob draws 13 × 16 pt; its grip is 23 × 22 pt round it, so a press beside the knob still takes it.
            PlayheadKnob()
                .fill(skin.look == .cutout ? Color.white.opacity(0.001) : skin.colors.playhead)
                .frame(width: 13, height: 16)
                .frame(width: PlayheadKnob.grip.width, height: PlayheadKnob.grip.height, alignment: .top)
                .contentShape(Rectangle())
                .offset(x: x - PlayheadKnob.grip.width / 2, y: top - 10)
                .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .named("timeline")).onChanged { value in
                    StepPace.step("kit.playhead.drag")
                    seek(Self.pointed(at: value.location.x, scale: scale, durationUs: durationUs))
                }.onEnded { _ in StepPace.end("kit.playhead.drag") })
                // VoiceOver moves it too: a swipe up or down steps one second, as the arrow keys step the time.
                .accessibilityElement()
                .accessibilityLabel("Playhead")
                .accessibilityValue(TimelineTime.spoken(us, of: durationUs))
                .accessibilityAdjustableAction { direction in
                    switch direction {
                    case .increment: seek(min(durationUs, clock.outUs + 1_000_000))
                    case .decrement: seek(max(0, clock.outUs - 1_000_000))
                    @unknown default: break
                    }
                }
                .accessibilityIdentifier(identifier)
            beside(us, x)
        }
        .coordinateSpace(name: "timeline")
    }
}

public struct PlayheadKnob: Shape {
    /// The knob's hit area: at least 22 pt each way.
    public static let grip = CGSize(width: 23, height: 22)

    public init() {}

    public func path(in rect: CGRect) -> Path {
        var path = Path()
        path.addRoundedRect(in: CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height * 0.62), cornerSize: CGSize(width: 3.5, height: 3.5))
        path.move(to: CGPoint(x: rect.minX + 1, y: rect.height * 0.55))
        path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
        path.addLine(to: CGPoint(x: rect.maxX - 1, y: rect.height * 0.55))
        path.closeSubpath()
        return path
    }
}

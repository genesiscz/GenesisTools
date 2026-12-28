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
    let identifier: String
    let seek: (Int64) -> Void
    let beside: (Int64, CGFloat) -> Beside
    @Environment(\.editorSkin) private var skin
    /// Wide enough for "10:00.0", so that it does not change its width while the movie plays.
    private static var plate: CGFloat { 66 }

    public init(clock: any TimelineClock, scale: TimelineScale, durationUs: Int64, top: CGFloat, bottom: CGFloat,
                identifier: String, seek: @escaping (Int64) -> Void,
                @ViewBuilder beside: @escaping (_ us: Int64, _ x: CGFloat) -> Beside = { _, _ in EmptyView() }) {
        self.clock = clock
        self.scale = scale
        self.durationUs = durationUs
        self.top = top
        self.bottom = bottom
        self.identifier = identifier
        self.seek = seek
        self.beside = beside
    }

    public var body: some View {
        let us = clock.outUs
        let x = scale.x(us)
        ZStack(alignment: .topLeading) {
            if skin.look == .cutout {
                RoundedRectangle(cornerRadius: 1.5).fill(skin.colors.playhead).frame(width: 3, height: bottom - top + 18).offset(x: x - 1.5, y: top - 14).allowsHitTesting(false)
                // The time stands on the line itself, so nobody has to look for it beside the keys.
                Text(verbatim: skin.short(TimelineTime.clock(us, tenths: true))).font(.system(size: 13, weight: .heavy, design: skin.letters).monospacedDigit()).foregroundStyle(skin.colors.window)
                    .frame(width: Self.plate, height: 21).background(skin.colors.playhead, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .offset(x: min(max(0, x - Self.plate / 2), max(0, scale.x(durationUs) + scale.inset - Self.plate)), y: top - 32)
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
                    seek(scale.us(value.location.x))
                })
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

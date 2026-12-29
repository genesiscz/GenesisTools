import GenesisKit
import SwiftUI

/// A range picked by a drag over one lane. It takes no clicks; its place on the lane is the caller's, so that a popover
/// can hang on it first.
public struct TimelineRangeBand: View {
    let width: CGFloat
    let height: CGFloat
    @Environment(\.editorSkin) private var skin

    public init(width: CGFloat, height: CGFloat) {
        self.width = width
        self.height = height
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.timelineRangeBand")
        let shape = RoundedRectangle(cornerRadius: skin.shapes.band, style: .continuous)
        shape.fill(skin.mark.opacity(0.22))
            .overlay(shape.strokeBorder(skin.mark, lineWidth: 2))
            .frame(width: max(2, width), height: height)
            .allowsHitTesting(false)
    }
}

/// A marked part over every lane: a wash that takes no clicks, and an edge to drag at each end.
public struct TimelinePartBand: View {
    let range: Range<Int64>
    let scale: TimelineScale
    /// The edges stay inside this, and this far from each other.
    let durationUs: Int64
    let leastUs: Int64
    let top: CGFloat
    let height: CGFloat
    let tips: (start: String, end: String)
    let move: (Range<Int64>) -> Void
    @Environment(\.editorSkin) private var skin

    public init(range: Range<Int64>, scale: TimelineScale, durationUs: Int64, leastUs: Int64, top: CGFloat, height: CGFloat,
                tips: (start: String, end: String), move: @escaping (Range<Int64>) -> Void) {
        self.range = range
        self.scale = scale
        self.durationUs = durationUs
        self.leastUs = leastUs
        self.top = top
        self.height = height
        self.tips = tips
        self.move = move
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.timelinePartBand")
        let fromX = scale.x(range.lowerBound), toX = scale.x(range.upperBound)
        ZStack(alignment: .topLeading) {
            Rectangle()
                .fill(skin.mark.opacity(0.14))
                .frame(width: max(2, toX - fromX), height: height)
                .offset(x: fromX, y: top)
                .allowsHitTesting(false)
            edge(at: fromX, leading: true)
            edge(at: toX, leading: false)
        }
        .coordinateSpace(name: "partBand")
        .accessibilityElement(children: .contain)
    }

    /// The part after one edge went to `us`: both ends inside the recording and `leastUs` apart. A part that came in
    /// shorter than that, at an end of the recording, grows away from the end.
    static func moved(_ range: Range<Int64>, leading: Bool, to us: Int64, leastUs: Int64, durationUs: Int64) -> Range<Int64> {
        let whole = max(0, durationUs), least = min(max(0, leastUs), whole)
        let inside = { (at: Int64) in min(max(0, at), whole) }
        var (from, to) = (inside(range.lowerBound), inside(range.upperBound))
        if leading {
            from = inside(min(us, to - least))
            to = max(to, from + least)
        } else {
            to = inside(max(us, from + least))
            from = min(from, to - least)
        }
        return from..<to
    }

    private func edge(at x: CGFloat, leading: Bool) -> some View {
        Rectangle()
            .fill(skin.mark)
            .frame(width: 2, height: height)
            .frame(width: 10, height: height)
            .contentShape(Rectangle())
            .offset(x: x - 5, y: top)
            .editorResizeCursor()
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named("partBand")).onChanged { value in
                let us = min(max(0, scale.us(value.location.x)), durationUs)
                StepPace.step("kit.rangeBand.drag")
                move(Self.moved(range, leading: leading, to: us, leastUs: leastUs, durationUs: durationUs))
            }.onEnded { _ in
                StepPace.end("kit.rangeBand.drag")
                PerfMainBusy.measure("kit.rangeBand.drop")
            })
            .instantTooltip(leading ? tips.start : tips.end)
    }
}

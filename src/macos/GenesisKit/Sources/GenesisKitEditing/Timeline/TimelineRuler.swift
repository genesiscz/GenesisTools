import GenesisKitBase
import SwiftUI

/// The times over the lanes: a tick and a label every half second to six hours, whichever keeps labels apart.
public struct TimelineRuler: View {
    let durationUs: Int64
    let scale: TimelineScale
    /// The part of the ruler that is on screen (nil: all of it).
    let window: ClosedRange<CGFloat>?
    /// Short ticks between two labels (1: none).
    let parts: Int
    let label: (Int64, Bool) -> String
    @Environment(\.editorSkin) private var skin

    /// `label` writes a time; its second value says that tenths matter at this scale.
    public init(durationUs: Int64, scale: TimelineScale, window: ClosedRange<CGFloat>? = nil, parts: Int = 1,
                label: @escaping (Int64, Bool) -> String = { TimelineTime.clock($0, tenths: $1) }) {
        self.durationUs = durationUs
        self.scale = scale
        self.window = window
        self.parts = parts
        self.label = label
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.timelineRuler")
        Canvas { context, size in
            let tenths = scale.labelStep() < 1
            for tick in scale.ticks(durationUs: durationUs, window: window, parts: parts) {
                let x = scale.x(tick.us), height: CGFloat = tick.isLabelled ? 6 : 3
                // The new look has the times alone: the blocks under them start where they start.
                if skin.look == .classic { context.fill(Path(CGRect(x: x, y: size.height - height, width: 1, height: height)), with: .color(skin.colors.dim)) }
                guard tick.isLabelled else { continue }
                let text = context.resolve(Text(verbatim: skin.short(label(tick.us, tenths)))
                    .font(.system(size: skin.look == .cutout ? 11.5 : 10.5, weight: skin.look == .cutout ? .semibold : .medium, design: skin.letters).monospacedDigit())
                    .foregroundStyle(skin.colors.dim))
                // A label at either end of the strip leans inward instead of being cut in half.
                let half = text.measure(in: size).width / 2
                let anchor: UnitPoint = x - half < 0 ? .leading : (x + half > size.width ? .trailing : .center)
                context.draw(text, at: CGPoint(x: x, y: 8), anchor: anchor)
            }
        }
    }
}

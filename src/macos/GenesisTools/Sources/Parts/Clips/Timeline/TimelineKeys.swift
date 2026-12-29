import AppKit
import GenesisKitEditing

// The keys of an element on its block: small diamonds in a row of their own, low on the block.
extension TimelinePainter {
    /// A key that a hand moves, where it is now.
    struct MovedKey: Equatable { let id: String; let index: Int; var second: Double }

    /// Where the row stands on a block. A low block has smaller signs under its name.
    struct KeyRow {
        let radius: CGFloat
        let y: CGFloat
        /// How far the name goes up for them.
        let lift: CGFloat

        init(height: CGFloat) {
            let lift = KeyDotRow.lift(height)
            (radius, y, self.lift) = lift > 0 ? (KeyDotRow.radius, KeyDotRow.y(in: height, edge: 0), lift / 2) : (2.5, height - 4, min(2, max(0, (height - 13) / 2)))
        }
    }

    /// The keys in points from the start of the block, also while a hand moves it. One in a part that is cut out stands nowhere.
    func keyPlaces(_ bar: TimelineContent.Bar, in frame: CGRect) -> [CGFloat] {
        guard !bar.keys.isEmpty else { return [] }
        let own = layout.barFrame(bar, scale: scale), start = abs(own.width - frame.width) < 0.5 ? own.minX : frame.minX
        return bar.keys.indices.map { index in
            let second = second(of: index, on: bar)
            return scale.isOut(second) ? -.infinity : scale.x(second) - start
        }
    }

    private func second(of index: Int, on bar: TimelineContent.Bar) -> Double {
        if let movedKey, movedKey.id == bar.id, movedKey.index == index { return movedKey.second }
        return bar.keys[index]
    }

    func drawKeys(_ places: [CGFloat], of bar: TimelineContent.Bar, in frame: CGRect, _ context: CGContext) {
        let row = KeyRow(height: frame.height)
        for index in KeyDotRow.drawn(places, in: frame.width, held: movedKey?.id == bar.id ? movedKey?.index : nil) {
            // The one under the playhead is the one that a change on the page goes to.
            let isLit = movedKey?.id == bar.id && movedKey?.index == index || playing.map { abs(second(of: index, on: bar) - $0) < Double(MotionTrack.reachUs) / 1_000_000 } == true
            let mark = KeyMark.path(at: CGPoint(x: frame.minX + KeyDotRow.x(places[index], in: frame.width), y: frame.minY + row.y), radius: row.radius + (isLit ? 1 : 0)).cgPath
            context.addPath(mark)
            context.setFillColor(NSColor(white: isLit ? 1 : 0, alpha: isLit ? 1 : 0.78).cgColor)
            context.fillPath()
            context.addPath(mark)
            context.setStrokeColor(NSColor(white: isLit ? 0 : 1, alpha: isLit ? 0.8 : 0.55).cgColor)
            context.setLineWidth(1)
            context.strokePath()
        }
    }

    /// The key of a block under the pointer.
    func key(of bar: TimelineContent.Bar, at point: CGPoint) -> Int? {
        let frame = layout.barFrame(bar, scale: scale), places = keyPlaces(bar, in: frame)
        guard !places.isEmpty, abs(point.y - frame.minY - KeyRow(height: frame.height).y) <= (KeyDotRow.lift(frame.height) > 0 ? 7 : 4) else { return nil }
        return KeyDotRow.hit(places, at: point.x - frame.minX, in: frame.width)
    }
}

import AppKit
import GenesisKit
import SwiftUI

/// The sign of a key, the same one on a block, on a curve and on a page: a diamond.
public enum KeyMark {
    public static func path(at point: CGPoint, radius: CGFloat) -> Path {
        Path { path in
            path.move(to: CGPoint(x: point.x, y: point.y - radius))
            path.addLine(to: CGPoint(x: point.x + radius, y: point.y))
            path.addLine(to: CGPoint(x: point.x, y: point.y + radius))
            path.addLine(to: CGPoint(x: point.x - radius, y: point.y))
            path.closeSubpath()
        }
    }
}

/// Where the keys of a thing stand on its block, in points from the start of the block. Both timelines draw and take them by
/// these rules.
public enum KeyDotRow {
    public static let radius: CGFloat = 4
    /// How near the pointer has to be.
    public static let reach: CGFloat = 7

    /// The keys that have room for a sign of their own. A measured movement has hundreds, and a row of signs without a gap
    /// says nothing and hides the name of the block.
    public static func shown(_ places: [CGFloat], in width: CGFloat) -> [Int] {
        var last = -CGFloat.infinity, shown: [Int] = [], inside = 0
        for (index, place) in places.enumerated() where place >= -0.5 && place <= width + 0.5 {
            inside += 1
            // Room is measured where the sign is drawn, which is inside the block.
            let drawn = x(place, in: width)
            guard drawn - last >= radius * 2 else { continue }
            shown.append(index)
            last = drawn
        }
        // A key in a part that is cut out, or past the block, does not make a row crowded.
        return shown.count * 3 < inside ? [] : shown
    }

    /// What a block draws: the keys with room, and the one in the hand whatever its room. Its drag ends only while its
    /// sign is there.
    public static func drawn(_ places: [CGFloat], in width: CGFloat, held: Int?) -> [Int] {
        let shown = shown(places, in: width)
        guard let held, places.indices.contains(held), !shown.contains(held) else { return shown }
        return (shown + [held]).sorted()
    }

    /// Inside the block, also for the key at its very start.
    public static func x(_ place: CGFloat, in width: CGFloat) -> CGFloat { min(max(place, radius + 1.5), max(radius + 1.5, width - radius - 1.5)) }

    /// The row of the signs: low on a block, whose name moves up for them (`lift`), and in the middle of one that has no room for both.
    public static func y(in height: CGFloat, edge: CGFloat) -> CGFloat { lift(height) > 0 ? height - edge - radius - 1 : (height - edge) / 2 }
    public static func lift(_ height: CGFloat) -> CGFloat { height >= 22 ? 8 : 0 }

    public static func hit(_ places: [CGFloat], at x: CGFloat, in width: CGFloat) -> Int? {
        shown(places, in: width).filter { abs(self.x(places[$0], in: width) - x) <= reach }.min { abs(self.x(places[$0], in: width) - x) < abs(self.x(places[$1], in: width) - x) }
    }
}

/// The keys of a thing on its block in a timeline: a click goes to one, a drag moves it in time.
public struct KeyDots: View {
    let places: [CGFloat?]
    let size: CGSize
    let edge: CGFloat
    let chosen: Int?
    let tag: (Int) -> String
    let press: (Int) -> Void
    let drag: (Int, CGFloat) -> Void
    let drop: () -> Void
    @State private var held: Int?
    @State private var pointed: Int?

    /// `places`: points from the start of the block; nil for a key in a part that is cut out. `tag` says when a key is.
    public init(_ places: [CGFloat?], size: CGSize, edge: CGFloat, chosen: Int?, tag: @escaping (Int) -> String, press: @escaping (Int) -> Void,
                drag: @escaping (Int, CGFloat) -> Void, drop: @escaping () -> Void) {
        (self.places, self.size, self.edge, self.chosen) = (places, size, edge, chosen)
        (self.tag, self.press, self.drag, self.drop) = (tag, press, drag, drop)
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.keyDots")
        let xs = places.map { $0 ?? -.infinity }, y = KeyDotRow.y(in: size.height, edge: edge)
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            ForEach(KeyDotRow.drawn(xs, in: size.width, held: held), id: \.self) { index in
                let isLit = held == index || pointed == index || chosen == index, radius = KeyDotRow.radius + (isLit ? 1 : 0)
                KeyMark.path(at: CGPoint(x: 8, y: 8), radius: radius).fill(isLit ? .white : .black.opacity(0.78))
                    .overlay { KeyMark.path(at: CGPoint(x: 8, y: 8), radius: radius).stroke(isLit ? .black.opacity(0.8) : .white.opacity(0.55), lineWidth: 1) }
                    .frame(width: 16, height: 16)
                    .contentShape(Rectangle())
                    .overlay(alignment: .topLeading) { if held == index { TimelineTag(tag(index)).fixedSize().offset(y: -size.height) } }
                    .onHover { inside in
                        pointed = inside ? index : pointed == index ? nil : pointed
                        (inside ? NSCursor.pointingHand : NSCursor.arrow).set()
                    }
                    .onTapGesture { press(index) }
                    .gesture(DragGesture(minimumDistance: 2, coordinateSpace: .global).onChanged { value in
                        if held == nil { held = index }
                        if let held {
                            StepPace.step("kit.keyDot.drag")
                            drag(held, value.translation.width)
                        }
                    }.onEnded { _ in
                        held = nil
                        StepPace.end("kit.keyDot.drag")
                        PerfMainBusy.measure("kit.keyDot.drop")
                        drop()
                    })
                    .instantTooltip("\(tag(index)): drag it to another time")
                    .accessibilityElement()
                    .accessibilityLabel("Key at \(tag(index))")
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction { press(index) }
                    .offset(x: KeyDotRow.x(xs[index], in: size.width) - 8, y: y - 8)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }
}

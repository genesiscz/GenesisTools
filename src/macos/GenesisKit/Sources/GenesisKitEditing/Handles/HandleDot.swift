import GenesisKit
import SwiftUI

/// A dot on the picture that a hand can take. It draws at the origin; `at(_:)` puts its middle on a point.
public struct HandleDot: View {
    public enum Kind: Equatable, Sendable {
        /// Moves a whole thing: a circle with four arrows, in the accent while the thing is selected.
        case move(isSelected: Bool)
        /// The middle of a thing with ends of its own.
        case middle
        /// One end of a line, or a corner that is a point of the thing.
        case end
        /// A thing that is not selected: a click selects it.
        case hint
        /// A corner that sizes a frame, as a circle or as a square.
        case corner, square
        /// The middle of a side that a hand pulls to cut a picture: a short bar along the side.
        case side(isUpright: Bool)
        /// Turns a thing about its middle.
        case turn
    }

    let kind: Kind
    @Environment(\.editorSkin) private var skin

    public init(_ kind: Kind) { self.kind = kind }

    public var size: CGFloat {
        switch kind {
        case .move: 22
        case .middle: 20
        case .end: 16
        case .hint, .square: 10
        case .corner, .side: 26
        case .turn: 20
        }
    }

    public func at(_ point: CGPoint) -> some View { offset(x: point.x - size / 2, y: point.y - size / 2) }

    public var body: some View {
        let _ = RenderProbe.hit("kit.handleDot")
        switch kind {
        case .move(let isSelected):
            hand(circle(isSelected ? skin.colors.accent : .white.opacity(0.85), edge: 0.45)
                .overlay(arrows(9, isSelected ? .white : .black.opacity(0.7))))
        case .middle:
            hand(circle(.white.opacity(0.9), edge: 0.45).overlay(arrows(8, .black.opacity(0.7))))
        case .end:
            circle(skin.colors.accent, edge: 0.45).frame(width: size, height: size).contentShape(Circle().inset(by: -6))
        case .hint:
            circle(.white.opacity(0.55), edge: 0.4).frame(width: size, height: size).contentShape(Circle().inset(by: -6))
        case .corner:
            // The visible dot stays small while the pointer can grab a full 26-point square.
            circle(.white, edge: 0.5).frame(width: 10, height: 10).frame(width: size, height: size).contentShape(Rectangle())
        case .square:
            RoundedRectangle(cornerRadius: 2).fill(Color.white)
                .overlay(RoundedRectangle(cornerRadius: 2).strokeBorder(Color.black.opacity(0.4), lineWidth: 1))
                .frame(width: size, height: size)
                .contentShape(Rectangle().inset(by: -5))
        case .side(let isUpright):
            Capsule().fill(Color.white).overlay(Capsule().strokeBorder(Color.black.opacity(0.5), lineWidth: 1))
                .frame(width: isUpright ? 6 : 22, height: isUpright ? 22 : 6).frame(width: size, height: size).contentShape(Rectangle())
        case .turn:
            hand(circle(.white, edge: 0.45).overlay(Image(systemName: "arrow.clockwise").font(.system(size: 9.5, weight: .heavy)).foregroundStyle(.black.opacity(0.75))))
        }
    }

    private func circle(_ fill: Color, edge: Double) -> some View {
        Circle().fill(fill).overlay(Circle().strokeBorder(Color.black.opacity(edge), lineWidth: 1))
    }

    private func arrows(_ points: CGFloat, _ color: Color) -> some View {
        Image(systemName: "arrow.up.and.down.and.arrow.left.and.right").font(.system(size: points, weight: .bold)).foregroundStyle(color)
    }

    private func hand(_ dot: some View) -> some View {
        dot.frame(width: size, height: size)
            .contentShape(Circle().inset(by: -6))
            // Set, never pushed: a handle that goes away under the pointer (its time ends, a deselect) gets no exit,
            // and a pushed hand would stay.
            .onHover { inside in (inside ? NSCursor.openHand : NSCursor.arrow).set() }
            .onDisappear { NSCursor.arrow.set() }
    }
}

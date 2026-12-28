import GenesisKit
import SwiftUI

private let handleSpace = "editing.handles"

/// How the frame draws.
public struct HandleLook: Equatable, Sendable {
    public var line: Color
    public var fill: Color
    public var radius: CGFloat
    public var isDashed: Bool
    /// The hand also takes the room outside a round frame's corners.
    public var takesCorners: Bool

    public init(line: Color = .white, fill: Color = .clear, radius: CGFloat = 0, isDashed: Bool = false, takesCorners: Bool = true) {
        self.line = line
        self.fill = fill
        self.radius = radius
        self.isDashed = isDashed
        self.takesCorners = takesCorners
    }
}

/// The frame round a thing on the picture. A drag moves it; the box above it knows where the drag began. A window that
/// also hears a double click on it adds `.simultaneousGesture(TapGesture(count: 2)…)`: with `.gesture` the frame waits for
/// the second click, and a drag right after a click is lost.
public struct HandleFrame: View {
    let rect: CGRect
    let look: HandleLook
    let drag: (CGSize) -> Void
    let drop: () -> Void

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: look.radius, style: look.radius > 0 ? .continuous : .circular)
        shape.strokeBorder(look.line, style: StrokeStyle(lineWidth: 1.5, dash: look.isDashed ? [5, 3] : []))
            .background(shape.fill(look.fill))
            .frame(width: rect.width, height: rect.height)
            .contentShape(RoundedRectangle(cornerRadius: look.takesCorners ? 0 : look.radius, style: .continuous))
            .offset(x: rect.minX, y: rect.minY)
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace))
                .onChanged { drag($0.translation) }
                .onEnded { _ in drop() })
    }
}

/// A thing on the picture that a hand moves by its frame and sizes by its corners. The window adds the frame's tooltip
/// and words for VoiceOver; each closure gets the rect as it was when the hand took it, and how far the hand went.
public struct HandleBox<Frame: View>: View {
    let rect: CGRect
    let look: HandleLook
    let corners: [HandleCorner]
    let sizeTip: String
    let move: (CGRect, CGSize) -> Void
    let resize: (HandleCorner, CGRect, CGSize) -> Void
    let drop: () -> Void
    let frame: (HandleFrame) -> Frame
    @State private var start: CGRect?

    public init(rect: CGRect, look: HandleLook, corners: [HandleCorner] = HandleCorner.allCases, sizeTip: String,
                move: @escaping (CGRect, CGSize) -> Void, resize: @escaping (HandleCorner, CGRect, CGSize) -> Void,
                drop: @escaping () -> Void, @ViewBuilder frame: @escaping (HandleFrame) -> Frame) {
        self.rect = rect
        self.look = look
        self.corners = corners
        self.sizeTip = sizeTip
        self.move = move
        self.resize = resize
        self.drop = drop
        self.frame = frame
    }

    public var body: some View {
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            frame(HandleFrame(rect: rect, look: look, drag: { move(taken(), $0) }, drop: end))
            ForEach(corners, id: \.self) { corner in
                HandleDot(.corner)
                    .position(corner.point(of: rect))
                    .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace))
                        .onChanged { resize(corner, taken(), $0.translation) }
                        .onEnded { _ in end() })
                    .instantTooltip(sizeTip)
                    .accessibilityHidden(true)
            }
        }
        .coordinateSpace(name: handleSpace)
    }

    private func taken() -> CGRect {
        let taken = start ?? rect
        start = taken
        return taken
    }

    private func end() {
        start = nil
        drop()
    }
}

/// The lines that a moved thing holds on to now, across the whole picture.
public struct HandleGuideLines: View {
    let guides: HandleSnap.Guides
    let size: CGSize
    @Environment(\.editorSkin) private var skin

    public init(_ guides: HandleSnap.Guides, size: CGSize) {
        self.guides = guides
        self.size = size
    }

    public var body: some View {
        ZStack(alignment: .topLeading) {
            if let x = guides.x { Rectangle().fill(skin.colors.accent).frame(width: 1.5, height: size.height).offset(x: x - 0.75) }
            if let y = guides.y { Rectangle().fill(skin.colors.accent).frame(width: size.width, height: 1.5).offset(y: y - 0.75) }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

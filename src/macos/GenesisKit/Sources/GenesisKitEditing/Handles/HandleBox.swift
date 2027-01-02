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
    var turn = 0.0
    let drag: (CGSize) -> Void
    let drop: () -> Void

    public var body: some View {
        let _ = RenderProbe.hit("kit.handleFrame")
        let shape = RoundedRectangle(cornerRadius: look.radius, style: look.radius > 0 ? .continuous : .circular)
        shape.strokeBorder(look.line, style: StrokeStyle(lineWidth: 1.5, dash: look.isDashed ? [5, 3] : []))
            .background(shape.fill(look.fill))
            .frame(width: rect.width, height: rect.height)
            .contentShape(RoundedRectangle(cornerRadius: look.takesCorners ? 0 : look.radius, style: .continuous))
            .rotationEffect(.degrees(turn))
            .offset(x: rect.minX, y: rect.minY)
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace))
                .onChanged { drag($0.translation) }
                .onEnded { _ in drop() })
    }
}

/// A thing on the picture that a hand moves by its frame, sizes by its corners, turns by the dot over it and cuts by its
/// sides. The window adds the frame's tooltip and words for VoiceOver; each closure gets the rect as it was when the hand took
/// it, and how far the hand went. For a turned thing the rect is the one it has when it stands straight, and a corner or a side
/// gives the way along the thing's own sides (`HandleGeometry.settled` then keeps the other side where it is).
public struct HandleBox<Frame: View>: View {
    let rect: CGRect
    let look: HandleLook
    let corners: [HandleCorner]
    let sizeTip: String
    let move: (CGRect, CGSize) -> Void
    let resize: (HandleCorner, CGRect, CGSize) -> Void
    let drop: () -> Void
    let frame: (HandleFrame) -> Frame
    private var turn = 0.0
    private var turned: ((Double) -> Void)?
    /// The dot stands under the frame of a picture that ends there.
    private var end: CGFloat?
    private var cut: ((HandleGrip, CGRect, CGSize) -> Void)?
    @State private var start: CGRect?
    @State private var startTurn: Double?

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

    /// The box of a turned thing, in degrees clockwise. With `set` it has a dot that turns it: over the frame, or under it when
    /// `under` says where the picture ends, for a window that has something else over the frame.
    public func turning(_ turn: Double, under: CGFloat? = nil, set: ((Double) -> Void)? = nil) -> Self {
        var copy = self
        (copy.turn, copy.turned, copy.end) = (turn, set, under)
        return copy
    }

    /// Bars at the middle of its sides, which cut what it shows.
    public func cutting(_ cut: ((HandleGrip, CGRect, CGSize) -> Void)?) -> Self {
        var copy = self
        copy.cut = cut
        return copy
    }

    /// `.position` comes after the gesture and the tooltip of a handle. It makes a view as large as the picture, and an app that
    /// is linked against an SDK before 15 (this one says 14.0) then gives that whole size the presses: the last corner lay over
    /// the frame and the other handles, and nothing moved.
    public var body: some View {
        let _ = RenderProbe.hit("kit.handleBox")
        ZStack(alignment: .topLeading) {
            Color.clear.allowsHitTesting(false)
            frame(HandleFrame(rect: rect, look: look, turn: turn, drag: { move(taken(), $0) }, drop: release))
            if turned != nil { turnGrip }
            if let cut {
                ForEach(HandleGrip.all.filter { !$0.isCorner && ($0.across == 0 ? rect.width : rect.height) > 64 }, id: \.self) { grip in
                    HandleDot(.side(isUpright: grip.across != 0))
                        .rotationEffect(.degrees(turn))
                        .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace))
                            .onChanged { cut(grip, taken(), HandleGeometry.along($0.translation, turn: turn)) }
                            .onEnded { _ in release() })
                        .instantTooltip("Drag to cut this side")
                        .position(placed(grip.point(of: rect)))
                        .accessibilityHidden(true)
                }
            }
            ForEach(corners, id: \.self) { corner in
                HandleDot(.corner)
                    .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace))
                        .onChanged { resize(corner, taken(), HandleGeometry.along($0.translation, turn: turn)) }
                        .onEnded { _ in release() })
                    .instantTooltip(sizeTip)
                    .position(placed(corner.point(of: rect)))
                    .accessibilityHidden(true)
            }
        }
        .coordinateSpace(name: handleSpace)
    }

    /// Outside the frame, and inside it where the picture ends.
    private var turnY: CGFloat {
        let over = rect.minY - 26, under = rect.maxY + 26
        if let end { return placed(CGPoint(x: rect.midX, y: under)).y > end - 12 ? rect.maxY - 24 : under }
        return placed(CGPoint(x: rect.midX, y: over)).y < 12 ? rect.minY + 24 : over
    }

    private var turnGrip: some View {
        let y = turnY
        return HandleDot(.turn)
            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named(handleSpace)).onChanged { value in
                StepPace.step("kit.handle.drag")
                let from = startTurn ?? turn, keys = NSEvent.modifierFlags
                startTurn = from
                turned?(HandleGeometry.turn(from, from: value.startLocation, to: value.location, about: CGPoint(x: rect.midX, y: rect.midY),
                                            isFree: keys.contains(.command), inSteps: keys.contains(.shift)))
            }.onEnded { _ in release() })
            .instantTooltip(turn == 0 ? "Drag to turn it, with ⇧ in steps" : "Turned by \(Int(turn.rounded()))°. Drag to turn it, with ⇧ in steps")
            .position(placed(CGPoint(x: rect.midX, y: y)))
            .accessibilityElement()
            .accessibilityLabel("Turn it")
            .accessibilityValue("\(Int(turn.rounded())) degrees")
            .accessibilityAdjustableAction { direction in
                turned?(max(-180, min(180, turn + (direction == .increment ? 5 : -5))))
                drop()
            }
    }

    private func placed(_ point: CGPoint) -> CGPoint { HandleGeometry.turned(point, about: CGPoint(x: rect.midX, y: rect.midY), by: turn) }

    private func taken() -> CGRect {
        StepPace.step("kit.handle.drag")
        let taken = start ?? rect
        start = taken
        return taken
    }

    private func release() {
        StepPace.end("kit.handle.drag")
        PerfMainBusy.measure("kit.handle.drop")
        (start, startTurn) = (nil, nil)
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
        let _ = RenderProbe.hit("kit.handleGuideLines")
        ZStack(alignment: .topLeading) {
            if let x = guides.x { Rectangle().fill(skin.colors.accent).frame(width: 1.5, height: size.height).offset(x: x - 0.75) }
            if let y = guides.y { Rectangle().fill(skin.colors.accent).frame(width: size.width, height: 1.5).offset(y: y - 0.75) }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

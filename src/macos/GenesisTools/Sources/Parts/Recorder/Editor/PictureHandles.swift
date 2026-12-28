import AppKit
import SwiftUI

// What a hand takes on the preview: hidden parts, texts and shapes. The dots are the kit's (GenesisKitEditing).

/// What a drag on the Hide tab's preview does to a hidden part or spotlight. A part is stored whole, in source
/// fractions, and the renderer hides all of it; the outline shows only the piece the picture shows, because a zoom or a
/// cover crop can put the rest outside it. So a drag starts from the whole part and moves it whole: writing the shown
/// piece back made a plain click shrink the part, and outside the zoom the export no longer hid the rest. A grip sits
/// on the shown corner, and its edge follows the pointer while the pointer is inside the picture. Out past the
/// picture's edge nobody sees the edge, so one that already reached further keeps its place there.
enum HiddenPartDrag {
    typealias Grip = HandleCorner

    /// A canvas rect (0...1 from the top left) in the overlay's points.
    static func viewRect(_ canvas: CGRect, size: CGSize) -> CGRect {
        CGRect(x: canvas.minX * size.width, y: canvas.minY * size.height, width: canvas.width * size.width, height: canvas.height * size.height)
    }

    /// The piece of the part the picture shows, in the overlay's points: the outline, and where the grips sit. Nil when
    /// none of it shows, so the part has no outline and no grips to drag.
    static func shown(_ stored: CGRect, size: CGSize, map: Looks.SourceToCanvas) -> CGRect? {
        let piece = map.rect(stored).intersection(map.shown)
        guard !piece.isNull, piece.width > 0, piece.height > 0 else { return nil }
        return viewRect(piece, size: size)
    }

    /// The whole part moved by a drag of `delta` points.
    static func moved(_ stored: CGRect, by delta: CGSize, size: CGSize, map: Looks.SourceToCanvas) -> CGRect {
        source(viewRect(map.rect(stored), size: size).offsetBy(dx: delta.width, dy: delta.height), size: size, map: map)
    }

    /// The part with the edges at `grip` dragged by `delta` points; the edges it did not grab stay where they are.
    static func resized(_ stored: CGRect, grip: Grip, by delta: CGSize, size: CGSize, map: Looks.SourceToCanvas) -> CGRect {
        let whole = viewRect(map.rect(stored), size: size), picture = viewRect(map.shown, size: size)
        // A grabbed edge starts where it shows, under the grip, and goes with the pointer inside the picture.
        func low(_ edge: CGFloat, _ bound: CGFloat, _ by: CGFloat) -> CGFloat {
            let to = max(edge, bound) + by
            return to <= bound ? min(edge, to) : to
        }
        func high(_ edge: CGFloat, _ bound: CGFloat, _ by: CGFloat) -> CGFloat {
            let to = min(edge, bound) + by
            return to >= bound ? max(edge, to) : to
        }
        var minX = whole.minX, minY = whole.minY, maxX = whole.maxX, maxY = whole.maxY
        switch grip {
        case .topLeft, .bottomLeft: minX = low(minX, picture.minX, delta.width)
        case .topRight, .bottomRight: maxX = high(maxX, picture.maxX, delta.width)
        }
        switch grip {
        case .topLeft, .topRight: minY = low(minY, picture.minY, delta.height)
        case .bottomLeft, .bottomRight: maxY = high(maxY, picture.maxY, delta.height)
        }
        let sized = CGRect(x: min(minX, maxX - 4), y: min(minY, maxY - 4), width: max(4, abs(maxX - minX)), height: max(4, abs(maxY - minY)))
        return source(sized, size: size, map: map)
    }

    static func corner(_ grip: Grip, of rect: CGRect) -> CGPoint {
        grip.point(of: rect)
    }

    private static func source(_ rect: CGRect, size: CGSize, map: Looks.SourceToCanvas) -> CGRect {
        map.sourceRect(ofCanvas: CGRect(x: rect.minX / size.width, y: rect.minY / size.height,
                                        width: rect.width / size.width, height: rect.height / size.height))
    }
}

/// The Hide tab on the preview itself: every hidden part showing at the playhead is outlined where it lands (through
/// the zoom and the frame); the selected one has a dashed frame to drag and corner handles to size it. With none
/// selected, a drag on the picture draws a new hidden part from the playhead.
struct HiddenPartHandles: View {
    @Bindable var model: EditorModel
    let clock: PlayheadClock
    @State private var drawing: CGRect?
    /// The part's box at the playhead when the drag began, in source fractions.
    @State private var grabbed: CGRect?

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let map = model.sourceToCanvas(atOutput: clock.outUs)
            let sourceUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            // A part that follows the cursor is outlined where the picture draws it now.
            let showing = (model.project.redactions ?? []).filter { sourceUs >= $0.startUs && sourceUs < $0.endUs }
                .map { ZoomState.placed($0, atSourceUs: sourceUs, track: model.cursor, pointer: CursorTrack.Pointer(model.project)) }
            ZStack(alignment: .topLeading) {
                // The surface that draws a new part; a tap on it still plays and pauses.
                Color.clear.contentShape(Rectangle())
                    .onTapGesture { model.togglePlay() }
                    .gesture(DragGesture(minimumDistance: 6).onChanged { value in
                        drawing = CGRect(x: min(value.startLocation.x, value.location.x), y: min(value.startLocation.y, value.location.y),
                                         width: abs(value.location.x - value.startLocation.x), height: abs(value.location.y - value.startLocation.y))
                    }.onEnded { _ in
                        defer { drawing = nil }
                        guard let drawn = drawing, drawn.width > 8, drawn.height > 8 else { return }
                        let canvas = CGRect(x: drawn.minX / size.width, y: drawn.minY / size.height,
                                            width: drawn.width / size.width, height: drawn.height / size.height)
                        model.addRedaction(rect: map.sourceRect(ofCanvas: canvas))
                    })
                    .accessibilityLabel("Draw a part to hide")
                ForEach(showing) { redaction in
                    let stored = CGRect(x: redaction.x, y: redaction.y, width: redaction.width, height: redaction.height)
                    // Outlined only where the picture shows it; a drag still changes the whole part (HiddenPartDrag).
                    if let rect = HiddenPartDrag.shown(stored, size: size, map: map) {
                        let selected = model.selectedRedaction == redaction.id
                        Rectangle()
                            .strokeBorder(Color.white.opacity(selected ? 1 : 0.6), style: StrokeStyle(lineWidth: selected ? 1.5 : 1, dash: [5, 3]))
                            .background(Color.white.opacity(selected ? 0.06 : 0.001))
                            .frame(width: rect.width, height: rect.height)
                            .contentShape(Rectangle())
                            .offset(x: rect.minX, y: rect.minY)
                            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                                model.selectedRedaction = redaction.id
                                let start = grabbed ?? stored
                                grabbed = start
                                // A press only selects the part.
                                guard value.translation != .zero else { return }
                                move(redaction.id, to: HiddenPartDrag.moved(start, by: value.translation, size: size, map: map),
                                     atSourceUs: sourceUs)
                            }.onEnded { _ in grabbed = nil })
                            .instantTooltip("\(redaction.style.rawValue.capitalized): drag to move")
                            .accessibilityLabel("\(redaction.style == .spotlight ? "Spotlight" : "Hidden part"), \(redaction.style.rawValue)")
                        if selected {
                            ForEach(HiddenPartDrag.Grip.allCases, id: \.self) { grip in
                                let corner = HiddenPartDrag.corner(grip, of: rect)
                                HandleDot(.square)
                                    .at(corner)
                                    .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                                        let start = grabbed ?? stored
                                        grabbed = start
                                        guard value.translation != .zero else { return }
                                        move(redaction.id, to: HiddenPartDrag.resized(start, grip: grip, by: value.translation, size: size, map: map),
                                             atSourceUs: sourceUs)
                                    }.onEnded { _ in grabbed = nil })
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                }
                if let drawing {
                    Rectangle().strokeBorder(Color.white, style: StrokeStyle(lineWidth: 1.5, dash: [5, 3]))
                        .background(Color.black.opacity(0.35))
                        .frame(width: drawing.width, height: drawing.height)
                        .offset(x: drawing.minX, y: drawing.minY)
                        .allowsHitTesting(false)
                }
            }
        }
    }

    /// Puts the part at `rect` (source fractions) where it shows now; a part with keyframes moves every key with it, so
    /// the outline follows the drag and the export hides the new place (RedactionTrack.moved).
    private func move(_ id: String, to rect: CGRect, atSourceUs sourceUs: Int64) {
        model.updateRedaction(id) { $0 = RedactionTrack.moved($0, to: rect, atSourceUs: sourceUs) }
    }
}

/// Where the Text tab's grip sits on the preview, as a share of the picture from its top left: the centre of the plate
/// the renderer draws at rest (Looks.textPlateUnitRect, measured on the export's canvas). A text's x, y is the centre of
/// its block, and a left- or right-aligned plate sits against the block's edge or is kept inside at the canvas's edge,
/// so a grip at x, y floated beside the plate. The centre lies on the plate for every alignment and edge, and keeps
/// the grip where it was for a centred text. It is the centre of the part of the plate the picture shows: a plate taller
/// than the canvas is kept at its bottom and runs out of the top, and the overlay is not clipped to the picture, so the
/// whole plate's centre drew the grip above the preview. textOrigin keeps the plate's corner on the canvas, so that part
/// is never empty. A text that makes no plate keeps its grip at x, y.
enum TextGrip {
    static func point(_ note: EditProject.TextNote, canvas: CGSize) -> CGPoint {
        guard let plate = Looks.textPlateUnitRect(note, canvas: canvas) else { return CGPoint(x: note.x, y: note.y) }
        let shown = plate.intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        return CGPoint(x: shown.midX, y: shown.midY)
    }
}

/// The Text tab on the preview: a grip on the plate of every text showing at the playhead (TextGrip); a drag moves it
/// (in the canvas, where a text lives), a click selects it.
struct TextHandles: View {
    @Bindable var model: EditorModel
    let clock: PlayheadClock
    /// The canvas the export draws (PreviewView): this overlay has its shape, so a share of it times `size` is a point
    /// here. The preview's player renders at most 1440 pixels high; its plates differ from the canvas's only by the
    /// font size's rounding.
    let canvas: CGSize
    @State private var grabbed: CGPoint?

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let sourceUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            let showing = (model.project.texts ?? []).filter { sourceUs >= $0.startUs && sourceUs < $0.endUs }
            ZStack(alignment: .topLeading) {
                Color.clear.allowsHitTesting(false)
                ForEach(showing) { note in
                    let selected = model.selectedText == note.id
                    let grip = TextGrip.point(note, canvas: canvas)
                    let center = CGPoint(x: grip.x * size.width, y: grip.y * size.height)
                    HandleDot(.move(isSelected: selected))
                        .at(center)
                        .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                            model.selectedText = note.id
                            let start = grabbed ?? CGPoint(x: note.x, y: note.y)
                            grabbed = start
                            model.updateText(note.id) {
                                $0.x = start.x + value.translation.width / max(1, size.width)
                                $0.y = start.y + value.translation.height / max(1, size.height)
                            }
                        }.onEnded { _ in grabbed = nil })
                        .instantTooltip("\(note.text): drag to move")
                        .accessibilityLabel("Text \(note.text)")
                }
            }
        }
    }
}

/// The two points of each arrow, box or circle showing at the playhead, on the preview: drag a dot to move that end,
/// drag the line between to move the whole shape. Points live in the source picture, mapped through the zoom.
struct ShapeHandles: View {
    @Bindable var model: EditorModel
    let clock: PlayheadClock
    @State private var grabbed: (x1: Double, y1: Double, x2: Double, y2: Double)?

    /// A handle's place for VoiceOver: "x 52%, y 40%" of the picture from its top left.
    static func spoken(_ x: Double, _ y: Double) -> String {
        "x \(Int((x * 100).rounded()))%, y \(Int((y * 100).rounded()))%"
    }

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let map = model.sourceToCanvas(atOutput: clock.outUs)
            let sourceUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            let showing = (model.project.shapes ?? []).filter { sourceUs >= $0.startUs && sourceUs < $0.endUs }
            let toView = { (p: CGPoint) in CGPoint(x: map.point(p).x * size.width, y: map.point(p).y * size.height) }
            ZStack(alignment: .topLeading) {
                Color.clear.allowsHitTesting(false)
                // Only the selected shape has its handles; another shape shows one small dot at its end that selects it.
                ForEach(showing.filter { model.selectedShape != $0.id }) { shape in
                    let b = toView(CGPoint(x: shape.x2, y: shape.y2))
                    HandleDot(.hint)
                        .at(b)
                        .onTapGesture { model.selectedShape = shape.id }
                        .instantTooltip("Select this \(shape.kind.rawValue)")
                        .accessibilityLabel("Select \(shape.kind.rawValue)")
                        .accessibilityAddTraits(.isButton)
                }
                ForEach(showing.filter { model.selectedShape == $0.id }) { shape in
                    let a = toView(CGPoint(x: shape.x1, y: shape.y1))
                    let b = toView(CGPoint(x: shape.x2, y: shape.y2))
                    ForEach([true, false], id: \.self) { first in
                        // In typed steps, never one expression: with the 26.5 SDK (a build with the Command Line Tools)
                        // the type checker gave up on the whole chain ("unable to type-check this expression in
                        // reasonable time").
                        let point: CGPoint = first ? a : b
                        let end: Int = first ? 1 : 2
                        let arrowTip: String = first ? "The arrow's tail: drag it" : "Where the arrow points: drag it"
                        let tip: String = shape.kind == .arrow ? arrowTip : "A corner: drag it"
                        let endName: String = first ? "start" : "end"
                        let label: String = "\(shape.kind.rawValue.capitalized) \(endName)"
                        let place: String = first ? Self.spoken(shape.x1, shape.y1) : Self.spoken(shape.x2, shape.y2)
                        let drag = DragGesture(minimumDistance: 0).onChanged { value in
                            model.selectedShape = shape.id
                            let start = grabbed ?? (shape.x1, shape.y1, shape.x2, shape.y2)
                            grabbed = start
                            // From where the drag began, so the point stays under the pointer.
                            let origin = toView(first ? CGPoint(x: start.x1, y: start.y1) : CGPoint(x: start.x2, y: start.y2))
                            let moved = map.sourcePoint(ofCanvas: CGPoint(x: (origin.x + value.translation.width) / max(1, size.width),
                                                                         y: (origin.y + value.translation.height) / max(1, size.height)))
                            model.updateShape(shape.id) {
                                if first { $0.x1 = moved.x; $0.y1 = moved.y } else { $0.x2 = moved.x; $0.y2 = moved.y }
                            }
                        }.onEnded { _ in grabbed = nil }
                        HandleDot(.end)
                            .at(point)
                            .gesture(drag)
                            .instantTooltip(tip)
                            .accessibilityLabel(label)
                            .accessibilityValue(place)
                            .accessibilityAdjustableAction { direction in
                                model.nudgeShape(shape.id, dx: direction == .increment ? 0.01 : -0.01, dy: 0, point: end)
                            }
                            .accessibilityAction(named: "Move Up") { model.nudgeShape(shape.id, dx: 0, dy: -0.01, point: end) }
                            .accessibilityAction(named: "Move Down") { model.nudgeShape(shape.id, dx: 0, dy: 0.01, point: end) }
                    }
                    // The middle: drags the whole shape, both points by the same amount, kept inside the picture.
                    // In typed steps as well, for the same type checker limit as the two ends above.
                    let middle = CGPoint(x: (a.x + b.x) / 2, y: (a.y + b.y) / 2)
                    let kind: String = shape.kind.rawValue
                    let moveTip: String = "Drag to move the whole \(kind)"
                    let moveLabel: String = "Move \(kind)"
                    let middlePlace: String = Self.spoken((shape.x1 + shape.x2) / 2, (shape.y1 + shape.y2) / 2)
                    let move = DragGesture(minimumDistance: 0).onChanged { value in
                        let start = grabbed ?? (shape.x1, shape.y1, shape.x2, shape.y2)
                        grabbed = start
                        let from = map.sourcePoint(ofCanvas: .zero)
                        let to = map.sourcePoint(ofCanvas: CGPoint(x: value.translation.width / max(1, size.width), y: value.translation.height / max(1, size.height)))
                        // The shift, held so neither point leaves the picture.
                        let dx = min(max(to.x - from.x, -min(start.x1, start.x2)), 1 - max(start.x1, start.x2))
                        let dy = min(max(to.y - from.y, -min(start.y1, start.y2)), 1 - max(start.y1, start.y2))
                        model.updateShape(shape.id) {
                            $0.x1 = start.x1 + dx; $0.y1 = start.y1 + dy
                            $0.x2 = start.x2 + dx; $0.y2 = start.y2 + dy
                        }
                    }.onEnded { _ in grabbed = nil }
                    HandleDot(.middle)
                        .at(middle)
                        .gesture(move)
                        .instantTooltip(moveTip)
                        .accessibilityLabel(moveLabel)
                        .accessibilityValue(middlePlace)
                        .accessibilityAdjustableAction { direction in
                            model.nudgeShape(shape.id, dx: direction == .increment ? 0.01 : -0.01, dy: 0)
                        }
                        .accessibilityAction(named: "Move Up") { model.nudgeShape(shape.id, dx: 0, dy: -0.01) }
                        .accessibilityAction(named: "Move Down") { model.nudgeShape(shape.id, dx: 0, dy: 0.01) }
                }
            }
        }
    }
}

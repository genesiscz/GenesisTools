import CoreGraphics

extension ClipsBox {
    fileprivate init(_ rect: CGRect, in size: CGSize) {
        self.init(x: rect.minX / size.width, y: rect.minY / size.height, width: rect.width / size.width, height: rect.height / size.height)
    }

    /// The sides that the grip holds move, the other ones stay.
    func pulled(_ grip: HandleGrip, _ right: Double, _ down: Double) -> ClipsBox {
        let picture = CGSize(width: 1, height: 1), least = CGSize(width: Self.smallest, height: Self.smallest)
        return ClipsBox(HandleGeometry.pulled(CGRect(x: x, y: y, width: width, height: height), grip: grip, by: CGSize(width: right, height: down),
                                              least: least, in: CGRect(origin: .zero, size: picture)), in: picture)
    }
}

/// The lines that a frame holds on to: the border that was found, the other frames, the edges and the middle of the picture.
struct BoxSnap {
    private let across: [Double]
    private let down: [Double]

    init(part: String, scene: ClipsScene?, others: [ClipsBox]) {
        let boxes = [scene?.found(part)].compactMap { $0 } + others
        across = boxes.flatMap { [$0.x, $0.x + $0.width] } + [0, 1]
        down = boxes.flatMap { [$0.y, $0.y + $0.height] } + [0, 1]
    }

    /// The frame at the nearest lines, and the lines that it holds on to, both in a picture of `size`.
    func snapped(_ box: ClipsBox, _ grip: HandleGrip?, in size: CGSize) -> (ClipsBox, HandleSnap.Guides) {
        let picture = CGRect(origin: .zero, size: size), rect = WebcamFrame.rect(box, in: picture), reach: CGFloat = 6
        let x = across.map { CGFloat($0) * size.width }, y = down.map { CGFloat($0) * size.height }
        guard let grip else {
            let (held, guides) = HandleSnap.snapped(rect, x: Self.lines(x, middle: picture.midX), y: Self.lines(y, middle: picture.midY), reach: reach)
            return (ClipsBox(x: held.minX / size.width, y: held.minY / size.height, width: box.width, height: box.height), guides)
        }
        let least = CGSize(width: ClipsBox.smallest * size.width, height: ClipsBox.smallest * size.height)
        let (held, guides) = HandleSnap.snapped(rect, grip: grip, x: x, y: y, reach: reach, least: least, in: picture)
        return (guides == HandleSnap.Guides() ? box : ClipsBox(held, in: size), guides)
    }

    /// Both edges of a frame go to a line, and its middle to the middle of the picture.
    private static func lines(_ places: [CGFloat], middle: CGFloat) -> [HandleSnap.Line] {
        places.flatMap { [HandleSnap.Line($0, .low), HandleSnap.Line($0, .high)] } + [HandleSnap.Line(middle, .middle)]
    }
}

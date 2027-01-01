import CoreGraphics

/// How large the wagons of a video are. All of them have one scale, so a clip of forty seconds is twice as long as one of
/// twenty. Few clips stand large; from nine on they get smaller step by step, and a page that is still too long scrolls.
struct TrainMeasure: Equatable {
    /// The posters from the largest step to the smallest.
    static let steps: [CGFloat] = [140, 124, 108, 94, 82, 72]
    /// A usual clip is about twice as long as it is high.
    private static let shapes: ClosedRange<Double> = 1.55...2.15

    /// The place it was made for: the seconds of every clip, whatever their order.
    struct Place: Equatable {
        let seconds: [Double]
        let width: CGFloat
        let height: CGFloat
        let ratio: Double

        init(_ seconds: [Double], width: CGFloat, height: CGFloat, ratio: Double = 16 / 9) { (self.seconds, self.width, self.height, self.ratio) = (seconds.sorted(), width, height, ratio) }
    }

    let height: CGFloat
    let perSecond: CGFloat
    let width: CGFloat
    /// The shape of the video, which its cards have too.
    var ratio = 16.0 / 9

    /// Between two wagons, where the chip of the join sits.
    var gap: CGFloat { max(24, (height * 0.243).rounded()) }
    /// The intro and the end, as the whole pictures that they are: never higher than a wagon.
    var card: CGFloat { min(height * 0.9, height * ratio).rounded() }
    var cardHeight: CGFloat { min(height, (card / ratio).rounded()) }
    /// A row that is not the first begins here, so that the chip before it has its place.
    var indent: CGFloat { max(12, (height * 0.1).rounded()) }
    /// Under the small posters there is no room for the words of the note.
    var saysNote: Bool { height >= 90 }
    /// One row with its words, and the heads of the next one.
    var row: CGFloat { height + (saysNote ? max(74, height * 0.6) : 54) }
    /// Air for the heads of the first row.
    var top: CGFloat { max(16, (height * 0.17).rounded()) }
    var chip: CGFloat { max(26, min(34, height * 0.26)).rounded() }

    func wagon(_ seconds: Double) -> CGFloat { min(width - indent - chip / 2, max(height * 0.92, CGFloat(seconds) * perSecond)).rounded() }

    /// The largest step whose rows all fit; within it as few rows as can be, and then wagons as long as they go. A hand that
    /// changes the order never changes the size: `keeping` stays while it is for the same clips and still fits.
    static func of(_ seconds: [Double], width: CGFloat, height: CGFloat, ratio: Double = 16 / 9, keeping last: (measure: TrainMeasure, place: Place)? = nil) -> TrainMeasure {
        if let last, last.place == Place(seconds, width: width, height: height, ratio: ratio), TrainLayout(seconds, last.measure).height <= height { return last.measure }
        let usual = seconds.isEmpty ? 40 : max(1, seconds.sorted()[seconds.count / 2])
        var smallest: TrainMeasure?
        for step in steps {
            var best: (rows: Int, measure: TrainMeasure)?
            for part in stride(from: 1.0, through: 0, by: -0.05) {
                let shape = shapes.lowerBound + (shapes.upperBound - shapes.lowerBound) * part
                let measure = TrainMeasure(height: step, perSecond: step * CGFloat(shape / usual), width: width, ratio: ratio), layout = TrainLayout(seconds, measure)
                if best.map({ layout.rows < $0.rows }) ?? true { best = (layout.rows, measure) }
            }
            guard let best else { continue }
            if TrainLayout(seconds, best.measure).height <= height { return best.measure }
            smallest = best.measure
        }
        return smallest ?? TrainMeasure(height: steps[0], perSecond: 7, width: width, ratio: ratio)
    }
}

/// Where everything of the train stands: the intro, the wagons in their order, the chips between them, the place for one more
/// clip and the end. Computed from numbers alone, so a drag can ask it for every place that the clip in the hand could take.
struct TrainLayout: Equatable {
    static let leastAdd: CGFloat = 84
    static let mostAdd: CGFloat = 170

    private(set) var wagons: [CGRect] = []
    /// The row of each wagon.
    private(set) var rowOf: [Int] = []
    /// The middle of the join before each wagon; nothing couples to the first one.
    private(set) var joins: [CGPoint?] = []
    let intro: CGRect
    private(set) var end = CGRect.zero
    private(set) var add = CGRect.zero
    /// The place in the order that a clip gets which is put there.
    private(set) var addAt = 0
    private(set) var rows = 1
    let height: CGFloat
    /// The dashed line behind each row.
    private(set) var lines: [(y: CGFloat, from: CGFloat, to: CGFloat)] = []

    static func == (a: TrainLayout, b: TrainLayout) -> Bool { a.wagons == b.wagons && a.end == b.end && a.add == b.add && a.height == b.height }

    init(_ seconds: [Double], _ measure: TrainMeasure) {
        let size = measure.height, width = measure.width, gap = measure.gap
        func y(_ row: Int) -> CGFloat { measure.top + CGFloat(row) * measure.row }
        func card(_ x: CGFloat, _ row: Int) -> CGRect { CGRect(x: x, y: y(row) + ((size - measure.cardHeight) / 2).rounded(), width: measure.card, height: measure.cardHeight) }
        intro = card(0, 0)
        var row = 0, x = measure.card + gap, ends: [CGFloat] = []
        for (index, length) in seconds.enumerated() {
            let wide = measure.wagon(length)
            if x + wide > width + 0.5 {
                ends.append(x - gap)
                row += 1
                x = measure.indent
                joins.append(CGPoint(x: -2, y: y(row) + size / 2))
            } else { joins.append(index == 0 ? nil : CGPoint(x: x - gap / 2, y: y(row) + size / 2)) }
            wagons.append(CGRect(x: x, y: y(row), width: wide, height: size))
            rowOf.append(row)
            x += wide + gap
        }
        // The end stands at the right edge, a little closer than a wagon when it must.
        let last = seconds.isEmpty ? measure.card : x - gap, least = Self.leastAdd * size / 140
        ends.append(last)
        var room: [Range<CGFloat>] = ends.map { $0 + gap..<max($0 + gap, width) }
        let left = width - measure.card - 14
        if last <= left { room[row] = last + gap..<max(last + gap, left) }
        // One more clip has its place in the last row that has room for it. When none has, or when the end does not fit, the two
        // begin a row of their own.
        if last > left || !room.contains(where: { $0.upperBound - $0.lowerBound >= least }) {
            row += 1
            room.append(measure.indent..<left)
        }
        end = card(width - measure.card, row)
        rows = row + 1
        height = measure.top + CGFloat(rows) * measure.row
        if let own = room.lastIndex(where: { $0.upperBound - $0.lowerBound >= least }) {
            add = CGRect(x: room[own].lowerBound, y: y(own), width: min(room[own].upperBound - room[own].lowerBound, Self.mostAdd), height: size)
            addAt = rowOf.count { $0 <= own }
        }
        lines = (0..<rows).map { own in (y(own) + size / 2, 0, own == row ? end.minX : width) }
    }

    /// The middle of the place that the clip in the hand gets, for each place in the order. Its own place among the others does
    /// not depend on where it is now, so a hand that rests never makes the others jump to and fro.
    static func places(for id: Int, of seconds: [Double], _ measure: TrainMeasure) -> [CGRect] {
        var rest = seconds
        let own = rest.remove(at: id)
        return seconds.indices.map { at in
            var order = rest
            order.insert(own, at: at)
            return TrainLayout(order, measure).wagons[at]
        }
    }

    /// The wagon over or under this one: the nearest of the next row.
    func beside(_ index: Int, down: Bool) -> Int? {
        guard wagons.indices.contains(index) else { return nil }
        let row = rowOf[index] + (down ? 1 : -1), x = wagons[index].midX
        return wagons.indices.filter { rowOf[$0] == row }.min { abs(wagons[$0].midX - x) < abs(wagons[$1].midX - x) }
    }
}

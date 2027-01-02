import Foundation

/// How much the picture changes and where: the mean change of the grey level in each cell of a coarse grid, twice a
/// second. The layout asks it whether something happens in the game, and an effect whether the camera stands still.
struct MotionSensor {
    static let columns = 16, rows = 9
    static let everySec = 0.5

    struct Found: Equatable {
        /// The middle of the stretch.
        var atSec: Double
        /// Row by row from the top left, 0...255 grey levels.
        var cells: [Double]

        /// Two hexadecimal digits for each cell, so that a minute of a clip stays a small file.
        var text: String { cells.map { String(format: "%02x", Int(min(255, max(0, $0.rounded())))) }.joined() }
    }

    private var last: GreyPlane?
    private var sums = [Double](repeating: 0, count: columns * rows)
    private var count = 0
    private var fromSec = 0.0

    mutating func add(_ plane: GreyPlane) -> Found? {
        defer { last = plane }
        guard let last, last.width == plane.width, last.height == plane.height else {
            fromSec = plane.atSec
            return nil
        }
        for (index, change) in Self.change(last, plane).enumerated() { sums[index] += change }
        count += 1
        guard plane.atSec - fromSec >= Self.everySec - 0.01 else { return nil }
        let found = Found(atSec: (fromSec + plane.atSec) / 2, cells: sums.map { $0 / Double(count) })
        sums = [Double](repeating: 0, count: Self.columns * Self.rows)
        count = 0
        fromSec = plane.atSec
        return found
    }

    static func change(_ a: GreyPlane, _ b: GreyPlane) -> [Double] {
        var cells = [Double](repeating: 0, count: columns * rows)
        a.pixels.withUnsafeBufferPointer { a in
            b.pixels.withUnsafeBufferPointer { other in
                for row in 0..<rows {
                    let top = row * b.height / rows, bottom = (row + 1) * b.height / rows
                    for column in 0..<columns {
                        let left = column * b.width / columns, right = (column + 1) * b.width / columns
                        var sum = 0, seen = 0
                        for y in stride(from: top, to: bottom, by: 2) {
                            for x in stride(from: left, to: right, by: 2) {
                                sum += abs(Int(a[y * b.width + x]) - Int(other[y * b.width + x]))
                                seen += 1
                            }
                        }
                        cells[row * columns + column] = seen > 0 ? Double(sum) / Double(seen) : 0
                    }
                }
            }
        }
        return cells
    }
}

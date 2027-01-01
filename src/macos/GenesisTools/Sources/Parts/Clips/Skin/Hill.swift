import SwiftUI

/// A curve as a hill: the chat of a night, the sound of a clip. The values are 0...1, and the line between two of them is
/// soft without going over them.
struct Hill: Shape {
    let values: [Double]
    /// The lowest point of the hill, as a share of the height.
    var floor = 0.0
    /// 0 lies flat and 1 is grown; only this moves.
    var grown = 1.0

    var animatableData: Double {
        get { grown }
        set { grown = newValue }
    }

    func path(in rect: CGRect) -> Path {
        Path { path in
            guard values.count > 1, rect.width > 0, rect.height > 0 else { return }
            let x = { (index: Int) in rect.minX + CGFloat(index) * rect.width / CGFloat(values.count - 1) }
            let y = { (index: Int) in rect.maxY - CGFloat(height(index)) * (rect.height - 1) }
            path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
            path.addLine(to: CGPoint(x: rect.minX, y: y(0)))
            for index in 1..<values.count {
                let middle = (x(index - 1) + x(index)) / 2
                path.addCurve(to: CGPoint(x: x(index), y: y(index)), control1: CGPoint(x: middle, y: y(index - 1)), control2: CGPoint(x: middle, y: y(index)))
            }
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
            path.closeSubpath()
        }
    }

    private func height(_ index: Int) -> Double { (floor + min(1, max(0, values[index])) * (1 - floor)) * grown }

    /// How high it stands at a share of its width: the highest of the three nearest values, so a thing on a peak stands on it.
    static func height(of values: [Double], at share: Double) -> Double {
        guard !values.isEmpty else { return 0 }
        let index = min(values.count - 1, max(0, Int((share * Double(values.count - 1)).rounded())))
        return values[max(0, index - 1)...min(values.count - 1, index + 1)].max() ?? 0
    }

    /// Weighted over its neighbours, then stretched to 0...1.
    static func smooth(_ values: [Double], _ reach: Int) -> [Double] {
        guard values.count > 1 else { return values }
        let soft = values.indices.map { index -> Double in
            var sum = 0.0, weights = 0.0
            for step in -reach...reach where values.indices.contains(index + step) {
                let weight = Double(reach + 1 - abs(step))
                sum += values[index + step] * weight
                weights += weight
            }
            return sum / weights
        }
        let low = soft.min() ?? 0, high = soft.max() ?? 1
        return soft.map { high > low ? ($0 - low) / (high - low) : 0 }
    }
}

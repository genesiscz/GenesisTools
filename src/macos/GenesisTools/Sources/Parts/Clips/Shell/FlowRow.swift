import SwiftUI

/// Chips beside each other, and in a next line when the width ends. It only places what it is given and measures nothing back.
struct FlowRow: Layout {
    var gap: CGFloat = 8
    /// The room between two lines, when it is another one.
    var lineGap: CGFloat?
    /// For blocks of different heights that stand beside each other: from the top, and only as wide as they are.
    var isBlocks = false
    private var under: CGFloat { lineGap ?? gap }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity, lines = lines(width, subviews)
        let height = lines.map(\.height).reduce(0, +) + under * CGFloat(max(0, lines.count - 1))
        return CGSize(width: width.isFinite && !isBlocks ? width : lines.map(\.width).max() ?? 0, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for line in lines(bounds.width, subviews) {
            var x = bounds.minX
            for index in line.items {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: isBlocks ? y : y + (line.height - size.height) / 2), proposal: ProposedViewSize(size))
                x += size.width + gap
            }
            y += line.height + under
        }
    }

    private func lines(_ width: CGFloat, _ subviews: Subviews) -> [(items: [Int], width: CGFloat, height: CGFloat)] {
        var lines: [(items: [Int], width: CGFloat, height: CGFloat)] = []
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            if let last = lines.last, last.width + gap + size.width <= width {
                lines[lines.count - 1] = (last.items + [index], last.width + gap + size.width, max(last.height, size.height))
            } else {
                lines.append(([index], size.width, size.height))
            }
        }
        return lines
    }
}

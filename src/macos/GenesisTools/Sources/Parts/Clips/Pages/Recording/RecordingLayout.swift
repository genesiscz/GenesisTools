import CoreGraphics

/// Where the things stand over the landscape. Each hangs over its own second, clips first and strong moments before weak
/// ones. What finds no free place becomes a plus on the hill, so nothing is ever hidden and nothing covers another.
enum RecordingLayout {
    struct Place: Equatable, Identifiable {
        let id: String
        let frame: CGRect
        /// False: only a plus on the hill.
        let isTile: Bool
        /// Its second on the ground, where its line comes down.
        let foot: CGFloat
        /// Everything that this plus stands for, from the strongest. Empty for one that another plus stands for.
        var crowd: [String] = []
    }

    static let tile = CGSize(width: 95, height: 53)
    static let card = CGSize(width: 86, height: 115)
    static let plus: CGFloat = 26
    private static let pitch: CGFloat = 62
    private static let edge: CGFloat = 8

    /// `top` and `ground` are the band that the tiles may use.
    static func places(_ items: [(id: String, isClip: Bool, x: CGFloat, weight: Double)], in width: CGFloat, top: CGFloat, ground: CGFloat) -> [Place] {
        let rows = max(2, Int((ground - top + pitch - tile.height) / pitch))
        // A night of nine hours has thirty moments. The strongest are pictures, or none of them would stand out.
        let most = max(6, Int(width / 70))
        var taken: [CGRect] = [], found: [String: Place] = [:], pluses: [String] = []
        for item in items.sorted(by: { ($0.weight, $1.x) > ($1.weight, $0.x) }) {
            let size = item.isClip ? card : tile, deep = item.isClip ? 2 : 1
            // Its line comes down under it, so it may step aside only as far as its own half.
            let steps: [CGFloat] = [0, -12, 12, -24, 24, -34, 34]
            // A skipped one weighs less than nothing and is only a mark.
            let mayBeTile = item.isClip || item.weight >= 0 && taken.count < most
            search: for row in stride(from: rows - deep, through: 0, by: -1) where mayBeTile {
                for step in steps {
                    let left = min(width - edge - size.width, max(edge, item.x - size.width / 2 + step))
                    let frame = CGRect(origin: CGPoint(x: left.rounded(), y: top + CGFloat(row) * pitch), size: size)
                    guard !taken.contains(where: { $0.insetBy(dx: -5, dy: -4).intersects(frame) }) else { continue }
                    taken.append(frame)
                    found[item.id] = Place(id: item.id, frame: frame, isTile: true, foot: min(frame.maxX - 6, max(frame.minX + 6, item.x)))
                    break search
                }
            }
            if found[item.id] == nil {
                let left = min(width - edge - plus, max(edge, item.x - plus / 2))
                let frame = CGRect(x: left, y: ground + 14, width: plus, height: plus)
                // Some at nearly the same second are one plus with their number. The strongest came first, so it leads.
                let lead = pluses.first { found[$0]?.frame.insetBy(dx: -2, dy: 0).intersects(frame) == true }
                found[item.id] = Place(id: item.id, frame: frame, isTile: false, foot: item.x, crowd: lead == nil ? [item.id] : [])
                if let lead { found[lead]?.crowd.append(item.id) } else { pluses.append(item.id) }
            }
        }
        return items.compactMap { found[$0.id] }
    }

    /// The larger place of the one in front: it grows from its foot and stays inside the landscape.
    static func front(_ place: Place, by scale: CGFloat, in width: CGFloat) -> CGRect {
        let size = CGSize(width: place.frame.width * scale, height: place.frame.height * scale)
        let left = min(width - edge - size.width, max(edge, place.frame.midX - size.width / 2))
        return CGRect(x: left.rounded(), y: max(30, place.frame.maxY - size.height), width: size.width, height: size.height)
    }
}

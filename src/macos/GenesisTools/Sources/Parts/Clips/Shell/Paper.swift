import SwiftUI

/// 24 pieces of paper from the card of a clip that the site has made public just now. Once, for 0.9 s, and it takes no click.
struct Paper: View {
    static let seconds = 0.9
    static let pieces = 24

    struct Piece: Equatable {
        let reason: ClipsReason
        /// Where it flies to, for a card of the size 1.
        let way: CGVector
        let turn: Double
        let size: CGSize
    }

    let id: String
    @Environment(\.clipsSkin) private var skin
    @State private var start: Date?
    @State private var isOver = false

    /// The same clip always throws the same paper, so a picture of it is the same picture twice.
    static func burst(_ id: String) -> [Piece] {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in id.utf8 { hash = (hash ^ UInt64(byte)) &* 1_099_511_628_211 }
        func next() -> Double {
            hash ^= hash << 13
            hash ^= hash >> 7
            hash ^= hash << 17
            return Double(hash % 10_000) / 10_000
        }
        let colours: [ClipsReason] = [.laugh, .shout, .chat, .viewers, .game, .sound]
        return (0..<pieces).map { index in
            let angle = (Double(index) / Double(pieces) + next() * 0.06) * 2 * .pi, far = 0.7 + next() * 0.7
            return Piece(reason: colours[index % colours.count], way: CGVector(dx: cos(angle) * far, dy: sin(angle) * far * 0.8 - 0.35), turn: next() * 720 - 360, size: CGSize(width: 6 + next() * 4, height: 9 + next() * 6))
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.paper")
        if !isOver {
            TimelineView(.animation) { frame in
                let share = min(1, max(0, start.map { frame.date.timeIntervalSince($0) / Self.seconds } ?? 0))
                Canvas { context, size in
                    let from = CGPoint(x: size.width / 2, y: size.height / 2), reach = size.width * 0.42
                    // Fast at first, then it falls.
                    let out = 1 - pow(1 - share, 3), fall = share * share * size.height * 0.28
                    for piece in Self.burst(id) {
                        var own = context
                        own.opacity = share < 0.6 ? 1 : (1 - share) / 0.4
                        own.translateBy(x: from.x + piece.way.dx * reach * out, y: from.y + piece.way.dy * reach * out + fall)
                        own.rotate(by: .degrees(piece.turn * share))
                        own.fill(Path(CGRect(x: -piece.size.width / 2, y: -piece.size.height / 2, width: piece.size.width, height: piece.size.height)), with: .color(skin(piece.reason)))
                    }
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .task {
                start = .now
                try? await Task.sleep(for: .seconds(Self.seconds))
                isOver = true
            }
        }
    }
}

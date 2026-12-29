import GenesisKitBase
import SwiftUI

/// A sound as bars, over the pieces of it that play. It asks for each bar's level, so it draws one track, a mix or a
/// music file that loops, and it knows nothing of where the numbers come from.
public struct WaveformBars: View {
    /// One stretch of the lane that plays a stretch of the sound without a cut.
    public struct Piece: Equatable, Sendable {
        public let x: CGFloat
        public let width: CGFloat

        public init(x: CGFloat, width: CGFloat) {
            self.x = x
            self.width = width
        }
    }

    public struct Level: Equatable, Sendable {
        /// 0...1 of the lane's height.
        public let height: CGFloat
        /// Drawn faint: this part does not sound.
        public let muted: Bool

        public init(_ height: CGFloat, muted: Bool = false) {
            self.height = height
            self.muted = muted
        }
    }

    public struct Metrics: Equatable, Sendable {
        /// From one bar to the next, and how much of that the bar fills.
        public var pitch: CGFloat = 3
        public var thickness: CGFloat = 2
        /// The shortest bar, so that silence still shows a line (0: nothing).
        public var least: CGFloat = 0
        /// Room above and below the loudest bar.
        public var margin: CGFloat = 0
        /// The bars stretch to end with the piece; else each stands at its whole pitch.
        public var fills = true
        /// Each bar is a fill of its own, with exact edges. One path for all bars draws many rows faster, and SwiftUI
        /// smooths its upper and lower edges.
        public var isCrisp = false
        /// The corner radius of a plate behind each piece (nil: none).
        public var plate: CGFloat?

        public init() {}
    }

    let pieces: [Piece]
    let metrics: Metrics
    /// The part of the lane that is on screen (nil: all of it).
    let window: ClosedRange<CGFloat>?
    let color: Color
    let mutedColor: Color
    /// The level over a share of a piece: its index, then from and to in 0...1 of it.
    let level: (Int, Double, Double) -> Level
    @Environment(\.editorSkin) private var skin

    public init(_ pieces: [Piece], metrics: Metrics = Metrics(), window: ClosedRange<CGFloat>? = nil, color: Color,
                mutedColor: Color, level: @escaping (Int, Double, Double) -> Level) {
        self.pieces = pieces
        self.metrics = metrics
        self.window = window
        self.color = color
        self.mutedColor = mutedColor
        self.level = level
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.waveformBars")
        Canvas { context, size in
            if skin.look == .cutout {
                for (index, piece) in pieces.enumerated() {
                    let hill = Self.hill(piece, index: index, height: size.height, window: window, level: level)
                    context.fill(Path(hill.sounding), with: .color(color))
                    context.fill(Path(hill.muted), with: .color(mutedColor))
                }
                return
            }
            if let radius = metrics.plate {
                for piece in pieces {
                    let plate = CGRect(x: piece.x, y: 0, width: piece.width, height: size.height)
                    context.fill(Path(roundedRect: plate, cornerRadius: radius), with: .color(skin.colors.lane.opacity(0.75)))
                }
            }
            if metrics.isCrisp {
                Self.bars(pieces, metrics: metrics, height: size.height, window: window, level: level) { bar, muted in
                    context.fill(Path(bar), with: .color(muted ? mutedColor : color))
                }
                return
            }
            let bars = Self.paths(pieces, metrics: metrics, height: size.height, window: window, level: level)
            context.fill(Path(bars.sounding), with: .color(color))
            context.fill(Path(bars.muted), with: .color(mutedColor))
        }
    }

    /// A piece as a landscape: its levels stand on the ground, smoothed over their neighbours, so that a loud part is a hill
    /// and not a fence. The parts that do not sound are a path of their own.
    public nonisolated static func hill(_ piece: Piece, index: Int, height: CGFloat, window: ClosedRange<CGFloat>? = nil,
                                        level: (Int, Double, Double) -> Level) -> (sounding: CGPath, muted: CGPath) {
        let sounding = CGMutablePath(), muted = CGMutablePath(), count = max(2, Int(piece.width / 5))
        let shown = shown(x: piece.x, width: piece.width, count: count, in: window)
        guard !shown.isEmpty else { return (sounding, muted) }
        let near = max(0, shown.lowerBound - 3)..<min(count, shown.upperBound + 3)
        let levels = near.map { level(index, Double($0) / Double(count), Double($0 + 1) / Double(count)) }
        let tops = levels.indices.map { at -> CGFloat in
            let around = levels[max(0, at - 2)...min(levels.count - 1, at + 2)]
            return max(3, around.map(\.height).reduce(0, +) / CGFloat(around.count) * height)
        }
        func x(_ at: Int) -> CGFloat { piece.x + (CGFloat(near.lowerBound + at) + 0.5) / CGFloat(count) * piece.width }
        var start = 0
        while start < levels.count {
            var end = start
            while end + 1 < levels.count, levels[end + 1].muted == levels[start].muted { end += 1 }
            let path = levels[start].muted ? muted : sounding
            let left = start == 0 ? (near.lowerBound == 0 ? piece.x : x(0)) : (x(start - 1) + x(start)) / 2
            let right = end == levels.count - 1 ? (near.upperBound == count ? piece.x + piece.width : x(end)) : (x(end) + x(end + 1)) / 2
            path.move(to: CGPoint(x: left, y: height))
            path.addLine(to: CGPoint(x: left, y: height - tops[start]))
            for at in start...end {
                let next = CGPoint(x: x(at), y: height - tops[at])
                guard at > start else {
                    path.addLine(to: next)
                    continue
                }
                let before = CGPoint(x: x(at - 1), y: height - tops[at - 1]), middle = (before.x + next.x) / 2
                path.addCurve(to: next, control1: CGPoint(x: middle, y: before.y), control2: CGPoint(x: middle, y: next.y))
            }
            path.addLine(to: CGPoint(x: right, y: height - tops[end]))
            path.addLine(to: CGPoint(x: right, y: height))
            path.closeSubpath()
            start = end + 1
        }
        return (sounding, muted)
    }

    /// The bars as two paths, for `body` and for an `NSView` that draws a lane itself.
    public nonisolated static func paths(_ pieces: [Piece], metrics: Metrics = Metrics(), height: CGFloat,
                                         window: ClosedRange<CGFloat>? = nil,
                                         level: (Int, Double, Double) -> Level) -> (sounding: CGPath, muted: CGPath) {
        let sounding = CGMutablePath(), muted = CGMutablePath()
        bars(pieces, metrics: metrics, height: height, window: window, level: level) { bar, isMuted in
            (isMuted ? muted : sounding).addRect(bar)
        }
        return (sounding, muted)
    }

    private nonisolated static func bars(_ pieces: [Piece], metrics: Metrics, height: CGFloat, window: ClosedRange<CGFloat>?,
                                         level: (Int, Double, Double) -> Level, draw: (CGRect, Bool) -> Void) {
        for (index, piece) in pieces.enumerated() {
            let count = max(1, Int(piece.width / metrics.pitch))
            // Only the bars on screen: a zoomed long recording would build a path of every bar of every row.
            for bar in shown(x: piece.x, width: piece.width, count: count, in: window) {
                let from = Double(bar) / Double(count), to = Double(bar + 1) / Double(count)
                let level = level(index, from, to)
                let tall = max(metrics.least, level.height * (height - 2 * metrics.margin))
                let x = metrics.fills ? piece.x + from * piece.width : piece.x + CGFloat(bar) * metrics.pitch
                draw(CGRect(x: x, y: (height - tall) / 2, width: metrics.thickness, height: tall), level.muted)
            }
        }
    }

    /// The bars of a piece `width` points wide that starts at `x`, cut into `count` bars, that fall inside `window`
    /// (nil: all of them).
    public nonisolated static func shown(x: CGFloat, width: CGFloat, count: Int, in window: ClosedRange<CGFloat>?) -> Range<Int> {
        guard let window, width > 0, count > 0 else { return 0..<max(0, count) }
        guard x + width >= window.lowerBound, x <= window.upperBound else { return 0..<0 }
        let lo = Int(((window.lowerBound - x) / width * CGFloat(count)).rounded(.down))
        let hi = Int(((window.upperBound - x) / width * CGFloat(count)).rounded(.up)) + 1
        return max(0, lo)..<min(count, max(max(0, lo), hi))
    }
}

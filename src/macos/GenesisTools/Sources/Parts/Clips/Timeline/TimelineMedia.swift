import AppKit

/// The picture and the sound of a clip's own movie, for the two rows under its effects. A person finds a moment by what
/// it looks like and by where it gets loud.
@MainActor
final class TimelineMedia {
    let strip = Filmstrip(span: "clips.filmstrip")
    let sound = Waveform(span: "clips.waveform")
    private(set) var movie: String?
    private(set) var seconds = 0.0

    func load(_ movie: String, seconds: Double) {
        guard movie != self.movie || abs(seconds - self.seconds) > 0.01 else { return }
        (self.movie, self.seconds) = (movie, seconds)
        (hill, isHillMade) = ([], false)
        let url = URL(fileURLWithPath: movie)
        // Closer than half a second no two pictures of a stream differ much.
        strip.load(video: url, durationUs: Int64(sec: seconds), count: min(120, max(24, Int(seconds * 2))))
        sound.load(video: url, buckets: min(6000, max(1200, Int(seconds * 40))))
    }

    /// The sound as a soft hill of 0...1, one value for each half second at most.
    private(set) var hill: [Double] = []
    private var isHillMade = false

    /// Made once for each load, when its sound is read.
    func prepareHill() {
        guard sound.loaded, !isHillMade else { return }
        isHillMade = true
        guard sound.hasAudio, sound.durationUs > 0 else { return hill = [] }
        let span = HubPerf.begin("clips.timeline.hill", "\(Int(seconds)) s")
        defer { span.end() }
        let count = min(160, max(24, Int(seconds * 2))), tracks = IndexSet(integersIn: 0..<sound.trackCount), whole = Double(sound.durationUs)
        hill = Hill.smooth((0..<count).map { index in
            Double(sound.peak(fromUs: Int64(Double(index) / Double(count) * whole), toUs: Int64(Double(index + 1) / Double(count) * whole), durationUs: sound.durationUs, tracks: tracks))
        }, 2)
    }

    /// Changes whenever there is more to draw.
    var version: Int { (movie?.hashValue ?? 0) &+ strip.tiles.count &+ (sound.loaded ? 100_000 : 0) }
}

/// The two rows as a view of their own: the pointer redraws the timeline many times a second, and sixty pictures and a
/// thousand bars have not changed by then.
final class TimelineMediaView: NSView {
    private var media: TimelineMedia?
    private var version = 0
    private var scale = ClipWindow(duration: 1)
    private var picture = CGRect.zero
    private var sound = CGRect.zero
    private var trim: ClosedRange<Double>?
    private var tint = ClipsReason.laugh
    private var cuts: [StripCut] = []
    private var hill: [Double] = []
    private var joins: [ClipsJoin] = []
    private var order: [String: Int] = [:]
    private var taken: TimelineState.Taken?
    private var hovered: String?
    private var pulled: Pull?

    /// A hand on one side of a cut: the seconds that come back (above 0) or go out.
    struct Pull: Equatable { let join: String; let isAfter: Bool; let by: Double }

    /// Half of the room between two pieces.
    private static let half: CGFloat = 5
    /// The sound lies in layers, so a playing clip moves one mask and draws nothing.
    private let rest = CAShapeLayer()
    private let played = CAShapeLayer()
    private let mask = CALayer()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layerContentsRedrawPolicy = .onSetNeedsDisplay
        clipsToBounds = true
        for layer in [rest, played, mask] { layer.actions = ["position": NSNull(), "bounds": NSNull(), "path": NSNull(), "fillColor": NSNull(), "hidden": NSNull()] }
        mask.backgroundColor = .black
        played.mask = mask
        layer?.addSublayer(rest)
        layer?.addSublayer(played)
    }

    @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

    override var isFlipped: Bool { true }
    /// Every click belongs to the timeline under it.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    func show(_ media: TimelineMedia?, scale: ClipWindow, picture: CGRect, sound: CGRect, trim: ClosedRange<Double>?, tint: ClipsReason, cuts: [StripCut], hill: [Double],
              joins: [ClipsJoin] = [], order: [String: Int] = [:], taken: TimelineState.Taken? = nil, hovered: String? = nil, pulled: Pull? = nil, playhead: Double) {
        isHidden = media == nil || picture.height <= 0
        mask.frame = CGRect(x: 0, y: 0, width: max(0, scale.x(playhead)), height: bounds.height)
        if tint != self.tint || cuts != self.cuts || hill != self.hill { (self.tint, self.cuts, self.hill, version) = (tint, cuts, hill, -1) }
        if joins != self.joins || order != self.order || taken != self.taken || hovered != self.hovered || pulled != self.pulled { (self.joins, self.order, self.taken, self.hovered, self.pulled, version) = (joins, order, taken, hovered, pulled, -1) }
        let next = media?.version ?? 0
        guard self.media !== media || version != next || self.scale != scale || self.picture != picture || self.sound != sound || self.trim != trim else { return }
        (self.media, version, self.scale, self.picture, self.sound, self.trim) = (media, next, scale, picture, sound, trim)
        needsDisplay = true
        placeHill()
    }

    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
        placeHill()
    }

    private func placeHill() {
        rest.isHidden = sound.height <= 0 || hill.count < 2
        played.isHidden = rest.isHidden
        guard !rest.isHidden, let media else { return }
        let left = scale.x(0), box = CGRect(x: left, y: sound.minY, width: scale.x(media.seconds) - left, height: sound.height)
        // The sound of what was taken out is not in the hill either.
        let values = scale.gaps.isEmpty ? hill : hill.indices.map { Hill.height(of: hill, at: scale.loose(left + box.width * CGFloat($0) / CGFloat(max(1, hill.count - 1))) / max(0.1, media.seconds)) }
        let path = Hill(values: values, floor: 0.16).path(in: box).cgPath
        effectiveAppearance.performAsCurrentDrawingAppearance {
            rest.fillColor = TimelineSkin.color(tint, .rest).cgColor
            played.fillColor = TimelineSkin.color(tint).cgColor
        }
        for layer in [rest, played] {
            layer.frame = bounds
            layer.path = path
        }
    }

    /// The clip between its cuts, and where each stretch stands.
    private func stretches(_ seconds: Double) -> [(from: Double, to: Double, frame: CGRect, piece: String?)] {
        let starts = [0] + joins.map(\.to), ends = joins.map(\.from) + [seconds], names = joins.first.map { [$0.before] + joins.map(\.after) }
        return zip(starts, ends).enumerated().compactMap { index, stretch in
            let left = scale.x(stretch.0) + (index == 0 ? 0 : Self.half), right = scale.x(stretch.1) - (index == joins.count ? 0 : Self.half)
            return right > left ? (stretch.0, stretch.1, CGRect(x: left, y: picture.minY, width: right - left, height: picture.height), names?[index]) : nil
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        RenderProbe.hit("clips.timelineMediaDraw")
        guard let context = NSGraphicsContext.current?.cgContext, let media, scale.width > 1 else { return }
        // The row is as long as the clip at this zoom, and only the part on screen is drawn.
        for stretch in stretches(media.seconds) where stretch.frame.maxX > 0 && stretch.frame.minX < scale.width {
            let frame = stretch.frame, corner = min(14, frame.width / 2), shape = CGPath(roundedRect: frame, cornerWidth: corner, cornerHeight: corner, transform: nil)
            context.addPath(shape)
            context.setFillColor(TimelineSkin.color(.field).cgColor)
            context.fillPath()
            context.saveGState()
            context.addPath(shape)
            context.clip()
            for place in pictures(media, from: stretch.from, to: stretch.to, size: frame.size, window: -frame.minX...max(-frame.minX, scale.width - frame.minX)) {
                let box = place.frame.offsetBy(dx: frame.minX, dy: picture.minY)
                context.saveGState()
                // The view counts from above, and a picture is drawn from below.
                context.translateBy(x: box.minX, y: box.maxY)
                context.scaleBy(x: 1, y: -1)
                context.draw(place.image, in: CGRect(origin: .zero, size: box.size))
                context.restoreGState()
            }
            context.restoreGState()
            guard let piece = stretch.piece, taken == .piece(piece) else { continue }
            context.addPath(CGPath(roundedRect: frame.insetBy(dx: 1.5, dy: 1.5), cornerWidth: max(0, corner - 1.5), cornerHeight: max(0, corner - 1.5), transform: nil))
            context.setStrokeColor(TimelineSkin.color(.text).cgColor)
            context.setLineWidth(3)
            context.strokePath()
        }
        dim(context, [picture, sound].filter { $0.height > 0 })
        for join in joins { draw(join, context) }
        for stretch in stretches(media.seconds) { if let place = stretch.piece.flatMap({ order[$0] }) { draw(place, in: stretch.frame, context) } }
    }

    /// The timeline has the pieces as the recording does. Where they play in another order, each one says its place.
    private func draw(_ place: Int, in frame: CGRect, _ context: CGContext) {
        let text = NSAttributedString(string: "\(place)", attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .bold), .foregroundColor: TimelineSkin.color(.window)])
        let size = text.size(), box = CGRect(x: frame.minX + 6, y: frame.minY + 6, width: max(18, size.width + 10), height: 18)
        guard box.maxX < frame.maxX - 2 else { return }
        context.addPath(CGPath(roundedRect: box, cornerWidth: 9, cornerHeight: 9, transform: nil))
        context.setFillColor(TimelineSkin.color(.text).cgColor)
        context.fillPath()
        text.draw(at: CGPoint(x: box.midX - size.width / 2, y: box.midY - size.height / 2))
    }

    /// The grip between two pieces. While a hand pulls one side, the seconds that go are pale and the ones that come back
    /// stand as a frame.
    private func draw(_ join: ClipsJoin, _ context: CGContext) {
        let x = scale.x(join.from), isStrong = hovered == join.id || taken == .join(join.id) || pulled?.join == join.id
        if let pulled, pulled.join == join.id, abs(pulled.by) > 0.01 {
            let width = scale.x(join.from) - scale.x(max(0, join.from - abs(pulled.by))), isBack = pulled.by > 0
            // The side that comes back grows over the cut, and the one that goes shrinks away from it.
            let left = isBack == pulled.isAfter ? x - width : x, row = CGRect(x: isBack ? left : pulled.isAfter ? x : x - width, y: picture.minY, width: width, height: picture.height)
            context.addPath(CGPath(roundedRect: row.insetBy(dx: 1, dy: 1), cornerWidth: min(8, max(0, width / 2 - 1)), cornerHeight: min(8, max(0, width / 2 - 1)), transform: nil))
            if isBack {
                context.setStrokeColor(TimelineSkin.color(.text).cgColor)
                context.setLineWidth(2)
                context.strokePath()
            } else {
                context.setFillColor(TimelineSkin.color(.window).withAlphaComponent(0.78).cgColor)
                context.fillPath()
            }
        }
        let height = min(30, picture.height * 0.5), grip = CGRect(x: x - 2, y: picture.midY - height / 2, width: 4, height: height)
        context.addPath(CGPath(roundedRect: grip, cornerWidth: 2, cornerHeight: 2, transform: nil))
        context.setFillColor(TimelineSkin.color(.text).withAlphaComponent(isStrong ? 1 : 0.45).cgColor)
        context.fillPath()
    }

    /// The pictures of one stretch: upright ones as the clip shows them, or the wide ones of the source while nobody knows
    /// what stands where.
    private func pictures(_ media: TimelineMedia, from: Double, to: Double, size: CGSize, window: ClosedRange<CGFloat>) -> [(image: CGImage, frame: CGRect)] {
        guard !cuts.isEmpty, !media.strip.tiles.isEmpty else {
            return media.strip.places(of: Int64(sec: from)..<Int64(sec: to), size: size, window: window).map { ($0.image, $0.frame) }
        }
        let width = max(12, (size.height * (cuts.first?.canvas ?? 9 / 16)).rounded())
        let first = max(0, Int(window.lowerBound / width)), last = min(Int((size.width / width).rounded(.up)), Int(window.upperBound / width) + 1)
        guard first < last else { return [] }
        return (first..<last).flatMap { index -> [(image: CGImage, frame: CGRect)] in
            let x = CGFloat(index) * width, second = from + Double(min(size.width, x + width / 2) / size.width) * (to - from), at = Int64(sec: second)
            // By its time: the strip can lack a tile, so a position in the list is not the slot.
            guard let tile = media.strip.tile(atSource: at), let cut = cuts.last(where: { $0.from <= second }) ?? cuts.first else { return [] }
            return cut.parts.compactMap { part in
                let whole = CGSize(width: tile.image.width, height: tile.image.height)
                let place = CGRect(x: x + part.place.minX * width, y: part.place.minY * size.height, width: part.place.width * width, height: part.place.height * size.height)
                let source = StripCut.filled(part.source, aspect: place.width / max(1, place.height), of: whole)
                return tile.image.cropping(to: source).map { ($0, place) }
            }
        }
    }

    /// The seconds that do not play are dark here as in the rows above.
    private func dim(_ context: CGContext, _ rows: [CGRect]) {
        guard let trim else { return }
        context.setFillColor(TimelineSkin.color(.window).withAlphaComponent(0.72).cgColor)
        let from = scale.x(trim.lowerBound), to = scale.x(trim.upperBound)
        for row in rows {
            if from > 0 { context.fill(CGRect(x: 0, y: row.minY, width: from, height: row.height)) }
            if to < scale.width { context.fill(CGRect(x: to, y: row.minY, width: scale.width - to, height: row.height)) }
        }
    }
}

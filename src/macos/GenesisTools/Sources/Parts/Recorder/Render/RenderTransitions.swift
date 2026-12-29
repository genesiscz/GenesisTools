import AVFoundation
import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation

// The transitions at the joins of two clips. A transition is data: the edit's `transitions` (EditProject) name a look
// for each join and hold its numbers (src/utils/recording-editor/transitions/), and this draws the numbers. It knows
// no look by name. EditRenderer calls it per frame, so the preview and every export draw the same.

/// A transition blends each side of a join with a still of the other side, so no duration changes: before the join
/// the outgoing clip plays on while the incoming clip's first frame comes in, after it the incoming clip plays while
/// the outgoing clip's last frame goes.
enum TransitionLook {
    struct Join: Equatable {
        var clip: String
        /// Output microseconds of the join.
        var atUs: Int64
        var transition: EditProject.Transition
        var shape: EditProject.TransitionShape
        /// The outgoing clip's last moment and the incoming clip's first, in source microseconds.
        var outgoingSourceUs: Int64
        var incomingSourceUs: Int64
        /// Half the transition, held inside half of each neighbouring clip.
        var halfUs: Int64
    }

    /// What one frame inside a transition draws.
    struct Mark {
        var shape: EditProject.TransitionShape
        /// 0 at the transition's start, 1 at its end; 0.5 is the join.
        var progress: Double
        /// True after the join: the live frame is the incoming clip's and the still is the outgoing clip's last.
        var incoming: Bool
        var otherSourceUs: Int64
        /// The redactions showing at the still's own source time.
        var otherRedactions: [EditProject.Redaction]
        /// The zoom at the still's own source time. The renderer crops the blended frame by the live side's zoom, so
        /// the still is reframed to show this view through that crop. Before 2026-11-08 the still took the live view:
        /// a zoom that ran into a crossfade jumped to the whole frame at the join, where the live side turns into the
        /// unzoomed incoming clip (v29 at 13.2 s).
        var otherView: ZoomCurve.View = .whole
        /// The canvas zoom and the cover crop's focus at the still's own source time. When either differs from the live
        /// side's, a crossfade blends two finished canvases (`needsOwnCanvas`), so the still does not take the live side's
        /// canvas zoom or cover crop and jump at the join.
        var otherCanvasView: ZoomCurve.View = .whole
        var otherCoverFocus = CGPoint(x: 0.5, y: 0.5)
        /// The camera path's point at the still's own source time; nil without a path.
        var otherKept: CGPoint?

        /// True when the finished canvases blend instead of the source pictures. A side that moves or turns, and a way
        /// through a colour, take the whole canvas: on the source picture a shift would run inside the zoom and cover
        /// crop. A plain dissolve takes it when the sides differ in canvas zoom or cover crop. A scale, a blur and a
        /// wipe keep blending the pictures, so they never scale the background.
        func needsOwnCanvas(liveCanvasView: ZoomCurve.View, liveCoverFocus: CGPoint, cover: Bool, liveKept: CGPoint? = nil) -> Bool {
            if shape.through != nil || TransitionLook.moves(shape.out) || TransitionLook.moves(shape.`in`) { return true }
            guard TransitionLook.onlyFades(shape.out), TransitionLook.onlyFades(shape.`in`) else { return false }
            return otherCanvasView != liveCanvasView || (cover && otherCoverFocus != liveCoverFocus) || otherKept != liveKept
        }
    }

    static func moves(_ side: EditProject.TransitionSide) -> Bool {
        side.shiftX != nil || side.shiftY != nil || side.turn != nil
    }

    static func onlyFades(_ side: EditProject.TransitionSide) -> Bool {
        side.scale == nil && side.blur == nil && side.wipe == nil && !moves(side)
    }

    /// Every join with a transition: the start of a clip whose source does not continue the clip before it (a split
    /// alone joins nothing), or that has its own entry (parts of a joined movie), as `transitionJoins` in fx.ts.
    static func joins(in project: EditProject) -> [Join] {
        guard let settings = project.transitions else { return [] }
        var joins: [Join] = []
        var at: Int64 = 0
        var previous: EditProject.Clip?
        for clip in project.clips where clip.sourceDurationUs > 0 {
            if let previous, previous.toUs != clip.fromUs || settings.joins?[clip.id] != nil {
                let transition = settings.joins?[clip.id] ?? settings.default
                let half = min(Int64(transition.ms) * 500, previous.outputDurationUs / 2, clip.outputDurationUs / 2)
                if let shape = settings.shape(of: transition), shape.ms > 0, half > 0 {
                    joins.append(Join(clip: clip.id, atUs: at, transition: transition, shape: shape,
                                      outgoingSourceUs: max(previous.fromUs, previous.toUs - 1), incomingSourceUs: clip.fromUs, halfUs: half))
                }
            }
            at += clip.outputDurationUs
            previous = clip
        }
        return joins
    }

    /// `drawn` is the hidden parts as the renderer draws them (RedactionEdges.effective): R7 5, a part that ends just
    /// before the cut or starts just after the incoming clip's start is drawn up to the cut, so it must cover the still of
    /// that side on a blended frame too. Absent, the project's own parts.
    static func mark(atOutputUs us: Int64, project: EditProject, track: CursorTrack?,
                     drawn: [EditProject.Redaction]? = nil) -> Mark? {
        guard let join = joins(in: project).first(where: { us >= $0.atUs - $0.halfUs && us < $0.atUs + $0.halfUs }) else { return nil }
        let progress = Double(us - (join.atUs - join.halfUs)) / Double(2 * join.halfUs)
        let incoming = us >= join.atUs
        let other = incoming ? join.outgoingSourceUs : join.incomingSourceUs
        let redactions = (drawn ?? project.redactions ?? []).filter { other >= $0.startUs && other < $0.endUs }
            .map { ZoomState.placed($0, atSourceUs: other, track: track, pointer: CursorTrack.Pointer(project)) }
        let otherView = ZoomCurve.view(atSource: other, project: project, cursor: track)
        return Mark(shape: join.shape, progress: min(1, max(0, progress)), incoming: incoming, otherSourceUs: other,
                    otherRedactions: redactions, otherView: otherView,
                    otherCanvasView: ZoomCurve.canvasView(atSource: other, project: project),
                    otherCoverFocus: ZoomState.coverFocus(atSourceUs: other, project: project, track: track, view: otherView),
                    otherKept: FocusTrack.kept(atSourceUs: other, project: project, view: otherView))
    }

    static func smooth(_ t: Double) -> Double { t * t * (3 - 2 * t) }

    /// The live frame and the still of the other side, blended by `mark`; both are the source picture.
    /// One transition frame: the live picture hidden by its own parts and the still hidden by the parts at its own
    /// source time, each before the blend. Round 3 (2026-11-08): the live side's parts were laid over the BLENDED frame,
    /// so the zoom transition's grown live picture showed the edges of a hidden block around its part, and the still's
    /// own picture under the live side's parts was hidden too. Spotlights are not hiding parts and stay for the caller.
    /// `decorateLive` draws the live side's own overlays (spotlights, shapes, click rings) on its hidden picture before
    /// the blend, so they scale, wipe and blur with that picture.
    static func compose(live: CIImage, liveRedactions: [EditProject.Redaction], still: CIImage, mark: Mark,
                        liveView: ZoomCurve.View = .whole, decorateLive: (CIImage) -> CIImage = { $0 }) -> CIImage {
        let extent = live.extent
        let framed = reframe(hidden(mark.otherRedactions, on: still, extent: extent), from: mark.otherView, to: liveView, extent: extent)
        return blend(live: decorateLive(hidden(liveRedactions, on: live, extent: extent)).cropped(to: extent), still: framed, mark: mark)
    }

    /// `picture` with the hiding parts of `parts` drawn (spotlights are left to the caller).
    static func hidden(_ parts: [EditProject.Redaction], on picture: CIImage, extent: CGRect) -> CIImage {
        let hiding = parts.filter { $0.style != .spotlight }
        let covered = Looks.redact(hiding, on: picture).cropped(to: extent)
        return RedactionTrack.leaveVisible(hiding, original: picture, on: covered).cropped(to: extent)
    }

    /// The still moved so that the live side's zoom crop shows it as its own zoom `from` would: each side of the
    /// transition keeps its own view through the whole blend.
    static func reframe(_ still: CIImage, from own: ZoomCurve.View, to live: ZoomCurve.View, extent: CGRect) -> CIImage {
        guard own != live else { return still }
        // The map from a view's crop (Core Image counts y from the bottom) onto the whole extent.
        let fill = { (view: ZoomCurve.View) -> CGAffineTransform in
            let rect = view.rect
            let crop = CGRect(x: extent.minX + rect.minX * extent.width, y: extent.minY + (1 - rect.maxY) * extent.height,
                              width: rect.width * extent.width, height: rect.height * extent.height)
            return CGAffineTransform(translationX: -crop.minX, y: -crop.minY)
                .concatenating(CGAffineTransform(scaleX: extent.width / crop.width, y: extent.height / crop.height))
                .concatenating(CGAffineTransform(translationX: extent.minX, y: extent.minY))
        }
        return still.clampedToExtent().transformed(by: fill(own).concatenating(fill(live).inverted())).cropped(to: extent)
    }

    // MARK: The numbers (the twin of transition-sides.ts; transitions.cases.json holds both to one answer)

    /// What one side of a transition is at one moment, in shares of the picture.
    struct Values: Equatable {
        var opacity = 1.0
        var scale = 1.0
        var blur = 0.0
        var shiftX = 0.0
        var shiftY = 0.0
        var turn = 0.0
        /// Where the soft edge of a wipe is, as a share of the way across; nil without a wipe.
        var wipe: Double?
    }

    static func eased(_ t: Double, _ ease: String) -> Double {
        switch ease {
        case "linear": t
        case "snap": t < 0.5 ? 16 * pow(t, 5) : 1 - pow(-2 * t + 2, 5) / 2
        default: smooth(t)
        }
    }

    /// What each number of a side can be; SIDE_LIMITS in transitions/types.ts.
    private enum Limits {
        static let opacity = 0.0...1.0
        static let scale = 0.05...4.0
        static let blur = 0.0...0.3
        static let shift = -2.0...2.0
        static let turn = -180.0...180.0
    }

    private static func value(_ range: [Double]?, _ t: Double, _ share: Double, missing: Double, in limits: ClosedRange<Double>) -> Double {
        guard let range, range.count >= 2 else { return missing }
        let from = range[0], to = range[range.count - 1]
        let line = from + (to - from) * share
        guard range.count == 3 else { return line }
        // The bell can swing past what the number can be: a blur that only rises late would first fall below zero.
        return min(limits.upperBound, max(limits.lowerBound, line + (range[1] - (from + to) / 2) * sin(.pi * t)))
    }

    private static func values(of side: EditProject.TransitionSide, at t: Double, ease: String) -> Values {
        let share = eased(t, ease)
        return Values(opacity: value(side.opacity, t, share, missing: 1, in: Limits.opacity),
                      scale: value(side.scale, t, share, missing: 1, in: Limits.scale),
                      blur: value(side.blur, t, share, missing: 0, in: Limits.blur),
                      shiftX: value(side.shiftX, t, share, missing: 0, in: Limits.shift),
                      shiftY: value(side.shiftY, t, share, missing: 0, in: Limits.shift),
                      turn: value(side.turn, t, share, missing: 0, in: Limits.turn),
                      wipe: side.wipe.map { share * (1 + 2 * $0.soft) - $0.soft })
    }

    /// Both sides at `progress` (0 to 1). With `through` the leaving side runs over the part before the hold and the
    /// coming side over the part after it.
    static func values(_ shape: EditProject.TransitionShape, at progress: Double) -> (out: Values, in: Values) {
        let p = min(1, max(0, progress))
        guard let through = shape.through else {
            return (values(of: shape.out, at: p, ease: shape.ease), values(of: shape.`in`, at: p, ease: shape.ease))
        }
        // At most four fifths, as MAX_HOLD_SHARE in transitions/types.ts says.
        let hold = min(0.8, Double(through.holdMs) / Double(max(1, shape.ms)))
        let half = (1 - hold) / 2
        let clamped = { (t: Double) in min(1, max(0, t)) }
        return (values(of: shape.out, at: clamped(p / half), ease: shape.ease),
                values(of: shape.`in`, at: clamped((p - (1 - half)) / half), ease: shape.ease))
    }

    // MARK: The drawing

    /// How one side of a transition is drawn: its scale and turn about the picture's centre, its shift and blur (a
    /// sigma) in pixels, Core Image's y up. `blend` and the live side's overlays (shapes, click rings, the cursor) read
    /// it, so the overlays move with their own picture instead of sitting still over the blended frame.
    struct Side: Equatable {
        var scale: Double = 1
        var turn: Double = 0
        var shiftX: Double = 0
        var shiftY: Double = 0
        var blur: Double = 0
        /// The direction a moving side smears along (radians); nil blurs in every direction.
        var motion: Double?
        /// Below 1 only on a way through a colour, where an overlay goes with its picture.
        var opacity: Double = 1
    }

    private static func isOutgoing(live: Bool, _ mark: Mark) -> Bool { live != mark.incoming }

    /// The live side (the frame playing) or the other side (the still) of `mark`.
    static func side(_ mark: Mark, live: Bool, extent: CGRect) -> Side {
        let outgoing = isOutgoing(live: live, mark)
        let both = values(mark.shape, at: mark.progress)
        return drawn(outgoing ? both.out : both.`in`, of: outgoing ? mark.shape.out : mark.shape.`in`,
                     through: mark.shape.through != nil, extent: extent)
    }

    private static func drawn(_ values: Values, of side: EditProject.TransitionSide, through: Bool, extent: CGRect) -> Side {
        var scale = values.scale
        let turn = -values.turn * .pi / 180
        if turn != 0 {
            // A turned picture grows until its corners cover the frame's.
            let aspect = max(extent.width / extent.height, extent.height / extent.width)
            scale = max(scale, abs(cos(turn)) + aspect * abs(sin(turn)))
        }
        let span = { (range: [Double]?) in (range?.last ?? 0) - (range?.first ?? 0) }
        let dx = span(side.shiftX) * extent.width, dy = -span(side.shiftY) * extent.height
        // Whole pixels, so two sides that lie side by side leave no seam between them.
        return Side(scale: scale, turn: turn, shiftX: (values.shiftX * extent.width).rounded(),
                    shiftY: -(values.shiftY * extent.height).rounded(), blur: values.blur * extent.height,
                    motion: dx == 0 && dy == 0 ? nil : atan2(dy, dx), opacity: through ? values.opacity : 1)
    }

    private static func centred(_ extent: CGRect, scale: Double, turn: Double) -> CGAffineTransform {
        CGAffineTransform(translationX: -extent.midX, y: -extent.midY)
            .concatenating(CGAffineTransform(scaleX: scale, y: scale))
            .concatenating(CGAffineTransform(rotationAngle: turn))
            .concatenating(CGAffineTransform(translationX: extent.midX, y: extent.midY))
    }

    private static func blurred(_ image: CIImage, _ sigma: Double, along motion: Double?) -> CIImage {
        guard let motion else { return image.applyingGaussianBlur(sigma: sigma) }
        let filter = CIFilter.motionBlur()
        filter.inputImage = image
        filter.radius = Float(sigma)
        filter.angle = Float(motion)
        return filter.outputImage ?? image
    }

    private static func faded(_ image: CIImage, _ opacity: Double) -> CIImage {
        guard opacity < 0.999 else { return image }
        return image.applyingFilter("CIColorMatrix", parameters: ["inputAVector": CIVector(x: 0, y: 0, z: 0, w: max(0, opacity))])
    }

    /// An overlay layer (transparent around what it draws) given its side's place and blur.
    static func applySide(_ side: Side, toLayer layer: CIImage, extent: CGRect) -> CIImage {
        var image = layer
        if side.scale > 1.0001 || side.scale < 0.9999 || side.turn != 0 {
            image = image.transformed(by: centred(extent, scale: side.scale, turn: side.turn))
        }
        if side.shiftX != 0 || side.shiftY != 0 {
            image = image.cropped(to: extent).transformed(by: CGAffineTransform(translationX: side.shiftX, y: side.shiftY))
        }
        if side.blur > 0.5 {
            image = blurred(image, side.blur, along: side.motion)
        }
        return faded(image.cropped(to: extent), side.opacity)
    }

    /// One whole side, opaque where the frame's picture lies: scaled and turned (clamped, so no edge shows), then moved.
    private static func placed(_ picture: CIImage, _ side: Side, blur: Double, extent: CGRect) -> CIImage {
        var image = picture
        if side.scale > 1.0001 || side.turn != 0 {
            image = image.clampedToExtent().transformed(by: centred(extent, scale: side.scale, turn: side.turn)).cropped(to: extent)
        } else if side.scale < 0.9999 {
            image = image.transformed(by: centred(extent, scale: side.scale, turn: 0)).cropped(to: extent)
        }
        if blur > 0.5 {
            image = blurred(image.clampedToExtent(), blur, along: side.motion).cropped(to: extent)
        }
        if side.shiftX != 0 || side.shiftY != 0 {
            image = image.transformed(by: CGAffineTransform(translationX: side.shiftX, y: side.shiftY)).cropped(to: extent)
        }
        return image
    }

    /// The part of the picture a wipe shows at `at` (share of the way from `edge`): `shows` is the colour behind the
    /// edge, `hides` ahead of it.
    private static func wiped(_ image: CIImage, _ wipe: EditProject.TransitionSide.Wipe, at: Double, comes: Bool, extent: CGRect) -> CIImage {
        let vertical = wipe.edge == "top" || wipe.edge == "bottom"
        let length = vertical ? extent.height : extent.width
        // Core Image's y goes up, so "top" counts down from the upper edge.
        let fromFar = wipe.edge == "right" || wipe.edge == "top"
        let low = vertical ? extent.minY : extent.minX
        let edge = fromFar ? low + length - at * length : low + at * length
        let soft = max(1, length * wipe.soft)
        let toward: CGFloat = fromFar ? -1 : 1
        let point = { (value: CGFloat) in vertical ? CGPoint(x: 0, y: value) : CGPoint(x: value, y: 0) }
        let gradient = CIFilter.linearGradient()
        gradient.point0 = point(edge - toward * soft / 2)
        gradient.point1 = point(edge + toward * soft / 2)
        gradient.color0 = comes ? .white : .clear
        gradient.color1 = comes ? .clear : .white
        let mask = (gradient.outputImage ?? CIImage(color: .white)).cropped(to: extent)
        return image.applyingFilter("CIBlendWithAlphaMask", parameters: [kCIInputBackgroundImageKey: CIImage.empty(), kCIInputMaskImageKey: mask])
            .cropped(to: extent)
    }

    /// The soft shadow the coming side casts on the slower one it slides over.
    private static func shadow(under side: Side, opacity: Double, extent: CGRect) -> CIImage? {
        let across = abs(side.shiftX) > abs(side.shiftY)
        let shift = across ? side.shiftX : side.shiftY
        guard shift != 0 else { return nil }
        let length = across ? extent.width : extent.height
        // The coming side's leading edge is on the far side of where it moves to.
        let edge = (across ? extent.minX : extent.minY) + shift + (shift < 0 ? length : 0)
        let reach = (shift > 0 ? 1.0 : -1.0) * length * 0.035
        let point = { (value: CGFloat) in across ? CGPoint(x: value, y: 0) : CGPoint(x: 0, y: value) }
        let gradient = CIFilter.linearGradient()
        gradient.point0 = point(edge)
        gradient.point1 = point(edge - reach)
        gradient.color0 = CIColor(red: 0, green: 0, blue: 0, alpha: 0.45 * opacity)
        gradient.color1 = CIColor(red: 0, green: 0, blue: 0, alpha: 0)
        let band = across
            ? CGRect(x: min(edge, edge - reach), y: extent.minY, width: abs(reach), height: extent.height)
            : CGRect(x: extent.minX, y: min(edge, edge - reach), width: extent.width, height: abs(reach))
        return gradient.outputImage?.cropped(to: band.intersection(extent))
    }

    static func blend(live: CIImage, still: CIImage, mark: Mark) -> CIImage {
        let extent = live.extent
        let shape = mark.shape
        let outgoing = mark.incoming ? still : live
        let incoming = mark.incoming ? live : still
        let now = values(shape, at: mark.progress)
        let through = shape.through != nil
        let outSide = drawn(now.out, of: shape.out, through: through, extent: extent)
        let inSide = drawn(now.`in`, of: shape.`in`, through: through, extent: extent)
        // Sides that blur alike are blurred once, after they lie together: a smear then runs across their seam too.
        let shared = abs(outSide.blur - inSide.blur) < 0.5 && outSide.motion == inSide.motion
        let ground = CIImage(color: shape.through.map { Looks.color($0.color) } ?? .black).cropped(to: extent)

        var leaving = placed(outgoing, outSide, blur: shared ? 0 : outSide.blur, extent: extent)
        if let wipe = shape.out.wipe, let at = now.out.wipe {
            leaving = wiped(leaving, wipe, at: at, comes: false, extent: extent)
        }
        var result = faded(leaving, now.out.opacity).composited(over: ground)

        if now.`in`.opacity > 0.001 {
            var coming = placed(incoming, inSide, blur: shared ? 0 : inSide.blur, extent: extent)
            if let wipe = shape.`in`.wipe, let at = now.`in`.wipe {
                coming = wiped(coming, wipe, at: at, comes: true, extent: extent)
            }
            // A side that slides over a slower one casts a shadow on it.
            let span = { (range: [Double]?) in abs((range?.last ?? 0) - (range?.first ?? 0)) }
            let overlaps = span(shape.`in`.shiftX) != span(shape.out.shiftX) || span(shape.`in`.shiftY) != span(shape.out.shiftY)
            if overlaps, let cast = shadow(under: inSide, opacity: now.`in`.opacity, extent: extent) {
                result = cast.composited(over: result)
            }
            result = faded(coming, now.`in`.opacity).composited(over: result)
        }

        if shared, outSide.blur > 0.5 {
            result = blurred(result.clampedToExtent(), outSide.blur, along: outSide.motion)
        }
        return result.cropped(to: extent)
    }
}

/// The source pictures transitions blend with: one frame per source time, read once from the movie. Joins come in
/// time order and each reads two stills, so only the stills used last are kept, never one per join of the movie.
final class TransitionStills: @unchecked Sendable {
    static let kept = 4
    private let asset: AVAsset
    private var generator: AVAssetImageGenerator
    private let lock = NSLock()
    private var images = RecentCache<Int64, CIImage?>(limit: TransitionStills.kept)

    /// `maximumSize` (zero: the source's size) is the largest still the render can show, so a 5K source is not
    /// decoded at full size for a smaller output.
    init(asset: AVAsset, maximumSize: CGSize = .zero) {
        self.asset = asset
        generator = Self.generator(asset, maximumSize: maximumSize)
    }

    /// The size the stills are read at now (zero: the source's size).
    var maximumSize: CGSize {
        lock.lock()
        defer { lock.unlock() }
        return generator.maximumSize
    }

    private static func generator(_ asset: AVAsset, maximumSize: CGSize) -> AVAssetImageGenerator {
        let generator = AVAssetImageGenerator(asset: asset)
        // Upright, as the composition plays the live side (its track takes the movie's turn).
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = maximumSize
        // Exactly the frame on screen at the time, the one the clip itself shows there. Any tolerance lets the
        // generator answer with an earlier key frame: 0.25 s gave the incoming still from the CUT part before the clip
        // (40.29 s for 40.40 s, 65.32 s for 65.40 s on a phone recording), whose redactions are not the ones at the
        // clip's start, so an exported transition showed a phone number and an address (2026-11-07).
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        return generator
    }

    /// The frame at `us`, placed on `extent` (the size the video composition hands the filter); nil when the movie
    /// has none there, and the transition then draws as a hard cut. Waits at most 3 s for a first read.
    /// `maximumSize` (nil: as before) is the size the frame needs now: the preview keeps its composition when a zoom
    /// changes, so a larger zoom reads the stills again at the larger size instead of drawing small ones enlarged.
    func image(atSourceUs us: Int64, extent: CGRect, maximumSize: CGSize? = nil) -> CIImage? {
        lock.lock()
        if let maximumSize, maximumSize != generator.maximumSize {
            generator = Self.generator(asset, maximumSize: maximumSize)
            images = RecentCache(limit: Self.kept)
        }
        let generator = generator
        if let cached = images.value(for: us) {
            lock.unlock()
            return cached.map { fit($0, to: extent) }
        }
        lock.unlock()
        final class Box: @unchecked Sendable { var image: CGImage? }
        let box = Box()
        let done = DispatchSemaphore(value: 0)
        generator.generateCGImageAsynchronously(for: EditRenderer.us(us)) { image, _, error in
            box.image = image
            if let error { HubPerf.log("recorder.transition: no frame at \(us) µs: \(error.localizedDescription)") }
            done.signal()
        }
        if done.wait(timeout: .now() + 3) == .timedOut {
            HubPerf.log("recorder.transition: the frame at \(us) µs took over 3 s; this frame draws a hard cut")
            return nil
        }
        let image = box.image.map { CIImage(cgImage: $0) }
        lock.lock()
        // A read the size changed under belongs to the old size; it is drawn once and not kept.
        if generator === self.generator { images.set(image, for: us) }
        lock.unlock()
        return image.map { fit($0, to: extent) }
    }

    /// How many stills the cache holds now.
    var count: Int {
        lock.lock()
        defer { lock.unlock() }
        return images.count
    }

    /// The size of the still read at `us` (nil: none kept), for the tests.
    func readSize(atSourceUs us: Int64) -> CGSize? {
        lock.lock()
        defer { lock.unlock() }
        return images.peek(us).flatMap { $0 }.map(\.extent.size)
    }

    /// The largest still a frame can show: the output picture times the largest zoom of the edit, and never more than
    /// the source. The lens is no term: it draws on the finished picture, after the zoom and the output scale.
    static func maximumSize(source: CGSize, picture: CGSize, zoomScale: Double) -> CGSize {
        let enlarge = max(1, zoomScale)
        return CGSize(width: min(source.width, (picture.width * enlarge).rounded(.up)),
                      height: min(source.height, (picture.height * enlarge).rounded(.up)))
    }

    private func fit(_ image: CIImage, to extent: CGRect) -> CIImage {
        let source = image.extent
        guard source.width > 0, source.height > 0 else { return image }
        return image
            .transformed(by: CGAffineTransform(translationX: -source.minX, y: -source.minY))
            .transformed(by: CGAffineTransform(scaleX: extent.width / source.width, y: extent.height / source.height))
            .transformed(by: CGAffineTransform(translationX: extent.minX, y: extent.minY))
    }
}


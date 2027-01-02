import AppKit
import AVFoundation
import CoreImage
import Foundation

/// What the zoom filter reads for each frame. The window changes it when a zoom changes, and the next frame drawn
/// shows it, so dragging a zoom's focus never rebuilds the player item. One lock, held only to copy a value.
final class ZoomState: @unchecked Sendable {
    private let lock = NSLock()
    private var project: EditProject
    private var layerOrder: [EditProject.LayerRef]
    private var cursor: CursorTrack?
    private var captions: CaptionTrack?
    /// One frame of the movie the renderer last made (`render` sets it), so the motion blur covers one exported frame.
    private var frameUs = EditRenderer.defaultFrameUs
    /// The keys overlay's plates, one per shortcut label and size.
    let keyPlates = TextPlates()
    private var recordedOnly = false
    /// The editor holds this while he compares: frames are drawn without any colour. An export makes its own state.
    var showsAsRecorded: Bool {
        get { lock.withLock { recordedOnly } }
        set { lock.withLock { recordedOnly = newValue } }
    }
    /// The bitmaps of the texts and captions with a look.
    let cardInk = TextCardInk()

    init(project: EditProject, cursor: CursorTrack?) {
        self.project = project
        layerOrder = project.layerOrder()
        self.cursor = cursor
        captions = CaptionTrack.load(video: project.source.video)
        // R4 10 progress bar: the chapters the recording marked (the edit's own come with each project).
        recordedMarkers = EditorModel.readMarkers(video: project.source.video)
        refreshRedactions(project, frames: nil)
    }

    // R4 10 progress bar
    private let recordedMarkers: [(us: Int64, label: String)]

    func update(_ project: EditProject) {
        lock.lock()
        if self.project.layers != project.layers || (self.project.camera == nil) != (project.camera == nil) {
            layerOrder = project.layerOrder()
        }
        self.project = project
        let frames = sourceFrames
        lock.unlock()
        refreshRedactions(project, frames: frames)
    }

    // R5 5 redaction edges
    private var sourceFrames: SourceFrames?
    /// The hidden parts as drawn (RedactionEdges), for the project and the frame times they were made from.
    private var drawnRedactions: (key: RedactionEdges.Key, frames: SourceFrames?, parts: [EditProject.Redaction])?

    /// One frame of the output at the rate `render` picked (`EditRenderer.exportFps`).
    func setFrameUs(_ us: Int64) {
        lock.lock()
        frameUs = max(1, us)
        lock.unlock()
    }

    /// The source movie's frame times, read by the renderer once it has the movie.
    func setSourceFrames(_ frames: SourceFrames?) {
        lock.lock()
        sourceFrames = frames
        let project = project
        lock.unlock()
        refreshRedactions(project, frames: frames)
    }

    private func refreshRedactions(_ project: EditProject, frames: SourceFrames?) {
        let parts = RedactionEdges.effective(project, frames: frames)
        lock.lock()
        drawnRedactions = (RedactionEdges.Key(project), frames, parts)
        lock.unlock()
    }

    /// The hidden parts as drawn for `project` (RedactionEdges).
    func redactions(for project: EditProject) -> [EditProject.Redaction] {
        lock.lock()
        let cached = drawnRedactions
        let frames = sourceFrames
        lock.unlock()
        // Parts worked out before the frame times arrived end too early, so they are not used once the times are known.
        if let cached, cached.key == RedactionEdges.Key(project), cached.frames === frames { return cached.parts }
        return RedactionEdges.effective(project, frames: frames)
    }

    /// The largest zoom of the edit as the window has it now (1: none), so the transition stills grow with a new zoom.
    var largestZoomScale: Double {
        lock.lock()
        defer { lock.unlock() }
        return max(1, project.zooms.map(\.scale).max() ?? 1)
    }

    /// Reads the transcript cache again (after a transcription); true when the movie now has captions.
    @discardableResult
    func reloadCaptions() -> Bool {
        let track = CaptionTrack.load(video: project.source.video)
        lock.lock()
        captions = track
        lock.unlock()
        return track != nil
    }

    /// The cached transcript's lines, for the timeline's marks lane.
    var captionLines: [CaptionTrack.Line] {
        lock.lock()
        defer { lock.unlock() }
        return captions?.lines ?? []
    }

    var hasCaptions: Bool {
        lock.lock()
        defer { lock.unlock() }
        return captions != nil
    }

    /// One caption to draw over the output.
    struct CaptionMark {
        var line: CaptionTrack.Line
        var track: CaptionTrack
        var settings: EditProject.Captions
        // R4 6 karaoke captions: the characters said so far and their colour; nil draws the line plain.
        var highlight: (characters: Int, color: NSColor)?
        /// A look of the edit. Nil draws the line on a dark plate, as an edit from before looks were data asks.
        var look: TextLook?
    }

    /// The shortcut to draw over the output.
    struct KeyMark {
        var label: String
        var opacity: Double
        var settings: EditProject.Keys
    }


    /// Everything one frame draws: the zoom, the clicks animating at its source time, and the frame style.
    struct FrameLook {
        var view: ZoomCurve.View
        var marks: [Looks.ClickMark]
        var clicks: EditProject.Clicks?
        var cursor: Looks.CursorMark?
        /// Where a `cover` crop centres, 0...1 of the picture after the zoom.
        var coverFocus: CGPoint
        /// The camera path's point in the zoomed picture (FocusTrack); nil without a path.
        var kept: CGPoint?
        var frame: EditProject.Frame?
        var caption: CaptionMark?
        var key: KeyMark?
        /// The redactions active at the frame's source time.
        var redactions: [EditProject.Redaction] = []
        /// The texts showing at the frame's source time, each with its fade and how long it has played (its `animate`).
        var texts: [ShownText] = []
        /// How far each spotlight's dim has faded in (0...1), by its id: each comes and goes over its own `fadeMs`, where a
        /// hiding style never fades.
        var spotlightFades: [String: Double] = [:]
        /// The furthest any spotlight has faded in (1 without one).
        var spotlightFade: Double { spotlightFades.values.max() ?? 1 }
        /// The shapes showing at the frame's source time: how far each has drawn itself on (0...1) and its fade.
        var shapes: [(shape: EditProject.Shape, drawn: Double, opacity: Double)] = []
        /// The zoom one output frame earlier, for the motion blur; nil at the start and across a cut.
        var previousView: ZoomCurve.View?
        /// The canvas zoom's view one output frame earlier, for the motion blur; nil at the start and across a cut.
        var previousCanvasView: ZoomCurve.View?
        var motionBlur = 0.0
        // R4 overlays (fx-overlay): the frame's times, for the texts' animations and the progress bar.
        var sourceUs: Int64 = 0
        /// How fast the part plays that this frame is in.
        var speed = 1.0
        var layers: [EditProject.LayerRef] = []
        /// How much of the clip that plays is over, and how long it plays.
        var clip: (share: Double, seconds: Double)?
        var camera: EditProject.Camera?
        var outUs: Int64 = 0
        // R4 10 progress bar
        var progress: ProgressMark?
        // Round 4 fx-render (RenderFx.swift).
        /// The transition this frame sits in; nil outside one.
        var transition: TransitionLook.Mark?
        var lenses: [LensLook.Mark] = []
        var tilt: TiltLook.Pose?
        /// The colour of the source picture, and of the still that a transition blends with (Grade.swift).
        var grade: GradeValues?
        var otherGrade: GradeValues?
        // fx B (round 4)
        /// The speed of the part playing, when the speed badge is on and it plays at 1.5x or faster.
        var speedBadge: SpeedBadge.Mark?
        // R5 4 canvas zoom
        /// The whole framed canvas's zoom; `.whole` without a canvas zoom.
        var canvasView = ZoomCurve.View.whole
    }

    /// Every frame the renderer drew; the editor compares it with the frames a playback should have shown.
    private var drawn = 0

    var framesDrawn: Int {
        lock.lock()
        defer { lock.unlock() }
        return drawn
    }

    func look(atOutput outUs: Int64) -> FrameLook {
        lock.lock()
        let project = project
        let cursor = cursor
        let captions = captions
        let layers = layerOrder
        let frameUs = frameUs
        let asRecorded = recordedOnly
        drawn += 1
        lock.unlock()
        let sourceUs = TimelineMap.sourceTime(atOutput: outUs, in: project)
        let clock = CursorTrack.PlayedClock(placed: TimelineMap.placed(project), outUs: outUs)
        var marks: [Looks.ClickMark] = []
        if let clicks = project.clicks, clicks.highlight, let cursor {
            marks = Looks.marks(atSourceMs: Double(sourceUs) / 1000, clicks: cursor.clicks, durationMs: clicks.durationMs, project: project)
        }
        let view = ZoomCurve.view(atSource: sourceUs, project: project, cursor: cursor)
        let drawn = redactions(for: project)
        let pointer = CursorTrack.Pointer(project)
        let motionBlur = (project.motion ?? .init()).blur
        var previousView: ZoomCurve.View?
        var previousCanvasView: ZoomCurve.View?
        if motionBlur > 0, outUs >= frameUs, !project.zooms.isEmpty {
            let previousUs = TimelineMap.sourceTime(atOutput: outUs - frameUs, in: project)
            // A cut jumps in source time; the frame after it has no move to smear.
            if sourceUs > previousUs, sourceUs - previousUs <= frameUs * 17 {
                previousView = ZoomCurve.view(atSource: previousUs, project: project, cursor: cursor)
                previousCanvasView = ZoomCurve.canvasView(atSource: previousUs, project: project)
            }
        }
        var look = FrameLook(view: view,
                         marks: marks, clicks: project.clicks,
                         cursor: Self.cursorMark(atSourceUs: sourceUs, track: cursor, settings: project.cursor ?? .init(),
                                                 videoWidth: Double(project.source.width), smooth: project.cursorSmooth,
                                                 aspect: Double(project.source.height) / Double(max(1, project.source.width)),
                                                 clock: clock),
                         coverFocus: Self.coverFocus(atSourceUs: sourceUs, project: project, track: cursor, view: view),
                         frame: project.frame,
                         caption: project.captions.flatMap { settings in
                             guard settings.show, let captions, let raw = captions.line(atSourceUs: sourceUs) else { return nil }
                             // A fix with no words hides the line.
                             guard let line = project.transcript.map({ $0.apply(raw) }) ?? raw else { return nil }
                             let look = project.captionsLook.flatMap { project.looks?[$0] }
                             // The karaoke of an edit from before looks were data keeps its own drawing, to the pixel.
                             guard let style = project.captionsStyle, look == nil || look?.isOldKaraoke == true else {
                                 return CaptionMark(line: line, track: captions, settings: settings, look: look)
                             }
                             let said = (Karaoke.spokenCharacters(line: line, atSourceUs: sourceUs), NSColor(ciColor: Looks.color(style.color)))
                             return CaptionMark(line: line, track: captions, settings: settings, highlight: said)
                         },
                         key: project.keys.flatMap { settings in
                             guard settings.show, let shown = cursor?.key(atMs: Double(sourceUs) / 1000, durationMs: settings.durationMs, clock: clock) else { return nil }
                             return KeyMark(label: shown.label, opacity: shown.opacity, settings: settings)
                         },
                         redactions: drawn.filter { sourceUs >= $0.startUs && sourceUs < $0.endUs }
                             .map { Self.placed($0, atSourceUs: sourceUs, track: cursor, pointer: pointer) },
                         texts: Self.texts(atSourceUs: sourceUs, project: project))
        look.kept = FocusTrack.kept(atSourceUs: sourceUs, project: project, view: view)
        look.previousView = previousView
        look.previousCanvasView = previousCanvasView
        look.motionBlur = motionBlur
        // R4 overlays (fx-overlay)
        look.sourceUs = sourceUs
        look.speed = Self.speed(atSourceUs: sourceUs, placed: TimelineMap.placed(project))
        let playing = TimelineMap.clip(atOutput: outUs, in: project)
        look.layers = EditProject.layers(layers, inClip: playing?.clip.id)
        look.clip = playing.map { (min(1, Double(outUs - $0.outStartUs) / Double(max(1, $0.clip.outputDurationUs))), Double($0.clip.outputDurationUs) / 1_000_000) }
        look.camera = project.camera
        look.outUs = outUs
        look.progress = project.progress.flatMap { ProgressMark.at(outUs: outUs, project: project, recorded: recordedMarkers, settings: $0) }
        look.shapes = Self.shapes(atSourceUs: sourceUs, project: project)
        look.speedBadge = SpeedBadge.badge(atOutput: outUs, project: project)
        for spot in look.redactions where spot.style == .spotlight {
            look.spotlightFades[spot.id] = Self.spotlightFade(spot, atSourceUs: sourceUs, project: project)
        }
        // Round 4 fx-render.
        look.transition = TransitionLook.mark(atOutputUs: outUs, project: project, track: cursor, drawn: drawn)
        look.lenses = LensLook.marks(atSourceUs: sourceUs, project: project, track: cursor)
        look.tilt = project.tilt.flatMap { TiltLook.pose(atOutputUs: outUs, lengthUs: project.outputDurationUs, tilt: $0) }
        if !asRecorded {
            look.grade = project.grade?.values(atSourceUs: sourceUs)
            look.otherGrade = look.transition.flatMap { project.grade?.values(atSourceUs: $0.otherSourceUs) }
        }
        // R5 4 canvas zoom
        look.canvasView = ZoomCurve.canvasView(atSource: sourceUs, project: project)
        return look
    }

    /// The shapes showing at a source time: each draws itself on over 0.3 s (or fades in over 0.2 s, or is there at
    /// once, by its `appear`) and fades out over 0.2 s, of the time it plays (TimelineMap.Shown).
    static func shapes(atSourceUs us: Int64, project: EditProject) -> [(shape: EditProject.Shape, drawn: Double, opacity: Double)] {
        let placed = TimelineMap.placed(project)
        guard let outUs = TimelineMap.outputTime(ofSource: us, placed: placed) else { return [] }
        return (project.shapes ?? []).compactMap { shape in
            guard us >= shape.startUs, us < shape.endUs,
                  let shown = TimelineMap.shown(fromUs: shape.startUs, toUs: shape.endUs, placed: placed) else { return nil }
            let length = Double(shown.playedUs)
            let into = Double(outUs - shown.startOut)
            let out = min(1, Double(shown.endOut - outUs) / min(200_000, length / 3))
            let shape = MotionKeys.placed(shape, atSourceUs: us)
            switch shape.appear ?? .draw {
            case .draw:
                return (shape, max(0.02, min(1, into / min(300_000, length / 2))), max(0, out))
            case .fade:
                return (shape, 1, max(0, min(out, into / min(200_000, length / 3))))
            case .none:
                return (shape, 1, max(0, out))
            }
        }
    }

    // R5 5 redaction edges
    /// How far a spotlight's dim has come in (0...1): over its `fadeMs` (200 ms unless set, at most a third of the time
    /// it plays) after its first shown frame and before its last, in the movie as it plays; `fadeMs` 0 dims fully from
    /// its first frame to its last.
    static func spotlightFade(_ spot: EditProject.Redaction, atSourceUs us: Int64, project: EditProject) -> Double {
        let asked = Int64(max(0, spot.fadeMs ?? 200)) * 1000
        let placed = TimelineMap.placed(project)
        guard asked > 0, let outUs = TimelineMap.outputTime(ofSource: us, placed: placed),
              let shown = TimelineMap.shown(fromUs: spot.startUs, toUs: spot.endUs, placed: placed) else { return 1 }
        return shown.fade(atOutput: outUs, overUs: min(asked, max(1, shown.playedUs / 3)))
    }

    /// A redaction that follows the cursor, centred on the pointer the viewer sees (`CursorTrack.pointerPoint`) and kept
    /// inside the picture; any other one as it is.
    static func placed(_ redaction: EditProject.Redaction, atSourceUs us: Int64, track: CursorTrack?,
                       pointer: CursorTrack.Pointer) -> EditProject.Redaction {
        // fx B (round 4): a part with keyframes follows its text.
        if redaction.track?.isEmpty == false { return RedactionTrack.placed(redaction, atSourceUs: us) }
        guard redaction.follow == true, let track,
              let point = track.pointerPoint(atMs: Double(us) / 1000, pointer: pointer) else { return redaction }
        var moved = redaction
        moved.x = min(max(0, point.x - redaction.width / 2), 1 - redaction.width)
        moved.y = min(max(0, point.y - redaction.height / 2), 1 - redaction.height)
        return moved
    }

    /// How long a text that plays for `lengthUs` fades in and out: 0.2 s, less for a short one.
    static func textFadeUs(lengthUs: Int64) -> Int64 { min(200_000, max(1, lengthUs / 3)) }

    /// How long a text fades in: `animate: { kind: "fade", ms }` names its way in (TextAnimate); every other text
    /// fades in over `textFadeUs` of the `playedUs` it plays, as it fades out.
    static func textFadeInUs(_ note: EditProject.TextNote, playedUs: Int64) -> Int64 {
        if let animate = note.animate, animate.kind == .fade { return max(1, Int64(animate.ms) * 1000) }
        return textFadeUs(lengthUs: playedUs)
    }

    /// The texts showing at a source time, each fading in over `textFadeInUs` and out over `textFadeUs` of the time it
    /// plays, with how long it has played since its first shown frame (`sinceUs`, which drives its `animate`). All of it
    /// runs in the movie as it plays (TimelineMap.Shown): a 600 ms typewriter types for 600 ms in a part sped up 4x too.
    static func texts(atSourceUs us: Int64, project: EditProject) -> [ShownText] {
        let placed = TimelineMap.placed(project)
        guard let outUs = TimelineMap.outputTime(ofSource: us, placed: placed) else { return [] }
        return (project.texts ?? []).compactMap { note in
            guard us >= note.startUs, us < note.endUs,
                  let shown = TimelineMap.shown(fromUs: note.startUs, toUs: note.endUs, placed: placed) else { return nil }
            let fadeIn = Double(textFadeInUs(note, playedUs: shown.playedUs))
            let fadeOut = Double(textFadeUs(lengthUs: shown.playedUs))
            let opacity = min(1, Double(outUs - shown.startOut) / fadeIn, Double(shown.endOut - outUs) / fadeOut)
            let card = TextCardScene(note, looks: project.looks, atSourceUs: us, speed: speed(atSourceUs: us, placed: placed))
            let (drawn, pose) = card == nil ? ShownText.plate(note, atSourceUs: us) : (note, TextCardPose())
            return ShownText(note: drawn, opacity: max(0, opacity), sinceUs: outUs - shown.startOut, card: card, pose: pose)
        }
    }

    /// How fast the part plays that holds this source time.
    static func speed(atSourceUs us: Int64, placed: [TimelineMap.Placed]) -> Double {
        placed.first { us >= $0.clip.fromUs && us < $0.clip.toUs }?.clip.speed ?? 1
    }

    /// The cursor, averaged over ±0.7 s and moved into the zoomed view; the centre without a track or a cover fit.
    static func coverFocus(atSourceUs us: Int64, project: EditProject, track: CursorTrack?, view: ZoomCurve.View) -> CGPoint {
        guard project.frame?.fit == .cover, let track,
              let point = track.averagedPoint(atMs: Double(us) / 1000, halfMs: 700) else { return CGPoint(x: 0.5, y: 0.5) }
        let rect = view.rect
        return CGPoint(x: (point.x - rect.minX) / rect.width, y: (point.y - rect.minY) / rect.height)
    }

    static func cursorMark(atSourceUs us: Int64, track: CursorTrack?, settings: EditProject.Cursor, videoWidth: Double,
                           smooth: EditProject.CursorSmooth? = nil, aspect: Double = 9.0 / 16,
                           clock: CursorTrack.PlayedClock? = nil) -> Looks.CursorMark? {
        guard settings.show, let track, track.drawsCursor else { return nil }
        let ms = Double(us) / 1000
        // fx B (round 4): the smooth cursor, when on, takes the place of the cursor's own smoothing and hiding.
        let placed: (x: Double, y: Double, opacity: Double)?
        if let smooth {
            placed = track.smoothMark(atMs: ms, settings: smooth, aspect: aspect, clock: clock)
        } else {
            placed = track.drawnPoint(atMs: ms, smoothing: settings.smoothing).map {
                (x: $0.x, y: $0.y, opacity: track.visibility(atMs: ms, hideAfterMs: settings.hideAfterMs ?? 0, clock: clock))
            }
        }
        guard let shape = track.shape(atMs: ms), let placed else { return nil }
        let point = (x: placed.x, y: placed.y)
        // A recording without the width in points is taken as a Retina display. A joined recording or one that moved
        // to another display names a width per part.
        let perPoint = track.pointWidth(atMs: ms).map { videoWidth / $0 } ?? 2
        let opacity = placed.opacity
        guard opacity > 0.001 else { return nil }
        return Looks.CursorMark(shape: shape, x: point.x, y: point.y, pixelsPerPoint: perPoint * max(0.5, min(3, settings.size)),
                                opacity: opacity)
    }
}

/// A soft tick at each recorded click, on its own track of the composition: one audio file as long as the movie, with
/// a 45 ms decaying 2.4 kHz tone and a little noise at each click, inserted in one piece as the music is. The file is
/// kept in the temporary folder under a digest of the click times, so a rebuild with the same clicks reads it again.
enum ClickSound {
    static let lengthUs: Int64 = 45_000
    static let rate = 48_000.0

    /// The output times of the clicks that play, at least one tick apart, in order.
    static func times(clicks: [Int64], project: EditProject) -> [Int64] {
        // The ticks are sound: "Include audio" off leaves them out with the rest of it.
        guard project.audio.include else { return [] }
        var times: [Int64] = []
        for us in clicks.compactMap({ TimelineMap.outputTime(ofSource: $0, in: project) }).sorted()
        where times.last.map({ us - $0 >= lengthUs }) ?? true {
            times.append(us)
        }
        return times
    }

    static func add(to composition: AVMutableComposition, project: EditProject, offsetUs: Int64 = 0) async throws -> AVMutableAudioMixInputParameters? {
        let clicks = (CursorTrack.load(project.source.cursor)?.clicks ?? []).map { Int64(($0.ms * 1000).rounded()) }
        let times = times(clicks: clicks, project: project)
        let movieUs = project.outputDurationUs
        guard !times.isEmpty, let url = try trackFile(times: times, lengthUs: movieUs) else { return nil }
        // The asset is held for the whole insert: a track of an asset that was already freed made the insert throw
        // AVFoundation -11800 (OSStatus -12780).
        let asset = AVURLAsset(url: url)
        guard let source = try await asset.loadTracks(withMediaType: .audio).first,
              let out = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else { return nil }
        let available = try await source.load(.timeRange)
        try out.insertTimeRange(CMTimeRange(start: available.start, duration: CMTimeMinimum(available.duration, EditRenderer.us(movieUs))),
                                of: source, at: EditRenderer.us(offsetUs))
        let parameters = AVMutableAudioMixInputParameters(track: out)
        parameters.setVolume(0.3, at: .zero)
        HubPerf.log("recorder.clickSound: \(times.count) ticks in \(asset.url.lastPathComponent)")
        return parameters
    }

    /// The tick's samples, written once into a buffer per file.
    static func tick() -> [Float] {
        var noise: UInt32 = 0x9E37_79B9
        return (0..<Int(Double(lengthUs) / 1_000_000 * rate)).map { index in
            let t = Double(index) / rate
            noise = noise &* 1_664_525 &+ 1_013_904_223
            let hiss = Double(Int32(bitPattern: noise)) / Double(Int32.max) * 0.25
            let envelope = exp(-t * 110) * min(1, t * 4000)
            return Float((sin(2 * .pi * 2400 * t) + hiss) * envelope * 0.8)
        }
    }

    private static func trackFile(times: [Int64], lengthUs: Int64) throws -> URL? {
        // A stable digest of the length and the times (Swift's Hasher is seeded per process).
        let key = times.reduce(UInt64(truncatingIfNeeded: lengthUs)) { ($0 &* 1_099_511_628_211) ^ UInt64(truncatingIfNeeded: $1) }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("genesis-recorder-ticks-\(String(key, radix: 16)).m4a")
        if FileManager.default.fileExists(atPath: url.path) { return url }
        guard let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else { return nil }
        let settings: [String: Any] = [AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1,
                                       AVEncoderBitRateKey: 64_000]
        let partial = url.deletingPathExtension().appendingPathExtension("partial.m4a")
        let total = Int((Double(lengthUs) / 1_000_000 * rate).rounded(.up))
        let starts = times.map { Int(Double($0) / 1_000_000 * rate) }
        let sound = tick()
        let chunk = 48_000
        do {
            let file = try AVAudioFile(forWriting: partial, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
            var from = 0
            while from < total {
                let count = min(chunk, total - from)
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
                      let samples = buffer.floatChannelData?[0] else { return nil }
                buffer.frameLength = AVAudioFrameCount(count)
                for index in 0..<count { samples[index] = 0 }
                for start in starts where start < from + count && start + sound.count > from {
                    for offset in max(0, from - start)..<min(sound.count, from + count - start) {
                        samples[start + offset - from] += sound[offset]
                    }
                }
                try file.write(from: buffer)
                from += count
            }
        }
        // Renamed once the file is closed, so a crash mid-write never leaves half a track for the next run.
        try? FileManager.default.removeItem(at: url)
        try FileManager.default.moveItem(at: partial, to: url)
        return url
    }
}

/// Short volume dips at the cuts, so a join between two places of the sound does not click.
enum Declick {
    static let halfUs: Int64 = 25_000

    /// The output times where the sound jumps: the start of every clip that does not continue the one before it in
    /// the source at the same speed (a split alone joins nothing).
    static func cuts(in project: EditProject) -> [Int64] {
        var cuts: [Int64] = []
        var at: Int64 = 0
        var previous: EditProject.Clip?
        for clip in project.clips where clip.sourceDurationUs > 0 {
            if let previous, previous.toUs != clip.fromUs || previous.speed != clip.speed { cuts.append(at) }
            at += clip.outputDurationUs
            previous = clip
        }
        return cuts
    }

    /// Each cut as a ramp down to silence over the 25 ms before it and back up over the 25 ms after; cuts closer than
    /// 50 ms share one silence from the first to the last. Volumes are factors of the track's own volume. Measured on a
    /// 440 Hz tone: a 10 ms ramp left the cut at 65 % (the mix applies ramps coarsely), 25 ms brings it to 6 %.
    /// The ramps never overlap: AVFoundation raises an Objective-C exception for an overlapping ramp, which crashed the
    /// editor on two cuts 10 ms apart (or a clip so short it plays for 0 µs, whose two cuts fall on one time).
    static func ramps(at cuts: [Int64], lengthUs: Int64) -> [(startUs: Int64, endUs: Int64, from: Double, to: Double)] {
        var groups: [(start: Int64, end: Int64)] = []
        for cut in Set(cuts.map { min(max(0, $0), lengthUs) }).sorted() {
            if let last = groups.last, cut - last.end < halfUs * 2 {
                groups[groups.count - 1].end = cut
            } else {
                groups.append((cut, cut))
            }
        }
        var ramps: [(startUs: Int64, endUs: Int64, from: Double, to: Double)] = []
        for group in groups {
            let down = max(ramps.last?.endUs ?? 0, group.start - halfUs)
            if group.start > down { ramps.append((down, group.start, 1, 0)) }
            if group.end > group.start { ramps.append((group.start, group.end, 0, 0)) }
            let up = min(lengthUs, group.end + halfUs)
            if up > group.end { ramps.append((group.end, up, 0, 1)) }
        }
        return ramps
    }
}

/// Music under the movie: looped to its length, faded in and out, ducked under the transcript's lines.
enum MusicMix {
    /// How long the music takes to dip under a line and come back.
    static let rampUs: Int64 = 300_000

    // R4 8 music ducking
    /// How far the music drops under speech (`drop` 0.6 leaves 40 %) and how long the dip takes: the edit's `ducking`
    /// in dB when it has one, else the music's older `duck` share over `rampUs`.
    struct Duck: Equatable {
        var drop: Double
        var rampUs: Int64

        static func of(_ project: EditProject) -> Duck {
            guard let ducking = project.audio.ducking else {
                return Duck(drop: project.audio.music?.duck ?? 0, rampUs: MusicMix.rampUs)
            }
            // A 0 ms fade still ramps over 10 ms: two keyframes on one time made no ramp at all.
            return Duck(drop: 1 - pow(10, -ducking.db / 20), rampUs: max(10_000, Int64(ducking.fadeMs) * 1000))
        }
    }

    /// The spoken parts in output time: the kept part of each cached transcript line (the part whose caption shows,
    /// also when the line's start or end was cut) and the voiceover clips (each as the edit's `ducking` allows);
    /// parts closer than two ramps merge, so a line with a cut inside stays one part.
    static func speech(lines: [CaptionTrack.Line], project: EditProject) -> [(fromUs: Int64, toUs: Int64)] {
        let ducking = project.audio.ducking
        let rampUs = Duck.of(project).rampUs
        let placed = TimelineMap.placed(project)
        var spans = ((ducking?.transcript ?? true) ? lines : []).flatMap { line in
            TimelineMap.outputSpans(fromUs: line.fromUs, toUs: line.toUs, placed: placed)
        }
        if ducking?.voiceovers ?? true {
            spans += VoiceoverMix.placements(project).map { ($0.outUs, $0.outUs + $0.playUs) }
        }
        return merged(spans, rampUs: rampUs)
    }

    /// Spoken parts in time order, those closer than two ramps joined into one.
    static func merged(_ spans: [(fromUs: Int64, toUs: Int64)], rampUs: Int64) -> [(fromUs: Int64, toUs: Int64)] {
        var merged: [(fromUs: Int64, toUs: Int64)] = []
        for span in spans.sorted(by: { $0.fromUs < $1.fromUs }) {
            if let last = merged.last, span.fromUs - last.toUs < rampUs * 2 {
                merged[merged.count - 1].toUs = max(last.toUs, span.toUs)
            } else {
                merged.append(span)
            }
        }
        return merged
    }

    /// The music's volume at `us`: its level, times the fades at both ends, times the duck under a spoken part.
    /// `duck` nil is the music's own share over `rampUs`. `lengthUs` is where the music ends; for a part
    /// (`music.inWhole`) both the fades and that end are on the whole export's clock, so the part fades only where the
    /// whole does.
    /// `silent`: the muted parts of the music's lane in output time; it falls to nothing over `stopUs`.
    static func gain(atUs us: Int64, music: EditProject.Music, speech: [(fromUs: Int64, toUs: Int64)], lengthUs: Int64,
                     duck: Duck? = nil, silent: [(fromUs: Int64, toUs: Int64)] = []) -> Double {
        let out = silent.map { max(0, min(1, Double(max($0.fromUs - us, us - $0.toUs)) / Double(stopUs))) }.min() ?? 1
        let duck = duck ?? Duck(drop: music.duck, rampUs: rampUs)
        let fadeUs = Double(max(1, Int64(music.fadeMs) * 1000))
        let wholeUs = Double(us + (music.inWhole?.atUs ?? 0))
        let fade = music.fadeMs == 0 ? 1 : max(0, min(1, wholeUs / fadeUs, (Double(lengthUs) - wholeUs) / fadeUs))
        var level = 1.0
        for span in speech {
            let into: Double
            if us >= span.fromUs && us <= span.toUs {
                into = 1
            } else if us < span.fromUs && us > span.fromUs - duck.rampUs {
                into = 1 - Double(span.fromUs - us) / Double(duck.rampUs)
            } else if us > span.toUs && us < span.toUs + duck.rampUs {
                into = 1 - Double(us - span.toUs) / Double(duck.rampUs)
            } else {
                into = 0
            }
            level = min(level, 1 - duck.drop * into)
        }
        return music.volume * fade * level * out
    }

    /// A stop has to be heard as one, so it is short; without any ramp it clicks.
    static let stopUs: Int64 = 30_000

    /// Where the music's own lane is muted, on the clock of the edited movie.
    static func silent(_ project: EditProject) -> [(fromUs: Int64, toUs: Int64)] {
        let parts = (project.audio.lanes ?? []).filter { $0.source == .music }.flatMap { $0.mutedRanges ?? [] }
        guard !parts.isEmpty else { return [] }
        let placed = TimelineMap.placed(project)
        return merged(parts.flatMap { TimelineMap.outputSpans(fromUs: $0.startUs, toUs: $0.endUs, placed: placed) }, rampUs: stopUs)
    }

    /// The times where the volume changes its slope, with the volume there; a ramp runs between each pair, over
    /// 0 to `lengthUs`. `fadeEndUs` is where the music's fade-out ends, on the whole export's clock for a part
    /// (`music.inWhole`); nil is the whole's length for a part, else `lengthUs`.
    static func keyframes(music: EditProject.Music, speech: [(fromUs: Int64, toUs: Int64)], lengthUs: Int64,
                          duck: Duck? = nil, fadeEndUs: Int64? = nil,
                          silent: [(fromUs: Int64, toUs: Int64)] = []) -> [(us: Int64, volume: Double)] {
        let rampUs = duck?.rampUs ?? rampUs
        let fadeUs = Int64(music.fadeMs) * 1000
        let shiftUs = music.inWhole?.atUs ?? 0
        let endUs = fadeEndUs ?? music.inWhole?.lengthUs ?? lengthUs
        var times: Set<Int64> = [0, lengthUs, fadeUs - shiftUs, endUs - fadeUs - shiftUs, endUs - shiftUs]
        for span in speech {
            times.formUnion([span.fromUs - rampUs, span.fromUs, span.toUs, span.toUs + rampUs])
        }
        for span in silent {
            times.formUnion([span.fromUs - stopUs, span.fromUs, span.toUs, span.toUs + stopUs])
        }
        return times.filter { $0 >= 0 && $0 <= lengthUs }.sorted()
            .map { ($0, gain(atUs: $0, music: music, speech: speech, lengthUs: endUs, duck: duck, silent: silent)) }
    }

    /// Where the music's fade-out ends, on the whole export's clock for a part (`music.inWhole`): the whole's end for
    /// music that loops, and for music played once the end of its file (`laidEndUs`, where its last pass ends on the
    /// part's clock) when that comes first. The part's own end is never it: a part in the middle of the whole fades
    /// only where the whole does, so its music stays at the level of that stretch of the whole.
    static func fadeEndUs(music: EditProject.Music, lengthUs: Int64, laidEndUs: Int64) -> Int64 {
        let wholeUs = music.inWhole?.lengthUs ?? lengthUs
        guard music.loop == false else { return wholeUs }
        return min(wholeUs, laidEndUs + (music.inWhole?.atUs ?? 0))
    }

    /// Where the music stops in the movie: at its end, or with the file when it plays once and is shorter. `fileUs` nil: the
    /// length of the file is not read yet.
    static func stopsUs(_ music: EditProject.Music, fileUs: Int64?, lengthUs: Int64) -> Int64 {
        guard music.loop == false, let fileUs, fileUs > 0 else { return lengthUs }
        return min(lengthUs, fileUs - min(Int64(music.startMs ?? 0) * 1000, max(0, fileUs - 500_000)))
    }

    /// Lays the music under the movie and returns its mix parameters; nil (logged) when the file has no sound.
    /// `offsetUs`: where the movie starts in the composition (after an intro card); the speech moves by it.
    /// `lines`: the transcript the captions are drawn from (the render's ZoomState), so the preview ducks under the
    /// lines it shows and the export under the ones it read.
    static func add(_ music: EditProject.Music, to composition: AVMutableComposition, lengthUs: Int64,
                    project: EditProject, lines: [CaptionTrack.Line], offsetUs: Int64 = 0, cards: CardSpans? = nil,
                    movieUs: Int64? = nil) async throws -> AVMutableAudioMixInputParameters? {
        let asset = AVURLAsset(url: URL(fileURLWithPath: music.file))
        guard let source = try? await asset.loadTracks(withMediaType: .audio).first,
              let out = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            HubPerf.log("recorder.music: no sound in \(music.file); the movie plays without it")
            return nil
        }
        let available = try await source.load(.timeRange)
        guard available.duration > .zero else { return nil }
        let length = EditRenderer.us(lengthUs)
        // The first pass starts at startMs (kept 0.5 s before the file's end); a loop goes on from the beginning.
        let skip = CMTimeMinimum(EditRenderer.us(Int64(music.startMs ?? 0) * 1000),
                                 CMTimeMaximum(.zero, available.duration - CMTime(value: 1, timescale: 2)))
        var range = CMTimeRange(start: available.start + skip, duration: available.duration - skip)
        // A part (inWhole) lays the whole export's music timeline from where the part starts in it: `at` is on the
        // part's clock, so the passes before the part start below zero and only their rest is laid.
        let shiftUs = music.inWhole?.atUs ?? 0
        var at = CMTime.zero - EditRenderer.us(shiftUs)
        while at < length {
            let end = at + range.duration
            if end > .zero {
                let into = CMTimeMaximum(.zero, CMTime.zero - at)
                let place = CMTimeMaximum(at, .zero)
                let piece = CMTimeMinimum(range.duration - into, length - place)
                try out.insertTimeRange(CMTimeRange(start: range.start + into, duration: piece), of: source, at: place)
            }
            at = end
            if music.loop == false { break }
            range = available
        }
        // Played once, the music fades out at its own end (on the whole's clock for a part).
        let laidEndUs = Int64((at.seconds * 1_000_000).rounded())
        let playedUs = min(lengthUs, laidEndUs)
        guard playedUs > 0 else { return nil }
        let fadeEndUs = fadeEndUs(music: music, lengthUs: lengthUs, laidEndUs: laidEndUs)
        var speech = speech(lines: lines, project: project)
            .map { (fromUs: $0.fromUs + offsetUs, toUs: $0.toUs + offsetUs) }
        // Round 3 (2026-11-08): a card's voiceover ducks the music over its card too (in the file's time already).
        if let cards, project.audio.ducking?.voiceovers ?? true {
            let onCards = VoiceoverMix.exportPlacements(project, cards: cards, movieUs: movieUs).filter { $0.clip.card != nil }
            if !onCards.isEmpty {
                speech = Self.merged(speech + onCards.map { (fromUs: $0.outUs, toUs: $0.outUs + $0.playUs) },
                                     rampUs: Duck.of(project).rampUs)
            }
        }
        let silent = silent(project).map { (fromUs: $0.fromUs + offsetUs, toUs: $0.toUs + offsetUs) }
        let frames = keyframes(music: music, speech: speech, lengthUs: playedUs, duck: Duck.of(project), fadeEndUs: fadeEndUs, silent: silent)
        let parameters = AVMutableAudioMixInputParameters(track: out)
        for (start, end) in zip(frames, frames.dropFirst()) where end.us > start.us {
            parameters.setVolumeRamp(fromStartVolume: Float(start.volume), toEndVolume: Float(end.volume),
                                     timeRange: CMTimeRange(start: EditRenderer.us(start.us), duration: EditRenderer.us(end.us - start.us)))
        }
        HubPerf.log("recorder.music: \(URL(fileURLWithPath: music.file).lastPathComponent) under \(speech.count) spoken parts, \(frames.count) keyframes")
        return parameters
    }
}

/// Sound timed by the source movie: its own tracks, separate recording files, and an inset video's sound.
/// All three use the same intersections with the kept clips. Music and voiceovers have their own output clocks.
private struct SourceAudioMix {
    let composition: AVMutableComposition
    let clips: [TimelineMap.Placed]
    let leadUs: Int64
    /// The output times of the hard cuts (`Declick`) and the length of the movie without its cards.
    let cuts: [Int64]
    let lengthUs: Int64
    /// The joins whose sound crosses over (`JoinSound`).
    let crossings: [JoinSound.Crossing]

    /// A file's time zero is at originUs on the source clock. A looping inset repeats on the picture's period,
    /// including silence if its sound is shorter or starts later than its picture. `muted` source ranges (a lane's
    /// muted parts) are left out, so they play silent, as the TypeScript lane mix's `volume=0` steps do.
    ///
    /// The Mac sends a whole track through its time stretch as soon as one part of it has another speed, and then every
    /// part of the movie was heard up to 80 ms after its picture. So the parts at normal speed keep a track of their own.
    /// All changed parts share the other one: a stretch that starts anew in each short part misses its place there.
    func add(_ track: AVAssetTrack, gain: Float, span: Range<Int64>, originUs: Int64 = 0,
             periodUs: Int64? = nil, muted: [Range<Int64>] = []) async throws -> [AVMutableAudioMixInputParameters] {
        let available = try await track.load(.timeRange)
        guard available.isValid, available.start.isNumeric, available.end.isNumeric, available.duration > .zero else { return [] }
        let soundStart = available.start.convertScale(1_000_000, method: .roundHalfAwayFromZero).value
        let soundEnd = available.end.convertScale(1_000_000, method: .roundHalfAwayFromZero).value
        // A looping file has sound wherever the movie asks for it; any other one from its first sample to its last.
        let heardFrom = periodUs == nil ? max(span.lowerBound, originUs + soundStart) : span.lowerBound
        let heardTo = periodUs == nil ? min(span.upperBound, originUs + soundEnd) : span.upperBound
        let windows = JoinSound.windows(crossings, sound: heardFrom..<max(heardFrom, heardTo))
        // By lane (JoinSound.lane) and by whether the speed changes, in the order 0, 1, 2, 3.
        var made: [Int: AVMutableCompositionTrack] = [:]

        func soundTrack(lane: Int, changesSpeed: Bool) throws -> AVMutableCompositionTrack {
            let key = lane * 2 + (changesSpeed ? 1 : 0)
            if let track = made[key] { return track }
            guard let track = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
                throw EditRenderer.RenderError.badComposition("could not add a sound track")
            }
            made[key] = track
            return track
        }
        func insert(from: Int64, to: Int64, origin: Int64, under placed: TimelineMap.Placed) throws {
            guard from < to else { return }
            let part = CMTimeRange(start: EditRenderer.us(from - origin), duration: EditRenderer.us(to - from))
                .intersection(available)
            let clip = placed.clip
            let speed = clip.speed.isFinite && clip.speed > 0 ? clip.speed : 1
            guard speed >= EditProject.slowestSound else { return }
            func at(_ t: Int64) -> CMTime {
                EditRenderer.us(leadUs + placed.outStartUs + Int64((Double(t - clip.fromUs) / speed).rounded()))
            }
            let start = at(from), duration = at(to) - start
            guard part.duration > .zero, duration > .zero else { return }
            let lane = JoinSound.lane(outStartUs: placed.outStartUs, windows: windows)
            let output = try soundTrack(lane: lane, changesSpeed: speed != 1)
            try output.insertTimeRange(part, of: track, at: start)
            if speed != 1 {
                output.scaleTimeRange(CMTimeRange(start: start, duration: part.duration), toDuration: duration)
            }
        }

        do {
            for placed in clips {
                let clip = placed.clip
                let more = JoinSound.handles(of: clip, windows: windows)
                let start = max(span.lowerBound, clip.fromUs - more.headUs), end = min(span.upperBound, clip.toUs + more.tailUs)
                guard start < end else { continue }
                var origin = originUs
                if let periodUs, start > origin { origin += (start - origin) / periodUs * periodUs }
                repeat {
                    try Task.checkCancellation()
                    let from = max(start, origin + soundStart)
                    let to = min(end, origin + min(soundEnd, periodUs ?? soundEnd))
                    for piece in EditRenderer.audible(from..<max(from, to), muted: muted) {
                        try insert(from: piece.lowerBound, to: piece.upperBound, origin: origin, under: placed)
                    }
                    guard let periodUs else { break }
                    origin += periodUs
                } while origin < end
            }
        } catch {
            for track in made.values { composition.removeTrack(track) }
            throw error
        }
        return made.sorted { $0.key < $1.key }.map { key, track in
            let parameters = levels(of: track, gain: gain, lane: key / 2, windows: windows)
            // The player's own choice is another one than the export's, and it is heard 30 to 45 ms early in a slowed part.
            if key % 2 == 1 { parameters.audioTimePitchAlgorithm = .spectral }
            return parameters
        }
    }

    /// The gain of the source, the short ramps at the hard cuts and the fades of its lane at the crossed joins.
    private func levels(of output: AVMutableCompositionTrack, gain: Float, lane: Int,
                        windows: [JoinSound.Window]) -> AVMutableAudioMixInputParameters {
        let parameters = AVMutableAudioMixInputParameters(track: output)
        // A crossed join has its fade, so it takes no dip.
        let ramps = Declick.ramps(at: cuts.filter { cut in !windows.contains { $0.atUs == cut } }, lengthUs: lengthUs)
        if gain != 0, !windows.isEmpty {
            let points = JoinSound.envelope(lane: lane, windows: windows, dips: ramps, lengthUs: lengthUs)
            for (start, end) in zip(points, points.dropFirst()) {
                parameters.setVolumeRamp(fromStartVolume: gain * Float(start.volume), toEndVolume: gain * Float(end.volume),
                                         timeRange: CMTimeRange(start: EditRenderer.us(start.us + leadUs),
                                                                duration: EditRenderer.us(end.us - start.us)))
            }
        } else if gain == 0 || ramps.isEmpty {
            let end = EditRenderer.us(leadUs + (clips.last?.outEndUs ?? 0))
            parameters.setVolumeRamp(fromStartVolume: gain, toEndVolume: gain, timeRange: CMTimeRange(start: .zero, duration: end))
        } else {
            parameters.setVolume(gain, at: .zero)
            for ramp in ramps {
                parameters.setVolumeRamp(fromStartVolume: gain * Float(ramp.from), toEndVolume: gain * Float(ramp.to),
                                         timeRange: CMTimeRange(start: EditRenderer.us(ramp.startUs + leadUs),
                                                                duration: EditRenderer.us(ramp.endUs - ramp.startUs)))
            }
        }
        return parameters
    }

    func file(_ asset: AVURLAsset, gain: Float, span: Range<Int64>, originUs: Int64, periodUs: Int64? = nil,
              muted: [Range<Int64>] = [], warnings: RenderWarnings) async -> [AVMutableAudioMixInputParameters] {
        guard FileManager.default.fileExists(atPath: asset.url.path) else {
            warnings.skipped(asset.url)
            return []
        }
        do {
            let sound = try await SoundHoles.filled(asset)
            guard let track = try await sound.loadTracks(withMediaType: .audio).first else {
                warnings.noAudio(asset.url)
                return []
            }
            // A track alone does not retain its source asset through the inserts.
            defer { withExtendedLifetime(sound) {} }
            return try await add(track, gain: gain, span: span, originUs: originUs, periodUs: periodUs, muted: muted)
        } catch {
            warnings.skipped(asset.url)
            return []
        }
    }
}

extension EditRenderer {
    /// The parts of `range` outside every `muted` range, in order.
    static func audible(_ range: Range<Int64>, muted: [Range<Int64>]) -> [Range<Int64>] {
        var pieces: [Range<Int64>] = []
        var start = range.lowerBound
        for part in muted.sorted(by: { $0.lowerBound < $1.lowerBound }) where part.upperBound > start && part.lowerBound < range.upperBound {
            if part.lowerBound > start { pieces.append(start..<part.lowerBound) }
            start = max(start, part.upperBound)
        }
        if start < range.upperBound { pieces.append(start..<range.upperBound) }
        return pieces
    }
}

/// The movie a project plays: the kept clips in order with their speeds, the zoom filter, and the audio levels.
/// The preview's player item and the export are built from the same `Rendered`, so what plays is what exports.
struct EditRenderer {
    struct Rendered {
        let composition: AVMutableComposition
        let videoComposition: AVMutableVideoComposition
        let audioMix: AVAudioMix?
        let renderSize: CGSize
        /// One frame at the rate the movie plays (`exportFps`), in µs.
        let frameUs: Int64
        /// Missing inputs, in discovery order, once per file even if it supplied both picture and sound.
        let warningLog: RenderWarnings
        var warnings: [RenderWarnings.Entry] { warningLog.entries }
    }

    enum RenderError: LocalizedError {
        case noVideoTrack(String)
        case emptyEdit
        case badComposition(String)

        var errorDescription: String? {
            switch self {
            case let .noVideoTrack(path): "\(path) has no video track"
            case .emptyEdit: "the edit keeps nothing of the movie"
            case let .badComposition(detail): "the movie's picture settings are not valid (\(detail))"
            }
        }
    }

    static func us(_ value: Int64) -> CMTime { CMTime(value: value, timescale: 1_000_000) }

    /// An HDR source (PQ or HLG) draws the composition as Rec. 709 SDR, for the preview and the still and sheet frames.
    /// Left unset, the composition's output kept the source's PQ: the preview layer showed it dimmed and a still's
    /// 8-bit picture came out at about 60% of its brightness (mean luma 18 against 31 at 30 s of a 100-nit iPhone screen
    /// recording; 32 for a PQ to SDR map with 100 nits as white). The export keeps its own path: H.264 is SDR there
    /// already, and an HEVC export keeps the HDR.
    static func drawSDRIfHDR(_ composition: AVMutableVideoComposition, source asset: AVAsset) async {
        guard let track = try? await asset.loadTracks(withMediaType: .video).first,
              let format = try? await track.load(.formatDescriptions).first,
              let transfer = CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_TransferFunction) as? String,
              [kCMFormatDescriptionTransferFunction_SMPTE_ST_2084_PQ as String,
               kCMFormatDescriptionTransferFunction_ITU_R_2100_HLG as String].contains(transfer) else { return }
        composition.colorPrimaries = AVVideoColorPrimaries_ITU_R_709_2
        composition.colorTransferFunction = AVVideoTransferFunction_ITU_R_709_2
        composition.colorYCbCrMatrix = AVVideoYCbCrMatrix_ITU_R_709_2
    }

    /// The picture's size as it plays: `natural` turned by the track's preferred transform (a phone clip stored 1920×1080
    /// with a 90° turn plays 1080×1920).
    nonisolated static func displaySize(_ natural: CGSize, transform: CGAffineTransform) -> CGSize {
        let turned = CGRect(origin: .zero, size: natural).applying(transform)
        return CGSize(width: abs(turned.width), height: abs(turned.height))
    }

    /// The pixels a second the H.264 export preset keeps at full rate: 2560×1600 at 60 fps. Measured 2026-11-04 on a
    /// 60 fps recording: 2560×1600 kept 60 fps, 2880×1798 and 3456×2160 came out at 30, 3724×2326 at 15. HEVC kept
    /// 4112×2570 at 60.
    static let h264PixelRate: CGFloat = 2560 * 1600 * 60

    /// `maxHeight` 0 keeps the source size. The size is rounded to even pixels, which H.264 needs. With `h264Fps` the
    /// size also fits `h264PixelRate`, so the export keeps its frame rate instead of the encoder halving it.
    static func renderSize(source: CGSize, maxHeight: Int, h264Fps: Double? = nil) -> CGSize {
        outputSizes(source: source, maxHeight: maxHeight, aspect: nil, h264Fps: h264Fps).canvas
    }

    /// The canvas's short side at full size: the movie's height, but for an upright movie on an upright canvas the smallest
    /// canvas that holds the whole movie. The height gave a 1080 × 1920 movie a canvas of 1920 × 3413, so an export at
    /// 1080 × 1920 drew the movie at 608 × 1080 and made it larger again.
    static func canvasSide(source: CGSize, aspect: EditProject.CanvasAspect?) -> CGFloat {
        guard let ratio = aspect?.ratio, ratio < 1 else { return source.height }
        return min(source.height, max(source.width, source.height * ratio))
    }

    /// The movie's picture and the canvas it sits on (the same size without an aspect). `maxHeight` limits the canvas's
    /// short side (`canvasSide`); the H.264 budget applies to the canvas, which is what the encoder gets.
    static func outputSizes(source: CGSize, maxHeight: Int, aspect: EditProject.CanvasAspect?, h264Fps: Double? = nil,
                            fixed: EditProject.OutputSize? = nil) -> (picture: CGSize, canvas: CGSize) {
        let side = canvasSide(source: source, aspect: aspect)
        var scale = maxHeight > 0 && side > CGFloat(maxHeight) ? CGFloat(maxHeight) / side : 1
        let ratio = aspect?.ratio
        func canvas(_ side: CGFloat) -> CGSize {
            guard let ratio else { return CGSize(width: source.width / source.height * side, height: side) }
            return ratio >= 1 ? CGSize(width: side * ratio, height: side) : CGSize(width: side, height: side / ratio)
        }
        // Rounding the picture and the canvas on their own left a line of background at the edge of an upright movie that
        // has its canvas's shape. As tall as the canvas it is wide enough, so it fills the canvas.
        func filled(_ picture: CGSize, _ canvas: CGSize) -> CGSize {
            let width = source.width * canvas.height / source.height
            return side < source.height && width >= canvas.width && width < canvas.width + 2 ? canvas : picture
        }
        // R5 3 export size: the asked side exactly (to even pixels), the other from the canvas's shape; no budget.
        if let fixed, fixed.width != nil || fixed.height != nil {
            func nearestEven(_ value: CGFloat) -> CGFloat { max(2, (value / 2).rounded() * 2) }
            let shape = canvas(side)
            let factor = fixed.height.map { CGFloat($0) / shape.height } ?? CGFloat(fixed.width ?? 0) / shape.width
            let made = canvas(side * factor)
            let size = CGSize(width: nearestEven(fixed.width.map { CGFloat($0) } ?? made.width),
                              height: nearestEven(fixed.height.map { CGFloat($0) } ?? made.height))
            // Without a canvas shape of its own the picture is the canvas, so no edge is left empty by rounding.
            guard ratio != nil else { return (size, size) }
            return (filled(CGSize(width: nearestEven(source.width * factor), height: nearestEven(source.height * factor)), size), size)
        }
        if let h264Fps, h264Fps > 0 {
            let full = canvas(side * scale)
            let pixels = full.width * full.height
            let limit = h264PixelRate / CGFloat(h264Fps)
            if pixels > limit { scale *= (limit / pixels).squareRoot() }
        }
        func even(_ value: CGFloat) -> CGFloat { max(2, (value / 2).rounded(.down) * 2) }
        let shape = canvas(side * scale)
        let size = CGSize(width: even(shape.width), height: even(shape.height))
        return (filled(CGSize(width: even(source.width * scale), height: even(source.height * scale)), size), size)
    }

    /// The output's constant frame rate. A screen recording writes frames only while something moves, so its average
    /// (nominal) rate sits below the rate of its motion (45 for a 60 fps recording); above film rates it exports at
    /// 60. A film rate (24, 25, 30) is kept. `minFrameDuration` is no help: it read 1/15 on such a movie.
    /// Below film rates it exports at 30: a mostly still recording (8 fps) and a meeting's frames proxy (185 frames in
    /// 37 minutes, 0.08 fps) still animate their zooms and captions smoothly, and 0.08 rounded to 0 made a frame
    /// duration of 1/0 that AVPlayerItem refused with an Objective-C exception, which crashed the editor (2026-11-07).
    static func exportFps(nominal: Double) -> Double {
        if nominal > 31 { return 60 }
        if nominal >= 23.5 { return nominal.rounded() }
        return 30
    }

    /// One output frame at 60 fps: the frame a ZoomState uses until `render` tells it the movie's own.
    static let defaultFrameUs: Int64 = 16_667

    /// One frame at `fps`, in µs.
    static func frameUs(fps: Double) -> Int64 { Int64((1_000_000 / max(1, fps)).rounded()) }

    /// The export's picture, canvas and frame rate (`plannedOutput`).
    struct OutputPlan: Equatable {
        let picture: CGSize
        let canvas: CGSize
        /// The constant rate the movie is written at (`exportFps`).
        let fps: Double
        /// The canvas without the H.264 frame-rate budget: what HEVC keeps.
        let unbudgeted: CGSize
        /// The H.264 budget made the canvas smaller; never with a fixed size, which wins over the budget.
        var budgetCapped: Bool { canvas.height < unbudgeted.height }
    }

    /// The one size rule of the export and of everything that names its size: the export itself, a full still (a
    /// poster, `still --full`, Save Frame) and the Export tab's size, file size and H.264 note. `nominalFps` is the
    /// movie track's rate; nil (not read yet) guesses 60, a screen recording's usual export rate. `maxFps` is one
    /// export's own limit (a preview), never saved in the edit.
    static func plannedOutput(export: EditProject.ExportSettings, source: CGSize, aspect: EditProject.CanvasAspect?,
                              nominalFps: Double?, maxFps: Double? = nil) -> OutputPlan {
        let fps = min(exportFps(nominal: nominalFps ?? 60), maxFps ?? .infinity)
        let sizes = outputSizes(source: source, maxHeight: export.maxHeight, aspect: aspect,
                                h264Fps: export.codec == .h264 ? fps : nil, fixed: export.size)
        let unbudgeted = outputSizes(source: source, maxHeight: export.maxHeight, aspect: aspect, fixed: export.size).canvas
        return OutputPlan(picture: sizes.picture, canvas: sizes.canvas, fps: fps, unbudgeted: unbudgeted)
    }

    /// `cards` (the export only) plays the intro card before the movie and the end card after it; every output time
    /// of the movie then sits `leadUs` later in the composition. The preview leaves them out, so its time is the edit's.
    /// R5 3 export size: both sides asked must keep the canvas's shape (within 1 %), or the picture would be stretched.
    static func checkSize(_ fixed: EditProject.OutputSize?, source: CGSize, aspect: EditProject.CanvasAspect?) throws {
        guard let width = fixed?.width, let height = fixed?.height else { return }
        let shape = aspect?.ratio ?? source.width / max(1, source.height)
        let asked = CGFloat(width) / CGFloat(max(1, height))
        guard abs(asked - shape) / shape <= 0.01 else {
            throw RenderError.badComposition(
                "the size \(width)×\(height) is not the canvas's shape (\(String(format: "%.3f", shape)) wide per high); "
                    + "give one side, or set frame({ aspect }) to the shape you want")
        }
    }

    static func render(project: EditProject, asset: AVURLAsset, zoom: ZoomState, maxHeight: Int,
                       cards: Bool = false, size fixed: EditProject.OutputSize? = nil, maxFps: Double? = nil,
                       audioFacts: EditProject.AudioFacts? = nil,
                       onWarnings: (@Sendable ([RenderWarnings.Entry]) -> Void)? = nil) async throws -> Rendered {
        // An ffmpeg-made HEVC movie with open GOPs reads black after its first keyframe until it has its sync group.
        let asset = await OpenGOPRepair.repaired(asset)
        guard let video = try await asset.loadTracks(withMediaType: .video).first else {
            throw RenderError.noVideoTrack(asset.url.path)
        }
        let (stored, nominalFps, transform) = try await video.load(.naturalSize, .nominalFrameRate, .preferredTransform)
        // A movie turned 90° or 270° (a phone clip) plays upright: the composition track takes its turn, and every size
        // below is the upright one, as ffmpeg decodes it and the TypeScript side stores it.
        let natural = displaySize(stored, transform: transform)
        // A picture of 0 pixels made the output scale infinite (every frame's transform), so refuse it with its size.
        guard natural.width.isFinite, natural.height.isFinite, natural.width >= 1, natural.height >= 1 else {
            throw RenderError.badComposition("the movie's picture is \(natural.width)×\(natural.height)")
        }
        // R5 5 redaction edges: a hidden part stays on while a frame from its time stays on screen. Every movie that
        // can give its frame times gets them, with or without hidden parts: a part added later reaches the preview by
        // `ZoomState.update` alone (no rebuild), and it must still cover the frame that stays on screen after its end.
        // SourceFrames reads nothing until a hidden part asks.
        let readsFrames = (try? await video.load(.canProvideSampleCursors)) == true
        zoom.setSourceFrames(readsFrames ? SourceFrames(track: video, durationUs: project.source.durationUs) : nil)
        let composition = AVMutableComposition()
        guard let videoOut = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
            throw RenderError.emptyEdit
        }
        videoOut.preferredTransform = transform
        var cursor = CMTime.zero
        // R4 9 intro and end cards: the first frame held for the intro's length under it, so the compositor runs.
        let cardSpans = CardSpans(project: project, enabled: cards)
        if cardSpans.leadUs > 0, let first = project.clips.first(where: { $0.sourceDurationUs > 0 }) {
            let still = CMTimeRange(start: us(first.fromUs), duration: us(min(first.sourceDurationUs, 33_333)))
            try videoOut.insertTimeRange(still, of: video, at: .zero)
            composition.scaleTimeRange(CMTimeRange(start: .zero, duration: still.duration), toDuration: us(cardSpans.leadUs))
            cursor = us(cardSpans.leadUs)
        }
        for clip in project.clips where clip.sourceDurationUs > 0 {
            let range = CMTimeRange(start: us(clip.fromUs), duration: us(clip.sourceDurationUs))
            try videoOut.insertTimeRange(range, of: video, at: cursor)
            let placed = CMTimeRange(start: cursor, duration: range.duration)
            let played = us(clip.outputDurationUs)
            if clip.speed != 1 {
                composition.scaleTimeRange(placed, toDuration: played)
            }
            cursor = cursor + played
        }
        guard cursor > us(cardSpans.leadUs) else { throw RenderError.emptyEdit }
        // R4 9 end card: the last frame held for its length.
        let movieUs = Int64(((cursor - us(cardSpans.leadUs)).seconds * 1_000_000).rounded())
        if cardSpans.tailUs > 0, let last = project.clips.last(where: { $0.sourceDurationUs > 0 }) {
            let held = min(last.sourceDurationUs, 33_333)
            let still = CMTimeRange(start: us(last.toUs - held), duration: us(held))
            try videoOut.insertTimeRange(still, of: video, at: cursor)
            composition.scaleTimeRange(CMTimeRange(start: cursor, duration: still.duration), toDuration: us(cardSpans.tailUs))
            cursor = cursor + us(cardSpans.tailUs)
        }

        // The export and a full still pass the export's height and size; the preview and a preview still their own.
        var rule = project.export
        rule.maxHeight = maxHeight
        rule.size = fixed
        let plan = plannedOutput(export: rule, source: natural, aspect: project.frame?.aspect, nominalFps: Double(nominalFps),
                                 maxFps: maxFps)
        let fps = plan.fps
        zoom.setFrameUs(frameUs(fps: fps))
        try checkSize(fixed, source: natural, aspect: project.frame?.aspect)
        let (picture, size) = (plan.picture, plan.canvas)
        let outputScale = picture.height / natural.height
        let warnings = RenderWarnings(changed: onWarnings)
        let media = await MediaLayers(project: project, warnings: warnings)
        let matte = await PersonMatte.open(project: project, warnings: warnings)
        let cameraFeed = await CameraFeed.make(project: project, warnings: warnings)
        if let camera = project.camera, cameraFeed == nil { warnings.skipped(camera.movieURL(video: project.source.video)) }
        // Round 4 fx-render: the frames a transition blends with, read when a frame first needs them.
        // The preview keeps this composition through zoom edits, so each frame sizes the stills by the zooms it has now.
        let stillSize = { TransitionStills.maximumSize(source: natural, picture: picture, zoomScale: zoom.largestZoomScale) }
        let stills = TransitionStills(asset: asset, maximumSize: stillSize())
        let videoComposition = AVMutableVideoComposition(asset: composition) { request in
            let recorded = request.sourceImage
            let extent = recorded.extent
            // R4 9 intro and end cards: the composition's time less the intro is the movie's output time.
            let outUs = Int64((request.compositionTime.seconds * 1_000_000).rounded()) - cardSpans.leadUs
            if let card = cardSpans.card(atOutput: outUs, movieUs: movieUs) {
                request.finish(with: Looks.drawCard(card, project: project, plates: zoom.keyPlates, size: size), context: nil)
                return
            }
            let look = zoom.look(atOutput: outUs)
            let view = look.view
            let image = look.grade?.draw(on: recorded) ?? recorded
            let graded = { (still: CIImage) in look.otherGrade?.draw(on: still) ?? still }
            var result: CIImage
            // A crossfade whose sides differ in canvas zoom or cover crop: the still goes through its own canvas below and
            // the two finished canvases blend; the live side is drawn here as if no transition ran.
            var ownCanvasStill: (mark: TransitionLook.Mark, still: CIImage)?
            let drawOverlays = { (picture: CIImage) -> CIImage in
                var drawnOn = picture
                for drawn in look.shapes {
                    drawnOn = Looks.drawShape(drawn.shape, drawn: drawn.drawn, opacity: drawn.opacity, on: drawnOn).cropped(to: extent)
                }
                if let clicks = look.clicks, !look.marks.isEmpty {
                    drawnOn = Looks.drawClicks(look.marks, on: drawnOn, settings: clicks).cropped(to: extent)
                }
                return drawnOn
            }
            var overlaysDrawn = false
            // A layer that shows a part of the movie: under the captions, inside the canvas zoom, with the hidden parts
            // hidden. The picture zoom and the click rings stay the main picture's. A mark is a mark of the movie: it shows
            // wherever its part of the movie shows, also in a layout whose layers cover the main picture (a clip).
            let movieParts = look.layers.compactMap { layer -> EditProject.MediaLayer? in
                guard case let .media(layer) = layer, layer.source == .movie, layer.behind == nil else { return nil }
                return layer
            }
            let drawMovieParts = { (canvas: CIImage, movie: CIImage, us: Int64) -> CIImage in
                movieParts.reduce(canvas) { media.draw($1, at: us, on: $0, canvas: size, movie: movie) }
            }
            var movieForParts: CIImage?
            let around = Looks.frameAroundLayout(look.frame, hasMovieParts: !movieParts.isEmpty)
            let pictureFrame = around.map(Looks.plain) ?? look.frame
            let room = around.map { Looks.layoutRoom($0, canvas: size) }
            let framed = { (layout: CIImage) -> CIImage in
                guard let around, let room else { return layout }
                return Looks.applyFrame(around, to: layout, canvas: size, placement: room)
            }
            if let mark = look.transition,
               mark.needsOwnCanvas(liveCanvasView: look.canvasView, liveCoverFocus: look.coverFocus, cover: look.frame?.fit == .cover,
                                    liveKept: look.kept),
               let still = stills.image(atSourceUs: mark.otherSourceUs, extent: extent, maximumSize: stillSize()).map(graded) {
                ownCanvasStill = (mark, still)
                result = Looks.redact(look.redactions, on: image, spotlightFades: look.spotlightFades).cropped(to: extent)
                result = RedactionTrack.leaveVisible(look.redactions, original: image, on: result).cropped(to: extent)
            } else if let mark = look.transition, let still = stills.image(atSourceUs: mark.otherSourceUs, extent: extent, maximumSize: stillSize()).map(graded) {
                // Each side is hidden by its own parts before the blend. The live side's spotlights, shapes and click
                // rings go onto its own picture too, so a zoom or blur transition scales, wipes and blurs them with it.
                let spotlights = look.redactions.filter { $0.style == .spotlight }
                result = TransitionLook.compose(live: image, liveRedactions: look.redactions, still: still, mark: mark, liveView: view,
                                                decorateLive: { live in
                                                    drawOverlays(Looks.redact(spotlights, on: live, spotlightFades: look.spotlightFades)
                                                        .cropped(to: extent))
                                                })
                overlaysDrawn = true
                if !movieParts.isEmpty {
                    var whole = mark
                    whole.otherView = .whole
                    movieForParts = TransitionLook.compose(live: image, liveRedactions: look.redactions, still: still, mark: whole)
                }
            } else {
                result = Looks.redact(look.redactions, on: image, spotlightFades: look.spotlightFades).cropped(to: extent)
                result = RedactionTrack.leaveVisible(look.redactions, original: image, on: result).cropped(to: extent) // fx B
            }
            if !overlaysDrawn {
                result = drawOverlays(result)
            }
            // The cursor is its own layer: zoomed and framed like the picture, laid over the captions and plates last.
            // In a transition it takes the live side's scale and blur, at full opacity.
            var cursor = look.cursor.map { Looks.cursorSprite($0, extent: extent).cropped(to: extent) }
            if let mark = look.transition, ownCanvasStill == nil {
                let side = TransitionLook.side(mark, live: true, extent: extent)
                cursor = cursor.map { TransitionLook.applySide(side, toLayer: $0, extent: extent) }
            }
            let toPictureBy = { (layer: CIImage, view: ZoomCurve.View) -> CIImage in
                var image = layer
                if view.scale > 1.0005 {
                    // Core Image counts y from the bottom; the project counts it from the top.
                    let rect = view.rect
                    let crop = CGRect(x: extent.minX + rect.minX * extent.width, y: extent.minY + (1 - rect.maxY) * extent.height,
                                      width: rect.width * extent.width, height: rect.height * extent.height)
                    image = image.cropped(to: crop)
                        .transformed(by: CGAffineTransform(translationX: -crop.minX, y: -crop.minY))
                        .transformed(by: CGAffineTransform(scaleX: extent.width / crop.width, y: extent.height / crop.height))
                }
                if outputScale != 1 {
                    image = image.transformed(by: CGAffineTransform(scaleX: outputScale, y: outputScale))
                }
                return image.cropped(to: CGRect(origin: .zero, size: picture))
            }
            let toPicture = { (layer: CIImage) -> CIImage in toPictureBy(layer, view) }
            result = toPicture(result)
            if let previous = look.previousView {
                result = Looks.motionBlur(from: previous, to: view, amount: look.motionBlur, on: result)
            }
            if !look.lenses.isEmpty {
                result = LensLook.draw(look.lenses, view: view, on: result)
            }
            cursor = cursor.map(toPicture)
            // R6 8 chapter label place: where the movie sits on the canvas, so the chapter's name goes beside it.
            var movieRect: CGRect?
            if let frame = pictureFrame {
                let placement = Looks.framePlacement(frame, picture: picture, canvas: size, focus: look.coverFocus, kept: look.kept)
                movieRect = placement.inner
                if let pose = look.tilt {
                    // The picture and its shadow turn as one; the background stays, the cursor turns with the picture.
                    let layers = Looks.frameLayers(frame, to: result, canvas: size, placement: placement)
                    result = TiltLook.apply(layers.picture, rect: layers.rect, pose: pose, canvas: size)
                        .composited(over: layers.background).cropped(to: CGRect(origin: .zero, size: size))
                    cursor = cursor.map {
                        TiltLook.apply(TiltLook.pin(placement.place($0).cropped(to: placement.inner), to: layers.rect), rect: layers.rect,
                                       pose: pose, canvas: size)
                    }
                } else {
                    result = Looks.applyFrame(frame, to: result, canvas: size, placement: placement)
                    cursor = cursor.map { placement.place($0).cropped(to: placement.inner) }
                }
            } else if let pose = look.tilt {
                // No frame: the picture tilts over black.
                let bounds = CGRect(origin: .zero, size: size)
                result = TiltLook.apply(TiltLook.pin(result, to: bounds), rect: bounds, pose: pose, canvas: size)
                    .composited(over: CIImage(color: .black).cropped(to: bounds)).cropped(to: bounds)
                cursor = cursor.map { TiltLook.apply(TiltLook.pin($0, to: bounds), rect: bounds, pose: pose, canvas: size) }
            }
            if !movieParts.isEmpty {
                let plain = movieForParts ?? TransitionLook.hidden(look.redactions, on: image, extent: extent)
                let movie = look.shapes.reduce(plain) {
                    Looks.drawShape($1.shape, drawn: $1.drawn, opacity: $1.opacity, on: $0).cropped(to: extent)
                }
                result = framed(drawMovieParts(result, movie, look.sourceUs))
            }
            // R5 4 canvas zoom: the framed canvas (picture, frame, background) and the cursor on it, before the
            // captions, keys and texts, which stay where they are on the export.
            if look.canvasView.scale > 1.0005 {
                movieRect = movieRect.map { Looks.zoomCanvasRect($0, view: look.canvasView, size: size) }
                result = Looks.zoomCanvas(result, view: look.canvasView, size: size)
                cursor = cursor.map { Looks.zoomCanvas($0, view: look.canvasView, size: size) }
            }
            // A canvas zoom's move smears the framed canvas as a picture zoom's smears the picture; the cursor stays sharp.
            if let previous = look.previousCanvasView, previous != look.canvasView {
                result = Looks.motionBlur(from: previous, to: look.canvasView, amount: look.motionBlur, on: result)
            }
            // The still's own canvas: its parts, its picture zoom, its cover crop, the same frame and tilt, its canvas zoom.
            // Clicks, lenses, the cursor, captions and texts stay the live side's.
            if let (mark, still) = ownCanvasStill {
                let bounds = CGRect(origin: .zero, size: size)
                var other = toPictureBy(TransitionLook.hidden(mark.otherRedactions, on: still, extent: extent), mark.otherView)
                if let frame = pictureFrame {
                    let placement = Looks.framePlacement(frame, picture: picture, canvas: size, focus: mark.otherCoverFocus, kept: mark.otherKept)
                    if let pose = look.tilt {
                        let layers = Looks.frameLayers(frame, to: other, canvas: size, placement: placement)
                        other = TiltLook.apply(layers.picture, rect: layers.rect, pose: pose, canvas: size)
                            .composited(over: layers.background).cropped(to: bounds)
                    } else {
                        other = Looks.applyFrame(frame, to: other, canvas: size, placement: placement)
                    }
                } else if let pose = look.tilt {
                    other = TiltLook.apply(TiltLook.pin(other, to: bounds), rect: bounds, pose: pose, canvas: size)
                        .composited(over: CIImage(color: .black).cropped(to: bounds)).cropped(to: bounds)
                }
                if !movieParts.isEmpty {
                    other = framed(drawMovieParts(other, TransitionLook.hidden(mark.otherRedactions, on: still, extent: extent), mark.otherSourceUs))
                }
                if mark.otherCanvasView.scale > 1.0005 {
                    other = Looks.zoomCanvas(other, view: mark.otherCanvasView, size: size)
                }
                result = TransitionLook.blend(live: result.cropped(to: bounds), still: other.cropped(to: bounds), mark: mark)
            }
            // On a canvas blend the cursor, which lies over the blended canvases, moves with its own side's.
            if let (mark, _) = ownCanvasStill {
                let bounds = CGRect(origin: .zero, size: size)
                let side = TransitionLook.side(mark, live: true, extent: bounds)
                cursor = cursor.map { TransitionLook.applySide(side, toLayer: $0, extent: bounds) }
            }
            // What stands behind the person, then the layers under the texts. The person is cut out of the finished canvas,
            // so the mask takes the same way there as the picture. In a crossfade it is the mask of the live side.
            let onCanvas = look.layers.contains { if case let .media(layer) = $0 { layer.on == .picture } else { false } }
                ? Looks.sourceToCanvas(view: view, frame: pictureFrame, picture: picture, canvas: size, coverFocus: look.coverFocus, kept: look.kept,
                                       tilt: look.tilt, canvasView: look.canvasView)
                : nil
            let moment = DrawnLayer.Moment(clip: look.clip, onCanvas: onCanvas.map { map in { map.point($0) } })
            let depth = { (wanted: EditProject.MediaLayer.Depth) in
                look.layers.compactMap { layer -> EditProject.MediaLayer? in
                    guard case let .media(layer) = layer, layer.behind == wanted, !layer.hidden, layer.opacity > 0,
                          look.sourceUs >= layer.startUs, look.sourceUs < layer.endUs else { return nil }
                    return layer
                }
            }
            let behindLayers = depth(.person), behindTexts = look.texts.filter { $0.note.behind == .person }
            if !behindLayers.isEmpty || !behindTexts.isEmpty {
                let bounds = CGRect(origin: .zero, size: size)
                let person = matte.map { matte -> CIImage in
                    let mask = matte.mask(atSourceUs: look.sourceUs, extent: extent)
                    var placed = toPicture(mask)
                    if let frame = pictureFrame {
                        let placement = Looks.framePlacement(frame, picture: picture, canvas: size, focus: look.coverFocus, kept: look.kept)
                        placed = placement.place(placed).cropped(to: placement.inner)
                        if let pose = look.tilt {
                            let rect = Looks.frameLayers(frame, to: result, canvas: size, placement: placement).rect
                            placed = TiltLook.apply(TiltLook.pin(placed, to: rect), rect: rect, pose: pose, canvas: size)
                        }
                    } else if let pose = look.tilt {
                        placed = TiltLook.apply(TiltLook.pin(placed, to: bounds), rect: bounds, pose: pose, canvas: size)
                    }
                    placed = drawMovieParts(placed.composited(over: CIImage(color: .black).cropped(to: bounds)), mask, look.sourceUs)
                    if let room { placed = room.place(placed).cropped(to: room.inner).composited(over: CIImage(color: .black).cropped(to: bounds)) }
                    if look.canvasView.scale > 1.0005 { placed = Looks.zoomCanvas(placed, view: look.canvasView, size: size) }
                    return placed.cropped(to: bounds)
                }
                for layer in behindLayers where layer.source == .movie {
                    // Without a matte nobody can be cut out, and a picture that only turns grey says nothing.
                    guard let person else { continue }
                    let picture = result.cropped(to: bounds)
                    switch layer.look ?? .cutOut {
                    case .cutOut: result = MatteLook.cutOut(picture, person: person, amount: layer.opacity)
                    case .depth:
                        let share = Double(look.sourceUs - layer.startUs) / Double(max(1, layer.endUs - layer.startUs))
                        result = MatteLook.depth(picture, person: person, towards: CGPoint(x: layer.x, y: layer.y), share: share)
                    }
                }
                let front = result.cropped(to: bounds)
                var drawn = front
                for layer in behindLayers where layer.source != .movie {
                    drawn = media.draw(layer, at: look.sourceUs, on: drawn, canvas: size, moment: moment)
                }
                for text in behindTexts {
                    drawn = (text.card.map { Looks.drawCard(text.note, scene: $0, ink: zoom.cardInk, on: drawn, size: size) }
                        ?? Looks.drawText(text.note, opacity: text.opacity, plates: zoom.keyPlates, on: drawn, size: size,
                                          sinceUs: text.sinceUs, pose: text.pose)).cropped(to: bounds)
                }
                result = person.map { MatteLook.inFront(of: drawn, picture: front, person: $0) } ?? drawn
            }
            for layer in depth(.texts) where layer.source != .movie {
                result = media.draw(layer, at: look.sourceUs, on: result, canvas: size, moment: moment)
            }
            var captionUsed: CGFloat = 0
            if let caption = look.caption {
                // The camera bubble while it shows, in Core Image space: the caption wraps short of it or lifts above it.
                let bubble = look.camera.flatMap { camera -> CGRect? in
                    guard cameraFeed != nil, camera.shows(atSourceUs: look.sourceUs) else { return nil }
                    let rect = camera.rect(canvas: size)
                    return CGRect(x: rect.minX, y: size.height - rect.maxY, width: rect.width, height: rect.height)
                }
                let drawn = caption.look.map {
                    Looks.drawCaptionCard(caption.line, look: $0, atSourceUs: look.sourceUs, speed: look.speed, settings: caption.settings,
                                          ink: zoom.cardInk, on: result, size: size, avoid: bubble)
                } ?? Looks.drawCaption(caption.line, track: caption.track, settings: caption.settings, on: result, size: size,
                                       highlight: caption.highlight, avoid: bubble)
                result = drawn.image.cropped(to: CGRect(origin: .zero, size: size))
                captionUsed = drawn.used
            }
            if let key = look.key {
                let sameEdge = look.caption?.settings.position == key.settings.position
                result = Looks.drawKey(key.label, opacity: key.opacity, plates: zoom.keyPlates, settings: key.settings, on: result,
                                       size: size, below: sameEdge ? captionUsed - min(size.width, size.height) * 0.05 : 0)
                    .cropped(to: CGRect(origin: .zero, size: size))
            }
            for text in look.texts where text.note.behind == nil {
                result = (text.card.map { Looks.drawCard(text.note, scene: $0, ink: zoom.cardInk, on: result, size: size) }
                    ?? Looks.drawText(text.note, opacity: text.opacity, plates: zoom.keyPlates, on: result, size: size,
                                      sinceUs: text.sinceUs, pose: text.pose))
                    .cropped(to: CGRect(origin: .zero, size: size))
            }
            // fx B (round 4)
            if let badge = look.speedBadge {
                result = SpeedBadge.draw(badge, plates: zoom.keyPlates, on: result, size: size)
                    .cropped(to: CGRect(origin: .zero, size: size))
            }
            for layer in look.layers {
                switch layer {
                case .camera:
                    if let cameraFeed, let camera = look.camera {
                        result = cameraFeed.draw(camera, atSourceUs: look.sourceUs, on: result, canvas: size)
                            .cropped(to: CGRect(origin: .zero, size: size))
                    }
                case let .media(layer) where layer.source == .movie || layer.behind != nil:
                    continue
                case let .media(layer):
                    result = media.draw(layer, at: look.sourceUs, on: result, canvas: size, moment: moment)
                }
            }
            if let cursor {
                result = cursor.composited(over: result).cropped(to: CGRect(origin: .zero, size: size))
            }
            // R4 10 progress bar: over everything, as the player's own chrome would be.
            if let progress = look.progress {
                result = Looks.drawProgress(progress, plates: zoom.keyPlates, on: result, size: size, movie: movieRect)
                    .cropped(to: CGRect(origin: .zero, size: size))
            }
            request.finish(with: result, context: nil)
        }
        videoComposition.renderSize = size
        videoComposition.frameDuration = CMTime(value: 1, timescale: CMTimeScale(fps.rounded()))
        // AVPlayerItem and the export session raise an Objective-C exception for an invalid frame duration or size,
        // which Swift cannot catch and which leaves the main thread's executor state broken: refuse it here instead.
        guard videoComposition.frameDuration.isValid, videoComposition.frameDuration > .zero,
              size.width >= 2, size.height >= 2 else {
            throw RenderError.badComposition("frame duration \(videoComposition.frameDuration.seconds) s, size \(Int(size.width))×\(Int(size.height))")
        }
        // The CI-filter initializer times frames by the source track; a screen recording has a variable rate, and a
        // sped-up clip packs its frames closer (2× gave 74 fps). Without a timing track `frameDuration` decides.
        videoComposition.sourceTrackIDForFrameTiming = kCMPersistentTrackID_Invalid

        let sound = project.audio.include ? try await SoundHoles.filled(asset) : asset
        // A track alone does not retain its source asset through the inserts.
        defer { withExtendedLifetime(sound) {} }
        let tracks = project.audio.include ? try await sound.loadTracks(withMediaType: .audio) : []
        // A saved edit carries its sidecar identities even when exported without an open editor session.
        let mixedFrom = audioFacts?.mixedFrom ?? (project.audio.lanes ?? []).compactMap { lane -> EditProject.AudioFacts.Mixed? in
            guard lane.source == .mic || lane.source == .system, let file = lane.file else { return nil }
            return .init(source: lane.source, file: file, offsetMs: lane.offsetMs)
        }
        let facts = EditProject.AudioFacts(movieTracks: tracks.count, mixedFrom: mixedFrom)
        let lanes = project.audioLanes(facts: facts)
        var inputs: [AVMutableAudioMixInputParameters] = []
        if project.audio.include {
            let mix = SourceAudioMix(composition: composition, clips: TimelineMap.placed(project), leadUs: cardSpans.leadUs,
                                     cuts: Declick.cuts(in: project), lengthUs: project.outputDurationUs,
                                     crossings: JoinSound.crossings(in: project))
            let movieSpan = 0..<project.source.durationUs
            var played = Set(project.movieTracksPlayed(lanes, facts: facts))
            for lane in lanes where lane.source != .music && lane.source != .voiceover {
                let gain = lane.muted ? 0 : Float(lane.volume * project.audio.volume)
                let muted = (lane.mutedRanges ?? []).compactMap { $0.endUs > $0.startUs ? $0.startUs..<$0.endUs : nil }
                if let file = lane.file {
                    inputs += await mix.file(AVURLAsset(url: media.fileURL(file)), gain: gain, span: movieSpan,
                                             originUs: Int64(lane.offsetMs) * 1000, muted: muted, warnings: warnings)
                } else if let i = lane.track, played.remove(i) != nil {
                    inputs += try await mix.add(tracks[i], gain: gain, span: movieSpan, muted: muted)
                }
            }
            for layer in project.layers?.media ?? [] where layer.kind == .video && layer.videoSound && !layer.hidden {
                guard layer.endUs > layer.startUs, let feed = media.video(layer) else { continue }
                let origin = layer.startUs - feed.startUs(for: layer)
                inputs += await mix.file(feed.asset, gain: Float(project.audio.volume), span: layer.startUs..<layer.endUs,
                                         originUs: origin, periodUs: layer.loop ? feed.durationUs : nil, warnings: warnings)
            }
        }
        // R4 9 intro and end cards: the music runs under the cards too; everything the movie times moves by the intro.
        var soundProject = project
        let voices = project.audio.voiceovers ?? []
        let voiceLanes = Dictionary(lanes.filter { $0.source == .voiceover }.compactMap { lane in
            EditProject.voiceover(forLaneID: lane.id, in: voices).map { ($0.id, lane) }
        }, uniquingKeysWith: { first, _ in first })
        soundProject.audio.voiceovers = project.audio.voiceovers?.compactMap { original in
            var clip = original
            let url = media.fileURL(clip.file)
            guard FileManager.default.fileExists(atPath: url.path) else {
                warnings.skipped(url)
                return nil
            }
            clip.file = url.path
            if let lane = voiceLanes[clip.id] {
                clip.volume *= lane.muted ? 0 : lane.volume
            }
            return clip
        }
        if var music = project.audio.music {
            music.file = media.fileURL(music.file).path
            if let lane = lanes.first(where: { $0.source == .music && $0.id == "music" }) {
                music.volume *= lane.muted ? 0 : lane.volume
            }
            var duckingProject = soundProject
            duckingProject.audio.voiceovers?.removeAll { clip in
                voiceLanes[clip.id].map { $0.muted || $0.volume == 0 } ?? false
            }
            if let parameters = try await MusicMix.add(music, to: composition, lengthUs: Int64((cursor.seconds * 1_000_000).rounded()),
                                                       project: duckingProject, lines: zoom.captionLines, offsetUs: cardSpans.leadUs,
                                                       cards: cardSpans, movieUs: movieUs) {
                inputs.append(parameters)
            } else if !FileManager.default.fileExists(atPath: music.file) {
                warnings.skipped(URL(fileURLWithPath: music.file))
            }
        }
        if project.clicks?.sound == true, let parameters = try await ClickSound.add(to: composition, project: project, offsetUs: cardSpans.leadUs) {
            inputs.append(parameters)
        }
        // R4 voiceover clips
        inputs += await VoiceoverMix.add(to: composition, project: soundProject, movieUs: movieUs, cards: cardSpans)
        var audioMix: AVAudioMix?
        if !inputs.isEmpty {
            let mix = AVMutableAudioMix()
            mix.inputParameters = inputs
            audioMix = mix
        }
        return Rendered(composition: composition, videoComposition: videoComposition, audioMix: audioMix, renderSize: size,
                        frameUs: frameUs(fps: fps), warningLog: warnings)
    }
}

/// Writes a project's movie with AVFoundation's hardware encoder, off the main actor; only the progress and the cancel
/// check run on it, every 0.25 s (AVAssetExportSession has no progress callback before macOS 15). The export never
/// overwrites its input.
@MainActor
final class EditExporter {
    struct Result {
        let url: URL
        let seconds: Double
        let bytes: Int64
        let warnings: [String]
    }

    /// The MP4's likely size before it is made: screen exports measured at about 0.082 bits per pixel and frame with
    /// H.264 (1152 × 720 at 60 fps for 20 s gave 10.3 MB), HEVC about 40 % less. An estimate for the Export tab, at
    /// the rate the export writes (`EditRenderer.plannedOutput`): a 30 fps export has half the frames of a 60 fps one.
    nonisolated static func estimatedBytes(size: CGSize, lengthUs: Int64, codec: EditProject.Codec, fps: Double) -> Int64 {
        let bitsPerSecond = Double(size.width * size.height) * fps * 0.082 * (codec == .hevc ? 0.6 : 1)
        return Int64(bitsPerSecond / 8 * Double(lengthUs) / 1_000_000)
    }

    /// Where an export goes, the rule of `exportTargetOf` in edit.ts: the file chosen with Change… (its extension set
    /// to the format; `~/` is the home folder, an older relative one is beside the movie), else beside the movie, named
    /// after the recording's title ("cursor test 1.mp4") or `<movie>-edited` for a plain movie, with "-2", "-3" so an
    /// export never overwrites a file. A part (OUTPUT µs) is `<whole name>-part-<from>-<to>` (seconds, one decimal) in
    /// the whole target's folder, so it never takes the whole edit's file.
    nonisolated static func outputURL(for project: EditProject, format: EditProject.ExportFormat = .mp4,
                                      part: (fromUs: Int64, toUs: Int64)? = nil) -> URL {
        let folder = URL(fileURLWithPath: project.source.video).deletingLastPathComponent()
        let chosen = !project.export.output.isEmpty
        var place = folder
        var name = defaultName(for: project)
        if chosen {
            let path = (project.export.output as NSString).expandingTildeInPath
            let url = (path.hasPrefix("/") ? URL(fileURLWithPath: path) : folder.appendingPathComponent(path)).standardizedFileURL
            place = url.deletingLastPathComponent()
            name = url.deletingPathExtension().lastPathComponent
        }
        if let part {
            let seconds = { (us: Int64) in String(format: "%.1f", Double(us) / 1_000_000) }
            name += "-part-\(seconds(part.fromUs))-\(seconds(part.toUs))"
        }
        var candidate = place.appendingPathComponent("\(name).\(format.rawValue)")
        guard !chosen else { return candidate }
        var counter = 2
        while FileManager.default.fileExists(atPath: candidate.path) {
            candidate = place.appendingPathComponent("\(name)-\(counter).\(format.rawValue)")
            counter += 1
        }
        return candidate
    }

    /// The recording's title made safe for a file name, else `<movie>-edited`.
    nonisolated static func defaultName(for project: EditProject) -> String {
        let source = URL(fileURLWithPath: project.source.video)
        let manifest = source.deletingLastPathComponent().appendingPathComponent("recording.json")
        if let data = try? Data(contentsOf: manifest),
           let title = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["title"] as? String {
            let safe = title.replacingOccurrences(of: "/", with: "-").replacingOccurrences(of: ":", with: "-")
                .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
            if !safe.isEmpty { return String(safe.prefix(80)) }
        }
        return source.deletingPathExtension().lastPathComponent + "-edited"
    }

    /// `isCancelled` is read every 0.25 s while the session runs; true stops it, removes the partial file and throws a
    /// CancellationError. Both closures run on the main actor; the rest (the cursor track, the composition, the files)
    /// does not.
    nonisolated static func export(project: EditProject, to url: URL, audioFacts: EditProject.AudioFacts? = nil, maxFps: Double? = nil,
                                   isCancelled: @escaping @MainActor () -> Bool = { false },
                                   onProgress: @escaping @MainActor (Double) -> Void) async throws -> Result {
        do {
            return try await exportOnce(project: project, to: url, audioFacts: audioFacts, maxFps: maxFps, isCancelled: isCancelled, onProgress: onProgress)
        } catch let ExportError.stoodStill(at) {
            // The media services went silent, before the first picture or in the middle. A new session gets new ones.
            HubPerf.log("recorder: the export stood still at \(Int(at * 100)) %, so it starts once more")
            return try await exportOnce(project: project, to: url, audioFacts: audioFacts, maxFps: maxFps, isCancelled: isCancelled, onProgress: onProgress)
        }
    }

    private nonisolated static func exportOnce(project: EditProject, to url: URL, audioFacts: EditProject.AudioFacts?, maxFps: Double?,
                                               isCancelled: @escaping @MainActor () -> Bool,
                                               onProgress: @escaping @MainActor (Double) -> Void) async throws -> Result {
        let started = Date()
        // Symlinks resolved on both sides (as the CLI's renderInto does), so a link to the movie or /private/tmp is refused.
        guard url.resolvingSymlinksInPath().path != URL(fileURLWithPath: project.source.video).resolvingSymlinksInPath().path else {
            throw ExportError.overwritesInput(url.path)
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: project.source.video))
        let zoom = ZoomState(project: project, cursor: CursorTrack.load(project.source.cursor))
        // R4 9 intro and end cards: only the export plays them.
        let rendered = try await EditRenderer.render(project: project, asset: asset, zoom: zoom, maxHeight: project.export.maxHeight,
                                                     cards: true, size: project.export.size, maxFps: maxFps, audioFacts: audioFacts)
        let preset = project.export.codec == .hevc ? AVAssetExportPresetHEVCHighestQuality : AVAssetExportPresetHighestQuality
        guard let session = AVAssetExportSession(asset: rendered.composition, presetName: preset) else {
            throw ExportError.noSession(preset)
        }
        // Refused before any work, so a refused export leaves no partial file behind.
        if FileManager.default.fileExists(atPath: url.path) { throw ExportError.exists(url.path) }
        let partial = url.deletingPathExtension().appendingPathExtension("partial.mp4")
        try? FileManager.default.removeItem(at: partial)
        session.outputURL = partial
        session.outputFileType = .mp4
        session.videoComposition = rendered.videoComposition
        session.audioMix = rendered.audioMix
        session.shouldOptimizeForNetworkUse = true
        let end = await ExportWatch().run(session, file: partial, isCancelled: isCancelled, onProgress: onProgress)
        let cancelled = await MainActor.run { isCancelled() }
        if case .silent(let at) = end {
            try? FileManager.default.removeItem(at: partial)
            throw cancelled ? CancellationError() : ExportError.stoodStill(at: at)
        }
        if session.status == .cancelled || cancelled {
            try? FileManager.default.removeItem(at: partial)
            throw CancellationError()
        }
        guard session.status == .completed else {
            try? FileManager.default.removeItem(at: partial)
            throw ExportError.failed(session.error.map(explained) ?? "status \(session.status.rawValue)")
        }
        // The finished file appears under its name in one step, so a reader never sees half a movie.
        if FileManager.default.fileExists(atPath: url.path) {
            try? FileManager.default.removeItem(at: partial)
            throw ExportError.exists(url.path)
        }
        try FileManager.default.moveItem(at: partial, to: url)
        await MainActor.run { onProgress(1) }
        let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
        return Result(url: url, seconds: Date().timeIntervalSince(started), bytes: bytes,
                      warnings: rendered.warnings.map(\.message))
    }

    enum ExportError: LocalizedError {
        case overwritesInput(String)
        case noSession(String)
        case failed(String)
        case exists(String)
        /// At this progress, from 0 to 1.
        case stoodStill(at: Double)

        var errorDescription: String? {
            switch self {
            case let .stoodStill(at): "the export stood still at \(Int(at * 100)) %, also the second time, so it was stopped; try it again"
            case let .overwritesInput(path): "the export would overwrite its input \(path); pick another file"
            case let .noSession(preset): "AVFoundation has no export session for preset \(preset)"
            case let .failed(message): "the export failed: \(message)"
            case let .exists(path): "\(path) exists already; the export never overwrites a file"
            }
        }
    }
}

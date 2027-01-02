import Foundation
import GenesisKitEditing

/// One edit of one recording: what to keep (clips), where to zoom, the audio and the export settings. It is saved as
/// `edit.json` beside the recording (or beside a plain movie as `<name>.edit.json`), and the TypeScript side reads and
/// writes the same shape (src/utils/recording-editor/project.ts), so an agent and this window edit one document.
/// Every time is in microseconds of the SOURCE movie, so a cut never moves a zoom.
struct EditProject: Codable, Equatable {
    static let currentVersion = 1

    var version = EditProject.currentVersion
    var source: Source
    /// The kept parts of the source, in playback order. A cut is the space between two clips.
    var clips: [Clip]
    var zooms: [Zoom] = []
    var audio = AudioSettings()
    var export = ExportSettings()
    /// Clicks drawn from the cursor track; nil is off. Optional, so a file from before it decodes.
    var clicks: Clicks?
    /// The movie on a background with padding, rounded corners and a shadow; nil is the plain movie.
    var frame: Frame?
    /// The drawn cursor, for a movie recorded without the system cursor; nil is `Cursor()` (shown, smoothed).
    var cursor: Cursor?
    /// The spoken lines drawn over the picture, from the movie's cached transcript; nil is off.
    var captions: Captions?
    /// The ⌘/⌃ shortcuts the recording kept, drawn as they were pressed; nil is off.
    var keys: Keys?
    /// Parts of the source picture hidden for a time; nil is none. Optional, so an older file decodes.
    var redactions: [Redaction]?
    /// Lines of text over the picture for a time (titles, step names); nil is none.
    var texts: [TextNote]?
    /// Arrows, boxes and circles over the source picture for a time; nil is none.
    var shapes: [Shape]?
    /// Corrections to the cached transcript; nil is none.
    var transcript: TranscriptSettings?
    /// How the picture moves through a zoom; nil is `Motion()`.
    var motion: Motion?
    /// The timeline's effect lanes in order; nil is `EffectLanes.defaults` (src/utils/recording-editor/lanes.ts).
    var lanes: [EffectLane]?
    /// The camera recorded beside the screen, drawn as a bubble; nil is none (Render/CameraLayer.swift).
    var camera: Camera?
    /// Bottom-to-top picture layers. Without a stack the recorded camera keeps its original place.
    var layers: LayerStack?
    /// The matte of the person, a JSON beside the movie (Render/MatteLayers.swift); nil is none.
    var matte: String?
    /// Moments marked while editing (the range popover's Add Marker), in source order; nil is none. The recording's
    /// own markers stay in recording.json. Written by the `marker` op (src/utils/recording-editor/project.ts).
    var markers: [Marker]?
    /// Round 4 fx-render: transitions at the joins of two clips (Render/RenderFx.swift); nil is a hard cut everywhere.
    var transitions: Transitions?
    /// Round 4 fx-render: magnifier lenses over source ranges; nil is none.
    var lens: Lens?
    /// Round 4 fx-render: the 3D tilt of the framed picture; nil is flat.
    var tilt: Tilt?
    /// Colour (Render/Grade.swift); nil is as recorded.
    var grade: Grade?
    // fx B (round 4): private data, smooth cursor, typing and waiting speed-ups (private-data.ts, cursor-smooth.ts and
    // waits.ts in src/utils/recording-editor). Optional, so an older file decodes; nil is off.
    /// The private hits a `hidePrivate` op already hid.
    var privacy: Privacy?
    /// The smooth cursor; nil keeps `cursor.smoothing` and `cursor.hideAfterMs`.
    var cursorSmooth: CursorSmooth?
    /// The "⏩ 6x" badge over sped-up parts; nil is no badge.
    var autoSpeed: AutoSpeed?
    /// Raised by every save, so a reader knows the file changed and who changed it last.
    var revision = 0
    var updatedBy: String?
    // R4 6 animated captions
    /// The looks that the texts and the captions of this edit use, by id (TextLook.swift).
    var looks: [String: TextLook]?
    /// The look of the captions; nil shows each line at once on a dark plate.
    var captionsLook: String?
    // R4 10 progress bar and chapter strip
    /// A bar along the bottom showing the share played, divided at the markers; nil is none.
    var progress: ProgressBar?
    // R4 9 intro and end cards
    /// A title card before the movie and an end card after it, played by the export only; nil is none.
    var cards: Cards?
    // R5 5 redaction edges
    /// How the hiding parts close small holes (Render/RedactionEdges.swift); nil is `RedactionJoins()`.
    var redactionJoins: RedactionJoins?

    struct RedactionJoins: Codable, Equatable {
        /// A hiding part that ends this close before a cut is drawn up to the cut, one that starts this close after a
        /// cut is drawn from it, and two hiding parts with a gap this short meet; 0 leaves every part as placed.
        var snapMs = 250
    }

    struct Cards: Codable, Equatable {
        var intro: IntroCard?
        var end: EndCard?
    }

    struct IntroCard: Codable, Equatable {
        var title: String
        var subtitle: String?
        /// A picture file, absolute.
        var logo: String?
        var date: String?
        var seconds = 3.0
    }

    struct EndCard: Codable, Equatable {
        var text: String
        var link: String?
        /// A QR code of `link` under it.
        var qr = false
        var seconds = 3.0
    }

    /// `height` is a share of the canvas's short side; each chapter's name shows for `chapterMs` when it starts.
    struct ProgressBar: Codable, Equatable {
        var show = true
        var color = "#FFFFFF"
        var height = 0.008
        var chapters = true
        var chapterMs = 2000
        // R6 8 chapter label place: nil is auto (the frame's free area).
        var chapterPlace: ChapterPlace?
    }

    // R6 8 chapter label place
    enum ChapterPlace: String, Codable, CaseIterable {
        case auto, topLeft, topRight, bottomLeft, bottomRight
    }

    // R4 6 animated captions and texts
    enum CaptionKind: String, Codable, CaseIterable {
        case line, karaoke
    }

    struct CaptionsStyle: Equatable {
        var kind: CaptionKind = .karaoke
        /// #RRGGBB of the words said so far.
        var color = "#FFD60A"
    }

    enum TextAnimation: String, Codable, CaseIterable {
        case fade, typewriter, slideUp
    }

    /// How a text comes in over `ms`; nil on a text is the 0.2 s fade.
    struct TextAnimate: Codable, Equatable {
        var kind: TextAnimation
        var ms = 600
    }

    /// A moment marked while editing, at SOURCE microseconds; `id` is what the `unmarker` op takes.
    struct Marker: Codable, Equatable, Identifiable {
        var id: String
        var atUs: Int64
        var label: String
    }

    struct Source: Codable, Equatable {
        /// The movie, absolute.
        var video: String
        /// The cursor track (`cursor.jsonl`) when the recorder wrote one.
        var cursor: String?
        /// The library recording id, when the movie belongs to one.
        var recording: String?
        var durationUs: Int64
        var width: Int
        var height: Int
    }

    struct Clip: Codable, Equatable, Identifiable {
        var id: String
        var fromUs: Int64
        var toUs: Int64
        /// 0.02 to 16; 2 plays the clip in half its time.
        var speed: Double = 1
        /// Only `cut`: words were cut out before this piece, so its sound starts at once. A join's own sound wins.
        var joinSound: TransitionSound?

        var sourceDurationUs: Int64 { max(0, toUs - fromUs) }
        /// A speed the decoder would refuse (0, negative, or not finite) plays at 1 rather than trapping on Int64(inf).
        var outputDurationUs: Int64 {
            guard speed.isFinite, speed > 0 else { return sourceDurationUs }
            return Int64((Double(sourceDurationUs) / speed).rounded())
        }
    }

    enum ZoomMode: String, Codable, CaseIterable {
        case manual
        /// The focus follows the recorded cursor (the manual focus when the recording has no cursor track).
        case follow
    }

    struct Zoom: Codable, Equatable, Identifiable {
        var id: String
        var startUs: Int64
        var endUs: Int64
        /// 1.0 to 4.0: 1.5 shows two thirds of the width.
        var scale: Double = 1.5
        var mode: ZoomMode = .manual
        /// The centre of the zoomed view, 0...1 from the top left of the frame.
        var focusX = 0.5
        var focusY = 0.5
        /// How long the zoom takes to reach its scale, and to leave it.
        var easeInMs = 450
        var easeOutMs = 450
        /// The effect lane it sits on (EffectLanes.swift); nil is the first lane that holds its kind.
        var lane: String?
        // R5 4 canvas zoom
        /// `.canvas` zooms the whole framed export (its focus is 0...1 of the canvas); nil zooms inside the picture.
        var target: ZoomTarget?
        /// "auto" when autoZoom made it (a later autoZoom replaces only those); nil is the user's own zoom.
        var origin: String?
        /// How close and where over time, inside its ways in and out; it wins over the scale and the focus.
        var track: [ZoomKey]?
    }

    // R5 4 canvas zoom
    enum ZoomTarget: String, Codable, CaseIterable {
        case picture, canvas
    }

    struct AudioSettings: Codable, Equatable {
        var include = true
        /// 0 to 2 (200 %).
        var volume = 1.0
        /// Muted source audio tracks by index (0 is the first audio track of the movie).
        var mutedTracks: [Int] = []
        /// Absent until a lane is saved. Old files derive their lanes from the movie and mutedTracks.
        var lanes: [AudioLane]?
        /// A sound file under the movie; nil is none. Optional, so an older file decodes.
        var music: Music?
        /// Noise reduction on export, applied by the TypeScript export (src/utils/recording-editor/denoise.ts); kept
        /// here so a save from the editor does not drop it. nil is none.
        var denoise: Denoise?
        // R4 voiceover clips
        /// Extra sound files played from source times, in source order; nil is none.
        var voiceovers: [Voiceover]?
        // R4 8 music ducking
        /// How far the music drops under speech; nil keeps `Music.duck` (src/utils/recording-editor/voiceovers.ts).
        var ducking: Ducking?
    }

    // R4 voiceover clips
    /// A sound file (a narration) that plays from SOURCE time `atUs` at its own speed for `durationUs`, measured
    /// when it was added; `id` is what the `unvoiceover` op takes.
    struct Voiceover: Codable, Equatable, Identifiable {
        /// The card a voiceover plays over instead of the movie (voiceovers.ts `VOICEOVER_CARDS`).
        enum Card: String, Codable, Equatable {
            case intro
            case end
        }

        var id: String
        /// A source time, or with `card` the time from that card's first frame.
        var atUs: Int64
        /// Round 3 (2026-11-08): it plays over this card in the export; the preview has no cards and leaves it out.
        var card: Card?
        var file: String
        var durationUs: Int64
        /// How far into the file it starts playing; nil is its beginning, and `durationUs` plays from there. A part
        /// export (TimelineMap.part) sets it for a line that started before the part.
        var skipUs: Int64?
        /// 0 to 2.
        var volume = 1.0
        var label: String?
    }

    // R4 8 music ducking
    /// The music drops `db` under the transcript's lines and the voiceovers (each switchable), over `fadeMs`.
    struct Ducking: Codable, Equatable {
        var db = 12.0
        var fadeMs = 300
        var transcript = true
        var voiceovers = true
    }

    /// The export's noise reduction: `afftdn` turns the noise down by `reductionDb` on the chosen audio tracks.
    struct Denoise: Codable, Equatable {
        var method = "afftdn"
        var reductionDb = 12.0
        /// nil cleans every audio track.
        var tracks: [Int]?
        /// A strength per track ("1": 20) where it differs from `reductionDb`.
        var trackReductionDb: [String: Double]?

        func strength(ofTrack track: Int) -> Double { trackReductionDb?[String(track)] ?? reductionDb }

        func cleans(track: Int) -> Bool { tracks?.contains(track) ?? true }
    }

    /// Music looped under the movie, fading in and out, and quieter (`duck`) while a transcript line plays.
    struct Music: Codable, Equatable {
        var file: String
        /// 0 to 1.
        var volume = 0.25
        /// How much quieter under speech: 0.6 drops it to 40 %.
        var duck = 0.6
        var fadeMs = 1500
        /// Where in the file it starts; nil is its beginning.
        var startMs: Int?
        /// false plays the file once; nil loops it to the movie's length.
        var loop: Bool?
        /// Set by a part export (TimelineMap.part): where the part's first frame plays in the whole export, after its
        /// intro card, and how long the whole export is. The music goes on from that place in its file and fades only
        /// at the whole's ends (MusicMix), so the part sounds like the same stretch of the whole.
        var inWhole: InWhole?

        struct InWhole: Codable, Equatable {
            var atUs: Int64
            var lengthUs: Int64
        }
    }

    struct Clicks: Codable, Equatable {
        var highlight = true
        /// #RRGGBB.
        var color = "#FFD60A"
        /// The disc's largest radius, as a fraction of the recorded picture's height; drawn on the picture before the
        /// zoom and the frame, so it zooms and frames with it.
        var radius = 0.03
        var durationMs = 450
        /// A soft tick at each click in the sound; nil is off.
        var sound: Bool?

        /// The clicks after the Click sound switch turns the tick on or off. A clicks object this switch makes starts
        /// with the rings off, so asking for the tick never draws rings; rings that are already on stay on.
        static func settingSound(_ on: Bool, in clicks: Clicks?) -> Clicks {
            var next = clicks ?? Clicks(highlight: false)
            next.sound = on ? true : nil
            return next
        }
    }

    struct Cursor: Codable, Equatable {
        var show = true
        /// 0.5 to 3 times the recorded size.
        var size = 1.0
        /// 0 (the raw path) to 1 (the path averaged over ±120 ms).
        var smoothing = 0.5
        /// Fades the cursor out after it stood still this long; nil or 0 keeps it. Optional, so an older file decodes.
        var hideAfterMs: Int?
    }

    struct Motion: Codable, Equatable {
        /// 0 keeps each frame of a pan or a zoom sharp; 1 smears it over the whole frame's move (a 360° shutter).
        var blur = 0.5
    }

    enum CaptionPosition: String, Codable, CaseIterable {
        case bottom, top
    }

    struct Captions: Codable, Equatable {
        var show = true
        /// The text height, as a fraction of the output's short side.
        var size = 0.038
        var position: CaptionPosition = .bottom
    }

    enum RedactionStyle: String, Codable, CaseIterable {
        case blur, pixelate, black, spotlight
    }

    /// A spotlight's lit shape; nil is rounded.
    enum SpotlightCutout: String, Codable, CaseIterable {
        case rounded, rect, circle
    }

    /// A rectangle of the SOURCE picture (0...1 from its top left) hidden from `startUs` to `endUs`; it moves with a
    /// zoom, because it is drawn before it.
    struct Redaction: Codable, Equatable, Identifiable {
        var id: String
        var startUs: Int64
        var endUs: Int64
        var x: Double
        var y: Double
        var width: Double
        var height: Double
        var style: RedactionStyle = .blur
        /// What it hides ("API token"), for the lists; absent shows the style.
        var label: String?
        /// Moves with the drawn cursor, centred on it, keeping its size; nil is still.
        var follow: Bool?
        /// A spotlight's dim around it (0.2...0.95 black); nil is `Looks.spotlightDim`.
        var dim: Double?
        var cutout: SpotlightCutout?
        /// The effect lane it sits on (EffectLanes.swift); nil is the first lane that holds its kind.
        var lane: String?
        // fx B (round 4)
        /// Keyframes of the rectangle (a part that follows its text through a scroll); nil keeps x, y, width, height.
        var track: [TrackKey]?
        /// Areas the part leaves visible (a toast over the text); nil is none.
        var exclude: [Box]?
        // R5 5 redaction edges
        /// A spotlight's dim fades in and out over this many ms (capped at a third of its length); 0 is a hard cut,
        /// nil is 200. The hiding styles never fade: they cover fully from their first frame to their last.
        var fadeMs: Int?
        /// A pixelate block's side in source pixels (2 to 256); nil is 1.8 % of the picture's height, at least 8.
        var cell: Double?
        // R6 1 moving text, R6 7 the request
        /// A part hideText or hidePrivate made: its hit, how sure its place is and the request; nil on a hand-made part.
        var hide: Hide?
        // R8 11
        /// A spotlight's soft edge: the dim rises from none at the lit shape to full at this distance (a share of the
        /// picture's short side, 0...0.5); nil or 0 is a sharp edge.
        var dimAround: Double?
    }

    /// R6 1, R6 7: where a hidden part came from (hideText or hidePrivate) and how sure its place is. The editor keeps
    /// it as it is, so a save from the window does not drop it.
    struct Hide: Codable, Equatable {
        var by: String
        var hit: String
        /// The band a moving text may cross where it could not be followed, not the text's own place.
        var uncertain: Bool?
        var movingSeconds: Double?
        var keysPerSecond: Double?
        var request: Request?

        struct Request: Codable, Equatable {
            var text: String?
            var pattern: String?
            var texts: [String]?
            var patterns: [String]?
            var unit: String?
            var kinds: [String]?
            var names: [String]?
        }
    }

    /// fx B (round 4): a rectangle as fractions of the picture from its top left.
    struct Box: Codable, Equatable {
        var x: Double
        var y: Double
        var width: Double
        var height: Double
    }

    /// fx B (round 4): one keyframe of a tracked hidden part, at SOURCE microseconds.
    struct TrackKey: Codable, Equatable, MotionTimed {
        var atUs: Int64
        var x: Double
        var y: Double
        var width: Double
        var height: Double
        /// It follows what was measured, evenly from place to place; an edit file has no word for it here.
        var ease: MotionEase? { nil }
    }

    /// The fixed words of a transcript line by its start in source milliseconds; an empty text hides the line.
    struct TranscriptSettings: Codable, Equatable {
        var fixes: [String: String] = [:]

        static func key(_ line: CaptionTrack.Line) -> String { String(Int((Double(line.fromUs) / 1000).rounded())) }

        /// The line as it should read, or nil when its fix hides it.
        func apply(_ line: CaptionTrack.Line) -> CaptionTrack.Line? {
            guard let fix = fixes[Self.key(line)] else { return line }
            guard !fix.isEmpty else { return nil }
            var fixed = line
            fixed.text = fix
            return fixed
        }
    }

    enum TextStyle: String, Codable, CaseIterable {
        case plate, plain
    }

    /// A line of text in the CANVAS (it stays put through a zoom) from `startUs` to `endUs` of the source; `x`/`y`
    /// is its centre, 0...1 from the top left, and `size` its height as a fraction of the short side.
    struct TextNote: Codable, Equatable, Identifiable {
        var id: String
        var startUs: Int64
        var endUs: Int64
        var text: String
        var x = 0.5
        var y = Self.usualY
        var size = Self.usualSize
        static let usualY = 0.12, usualSize = 0.055
        var style: TextStyle = .plate
        /// The effect lane it sits on (EffectLanes.swift); nil is the first lane that holds its kind.
        var lane: String?
        // R4 6 animated texts
        var animate: TextAnimate?
        // R5 10 multi-line texts
        /// Where its lines wrap and how they align; nil is 0.8 of the canvas, centred. "\n" in `text` starts a line.
        var block: TextBlock?
        /// `.person`: the person of the movie stands in front of it, and it is under the captions. Nil: over everything.
        var behind: TextDepth?
        /// A look of `looks`. It replaces `style`.
        var look: String?
        /// #RRGGBB of its letters, in place of the look's.
        var color: String?
        var accent: TextAccent?
        /// When each word is said; another count than the text has words is read as no times at all.
        var words: [TextWord]?
        var voice: TextVoice?
        var speaker: Int?
        /// How strongly all of it is seen, over what its look says; nil is fully.
        var opacity: Double?
        /// Degrees, clockwise, over the turn of its look; nil is none.
        var turn: Double?
        /// Its centre over time; it wins over x and y, and over the size, the opacity and the turn where its keys say them.
        var track: [TextKey]?

        /// Its largest size, a share of the canvas's short side.
        var sizeMax: Double { TextSize.most(text, behindPerson: behind == .person) }

        /// Other words, and no larger than those may be.
        mutating func say(_ words: String) {
            text = words
            size = min(size, sizeMax)
        }
    }

    enum TextDepth: String, Codable { case person }

    /// The slowest and the fastest a clip plays (CLIP_SPEED in plan.ts). At the slow end one frame is a freeze.
    static let clipSpeed = 0.02...16.0
    /// Slower than this the movie has no sound: AVFoundation stretches sound to a thirty-second of its speed at most,
    /// and a stretched instant is only a hum.
    static let slowestSound = 0.25

    // R5 10 multi-line texts
    enum TextAlign: String, Codable, CaseIterable {
        case left, center, right
    }

    struct TextBlock: Codable, Equatable {
        /// The wrap width as a share of the canvas's width (0.15 to 0.95); nil is 0.8.
        var width: Double?
        var align: TextAlign?
    }

    enum ShapeKind: String, Codable, CaseIterable {
        case arrow, box, circle
    }

    /// How a shape comes in: draws itself on (nil means this), fades in, or is there at once.
    enum ShapeAppear: String, Codable, CaseIterable {
        case draw, fade, none
    }

    /// An arrow from (x1, y1) to its head at (x2, y2), or a box or circle between those corners, over the SOURCE
    /// picture (0...1 from its top left), so it moves with a zoom. `width` is the line as a fraction of the short side.
    struct Shape: Codable, Equatable, Identifiable {
        var id: String
        var startUs: Int64
        var endUs: Int64
        var kind: ShapeKind
        var x1: Double
        var y1: Double
        var x2: Double
        var y2: Double
        /// #RRGGBB.
        var color = "#FF3B30"
        var width = 0.006
        var appear: ShapeAppear?
        /// The effect lane it sits on (EffectLanes.swift); nil is the first lane that holds its kind.
        var lane: String?
        /// Where the thing that it marks is over time, in time order (MotionKeys).
        var track: [TrackKey]?
    }

    struct Keys: Codable, Equatable {
        var show = true
        /// The text height, as a fraction of the output's short side.
        var size = 0.05
        var position: CaptionPosition = .bottom
        /// How long a shortcut stays after its press.
        var durationMs = 1200
    }

    enum BackgroundKind: String, Codable, CaseIterable {
        case none, color, gradient, image
    }

    struct Background: Codable, Equatable {
        var kind: BackgroundKind = .gradient
        /// One color for `color`, two (top left to bottom right) for `gradient`.
        var colors = ["#4F46E5", "#DB2777"]
        /// `image`: the picture, absolute, scaled to cover the canvas.
        var image: String?
        /// `image`: 0 (sharp) to 1 (very soft).
        var blur: Double?
    }

    /// The shape of the exported picture around the movie. The canvas's short side is the movie's height, so a
    /// 1080p export is 1920 × 1080 at 16:9, 1080 × 1080 at 1:1 and 1080 × 1920 at 9:16. An upright movie at 9:16 keeps
    /// its own pixels (EditRenderer.canvasSide).
    enum CanvasAspect: String, Codable, CaseIterable {
        case source
        case wide = "16:9"
        case standard = "4:3"
        case square = "1:1"
        case portrait = "9:16"

        /// Width over height; nil keeps the movie's own.
        var ratio: CGFloat? {
            switch self {
            case .source: nil
            case .wide: 16.0 / 9
            case .standard: 4.0 / 3
            case .square: 1
            case .portrait: 9.0 / 16
            }
        }
    }

    enum CanvasFit: String, Codable, CaseIterable {
        /// The whole movie, with the background around it.
        case contain
        /// The canvas filled: the movie cropped to its shape, the crop following the cursor (the centre without a
        /// cursor track).
        case cover
    }

    struct Frame: Codable, Equatable {
        /// The canvas around the movie; nil is the movie's own shape. Optional, so an older file decodes.
        var aspect: CanvasAspect?
        /// How the movie fills a canvas of another shape; nil is `.contain`.
        var fit: CanvasFit?
        var background = Background()
        /// The margin on every side, as a fraction of the canvas's short side (Looks.framePlacement).
        var padding = 0.06
        /// As a fraction of the canvas's short side (Looks.framePlacement).
        var cornerRadius = 0.012
        var shadow = true
        // R5 4 frame layouts
        /// Where the picture sits and how big; nil is centred at its fitted size.
        var layout: FrameLayout?
    }

    // R5 4 frame layouts
    enum FrameAlign: String, Codable, CaseIterable {
        case center, left, right, top, bottom
    }

    struct FrameLayout: Codable, Equatable {
        /// Against one edge of the room inside the padding, or centred.
        var align = FrameAlign.center
        /// Times the fitted size (0.5 to 3); above 1 the picture grows inside the room and is cropped to it.
        var scale = 1.0
        // R7 9 phone layouts: the part of a grown picture that stays in view.
        /// 0...1 of the picture from its top left; nil is its centre.
        var focus: FocusPoint?
        /// The part in view over time, in time order; it wins over `focus` and over the cursor a cover crop follows.
        var focusTrack: [FocusKey]?
    }


    struct FocusKey: Codable, Equatable, MotionTimed {
        var atUs: Int64
        var x: Double
        var y: Double
        /// How the view reaches this point; nil is `.smooth`.
        var ease: MotionEase?
    }

    // R7 9 phone layouts
    struct FocusPoint: Codable, Equatable {
        var x = 0.5
        var y = 0.5
    }

    enum Codec: String, Codable, CaseIterable {
        case h264, hevc
    }

    struct ExportSettings: Codable, Equatable {
        var codec: Codec = .h264
        /// 0 keeps the source height; 2160, 1440, 1080, 720 cap it.
        var maxHeight = 0
        /// The file to write; empty is `<source name>-edited.mp4` beside the source.
        var output = ""
        /// nil is mp4 (files from before the field); gif and webm are made by `tools recorder export`.
        var format: ExportFormat?
        /// A subtitle file written beside every export from the cached transcript; nil is none.
        var subtitles: SubtitleFormat?
        /// The recording's markers as chapters inside an MP4; nil is on.
        var chapters: Bool?
        // R5 3 export size
        /// The exported picture's exact pixels (one side, the other following its shape, or both in its shape); nil
        /// follows `maxHeight`. It wins over `maxHeight` and over the H.264 frame-rate budget.
        var size: OutputSize?
    }

    // R5 3 export size
    struct OutputSize: Codable, Equatable {
        var width: Int?
        var height: Int?
    }

    enum SubtitleFormat: String, Codable, CaseIterable {
        case srt, vtt
    }

    enum ExportFormat: String, Codable, CaseIterable {
        case mp4, gif, webm

        /// The name as people write it ("WebM", beside "WebVTT"), not the file extension in capitals.
        var title: String {
            switch self {
            case .mp4: "MP4"
            case .gif: "GIF"
            case .webm: "WebM"
            }
        }
    }

    // MARK: Round 4 fx-render (src/utils/recording-editor/fx.ts)

    enum TransitionKind: String, Codable, CaseIterable {
        case none, crossfade, zoom, blur
    }

    /// The sound at a join with a transition: `fade` crosses the two pieces over, `cut` changes it at once.
    enum TransitionSound: String, Codable {
        case fade, cut
    }

    /// One join's transition: `look` names a look of `Transitions.looks`, `ms` is its whole length, centred on the join.
    /// `kind` is the older name of the first four looks; `look` wins over it.
    struct Transition: Codable, Equatable {
        var kind: TransitionKind?
        var look: String?
        var ms = 300
        /// What the sound does at the join; absent is `fade`.
        var sound: TransitionSound?

        static let cut = "cut"
        static func lookID(of kind: TransitionKind) -> String { kind == .none ? cut : kind.rawValue }

        var lookID: String { look ?? Self.lookID(of: kind ?? .none) }

        /// The Style tab's segment for this join; nil when it plays a look that has none.
        var kindShown: TransitionKind? { lookID == Self.cut ? TransitionKind.none : TransitionKind(rawValue: lookID) }
    }

    /// Every join takes `default` unless `joins` has its own, keyed by the id of the clip that starts there. `looks`
    /// are the edit's copies of what its joins play (src/utils/recording-editor/transitions/).
    struct Transitions: Codable, Equatable {
        var `default` = Transition()
        var joins: [String: Transition]?
        var looks: [String: TransitionShape]?

        func shape(of transition: Transition) -> TransitionShape? {
            looks?[transition.lookID] ?? TransitionShape.legacy[transition.lookID]
        }

        /// The default plays `kind` from now on, with its copy of that look.
        mutating func choose(_ kind: TransitionKind) {
            `default`.kind = kind
            `default`.look = Transition.lookID(of: kind)
            if let shape = TransitionShape.legacy[`default`.lookID], looks?[`default`.lookID] == nil {
                looks = (looks ?? [:]).merging([`default`.lookID: shape]) { kept, _ in kept }
            }
        }
    }

    /// One side of a transition, each value over its length (`[from, to]`, or `[from, mid, to]` with a bell through
    /// `mid`): `transitionSideSchema` in transitions/types.ts.
    struct TransitionSide: Codable, Equatable {
        var opacity: [Double]?
        var scale: [Double]?
        var blur: [Double]?
        var shiftX: [Double]?
        var shiftY: [Double]?
        var turn: [Double]?
        var wipe: Wipe?

        struct Wipe: Codable, Equatable {
            var edge: String
            var soft: Double
        }
    }

    /// A transition's numbers (`TransitionLook` in transitions/types.ts). The renderer knows no look by name.
    struct TransitionShape: Codable, Equatable {
        var title: String?
        var ms: Int
        var ease = "smooth"
        var out = TransitionSide()
        var `in` = TransitionSide()
        var through: Through?
        var from: Origin?

        struct Through: Codable, Equatable {
            var color: String
            var holdMs: Int
        }

        struct Origin: Codable, Equatable {
            var style: String
            var revision: Int
        }

        init(title: String? = nil, ms: Int, ease: String = "smooth", out: TransitionSide = TransitionSide(),
             in coming: TransitionSide = TransitionSide(), through: Through? = nil, from: Origin? = nil) {
            self.title = title
            self.ms = ms
            self.ease = ease
            self.out = out
            self.`in` = coming
            self.through = through
            self.from = from
        }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: CodingKeys.self)
            title = try values.decodeIfPresent(String.self, forKey: .title)
            ms = try values.decode(Int.self, forKey: .ms)
            ease = try values.decodeIfPresent(String.self, forKey: .ease) ?? "smooth"
            out = try values.decodeIfPresent(TransitionSide.self, forKey: .out) ?? TransitionSide()
            `in` = try values.decodeIfPresent(TransitionSide.self, forKey: .`in`) ?? TransitionSide()
            through = try values.decodeIfPresent(Through.self, forKey: .through)
            from = try values.decodeIfPresent(Origin.self, forKey: .from)
        }

        /// The three looks an edit could name by `kind` before transitions were data, for loading such an edit and for
        /// the Style tab: the rows crossfade, zoom and blur of transitions/ (RecorderFxTests holds them equal).
        static let legacy: [String: TransitionShape] = [
            "crossfade": TransitionShape(ms: 300, in: TransitionSide(opacity: [0, 1])),
            "zoom": TransitionShape(ms: 300, out: TransitionSide(scale: [1, 1.6]), in: TransitionSide(opacity: [0, 1], scale: [1.4, 1])),
            "blur": TransitionShape(ms: 300, out: TransitionSide(blur: [0, 0.018, 0]),
                                    in: TransitionSide(blur: [0, 0.018, 0], wipe: .init(edge: "left", soft: 0.2))),
        ]
    }

    /// A round loupe from `startUs` to `endUs` of the source: it follows the cursor, or stays at x/y (0...1 of the
    /// source picture). `radius` is a fraction of the picture's short side.
    struct LensItem: Codable, Equatable, Identifiable {
        var id: String
        var startUs: Int64
        var endUs: Int64
        var radius = 0.12
        var magnification = 2.0
        var follow = true
        var x = 0.5
        var y = 0.5
        /// #RRGGBB.
        var ring = "#FFFFFF"
    }

    struct Lens: Codable, Equatable {
        var items: [LensItem] = []
    }

    /// The framed picture tilts slightly in 3D (strength 0...1), drifts slowly, tilts in at the start and out at the end.
    struct Tilt: Codable, Equatable {
        var strength = 0.5
        var drift = true
        var tiltIn = true
        var tiltOut = true
        var inMs = 1200
        var outMs = 1200
    }
}

extension EditProject {
    /// A project that keeps the whole movie, as a new edit starts.
    static func whole(video: String, durationUs: Int64, width: Int, height: Int, cursor: String?, recording: String?) -> EditProject {
        EditProject(
            source: Source(video: video, cursor: cursor, recording: recording, durationUs: durationUs, width: width, height: height),
            clips: [Clip(id: wholeClipID, fromUs: 0, toUs: durationUs)]
        )
    }

    /// A new edit's one clip has the same id in every process (WHOLE_CLIP_ID in src/utils/recording-editor/project.ts),
    /// so an op this window sends for an edit not saved yet names the clip the recorder service made for it too.
    static let wholeClipID = "c00000000"

    var outputDurationUs: Int64 { clips.reduce(0) { $0 + $1.outputDurationUs } }

    /// Where a project of this movie lives: `<folder>/edit.json` for a recording folder's movie, `<name>.edit.json`
    /// beside any other movie.
    static func projectURL(forVideo video: URL) -> URL {
        let folder = video.deletingLastPathComponent()
        if FileManager.default.fileExists(atPath: folder.appendingPathComponent("recording.json").path) {
            return folder.appendingPathComponent("edit.json")
        }
        return folder.appendingPathComponent(video.deletingPathExtension().lastPathComponent + ".edit.json")
    }

    /// `at` is the edit file: a recording folder copied whole names the original folder in its source paths, so when
    /// the edit's own folder holds the same movie (same name and size) its paths are read from there, as the CLI does
    /// (`inItsFolder` in src/recorder/lib/edit.ts).
    static func decode(_ data: Data, at url: URL? = nil) throws -> EditProject {
        let object = try JSONSerialization.jsonObject(with: data)
        guard var root = object as? [String: Any] else { throw ProjectError.notAnObject }
        root = try migrate(root)
        let project = try JSONDecoder().decode(EditProject.self, from: JSONSerialization.data(withJSONObject: root))
        try project.validate()
        guard let url else { return project }
        return project.inItsFolder(url.deletingLastPathComponent())
    }

    func inItsFolder(_ folder: URL) -> EditProject {
        let video = URL(fileURLWithPath: source.video)
        guard video.deletingLastPathComponent().standardizedFileURL != folder.standardizedFileURL else { return self }
        let here = folder.appendingPathComponent(video.lastPathComponent)
        let size = { (path: String) in (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int) ?? nil }
        guard let mine = size(here.path), let theirs = size(video.path), mine == theirs else { return self }
        var moved = self
        moved.source.video = here.path
        if let cursor = source.cursor {
            let local = folder.appendingPathComponent(URL(fileURLWithPath: cursor).lastPathComponent)
            if FileManager.default.fileExists(atPath: local.path) { moved.source.cursor = local.path }
        }
        return moved
    }

    /// The loader's migration table: one step per version. Version 1 is the first shape, so it only refuses a newer
    /// file instead of reading it wrongly.
    static func migrate(_ root: [String: Any]) throws -> [String: Any] {
        let version = root["version"] as? Int ?? 1
        guard version <= currentVersion else { throw ProjectError.newerVersion(version) }
        return try migrateTransitionKinds(migrateCaptionsStyle(root))
    }

    func encoded() throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try encoder.encode(self)
    }

    /// The ranges `tools recorder apply` keeps (src/utils/recording-editor/project.ts, clipSchema). A file edited by
    /// hand or by another writer can hold anything; a clip speed of 0 made every duration Int64(infinity), which traps,
    /// and a negative one asked AVFoundation for a negative duration. Refused here with the clip named instead.
    func validate() throws {
        if let lanes = audio.lanes, Set(lanes.map(\.id)).count != lanes.count {
            throw ProjectError.badValue("audio lane IDs must be unique")
        }
        guard source.durationUs >= 0 else { throw ProjectError.badValue("source.durationUs is \(source.durationUs); it must be 0 or more") }
        for (index, clip) in clips.enumerated() {
            guard clip.speed.isFinite, Self.clipSpeed.contains(clip.speed) else {
                throw ProjectError.badValue("clip \(index + 1) (\(clip.id)) has speed \(clip.speed); it must be 0.02 to 16")
            }
            guard clip.fromUs >= 0, clip.toUs >= 0 else {
                throw ProjectError.badValue("clip \(index + 1) (\(clip.id)) runs from \(clip.fromUs) to \(clip.toUs) µs; times must be 0 or more")
            }
        }
    }

    enum ProjectError: LocalizedError {
        case notAnObject
        case newerVersion(Int)
        case badValue(String)

        var errorDescription: String? {
            switch self {
            case .notAnObject: "the edit file is not a JSON object"
            case let .newerVersion(version): "the edit file has version \(version); this build reads up to \(EditProject.currentVersion)"
            case let .badValue(detail): "the edit file is not valid: \(detail)"
            }
        }
    }
}

// The audio-lane cases use the same partial audio and music objects that the TypeScript schema accepts.
extension EditProject.AudioSettings {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init()
        include = try c.decodeIfPresent(Bool.self, forKey: .include) ?? include
        volume = try c.decodeIfPresent(Double.self, forKey: .volume) ?? volume
        mutedTracks = try c.decodeIfPresent([Int].self, forKey: .mutedTracks) ?? mutedTracks
        lanes = try c.decodeIfPresent([EditProject.AudioLane].self, forKey: .lanes)
        music = try c.decodeIfPresent(EditProject.Music.self, forKey: .music)
        denoise = try c.decodeIfPresent(EditProject.Denoise.self, forKey: .denoise)
        voiceovers = try c.decodeIfPresent([EditProject.Voiceover].self, forKey: .voiceovers)
        ducking = try c.decodeIfPresent(EditProject.Ducking.self, forKey: .ducking)
    }
}

extension EditProject.Music {
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(file: try c.decode(String.self, forKey: .file))
        volume = try c.decodeIfPresent(Double.self, forKey: .volume) ?? volume
        duck = try c.decodeIfPresent(Double.self, forKey: .duck) ?? duck
        fadeMs = try c.decodeIfPresent(Int.self, forKey: .fadeMs) ?? fadeMs
        startMs = try c.decodeIfPresent(Int.self, forKey: .startMs)
        loop = try c.decodeIfPresent(Bool.self, forKey: .loop)
        inWhole = try c.decodeIfPresent(InWhole.self, forKey: .inWhole)
    }
}

// fx B (round 4)
extension EditProject {
    struct Privacy: Codable, Equatable {
        var applied: [String] = []
    }

    /// The drawn cursor glides along an average up to ±400 ms × `strength`, moves under `jitterPx` points are dropped,
    /// and it fades after `idleFadeSeconds` without a move (0 keeps it). Clicks stay exact.
    struct CursorSmooth: Codable, Equatable {
        var strength = 0.6
        var jitterPx = 3.0
        var idleFadeSeconds = 2.0
    }

    struct AutoSpeed: Codable, Equatable {
        var badge = true
        var position = SpeedBadgePosition.topRight
    }

    enum SpeedBadgePosition: String, Codable, CaseIterable {
        case topRight = "top-right", topLeft = "top-left", bottomRight = "bottom-right", bottomLeft = "bottom-left"
    }
}

/// The words and ranges the editor's fields take: the limits the edit ops' zod schemas hold
/// (src/utils/recording-editor/project.ts), so a field never cuts what the op would keep or offers what it refuses.
enum EditLimits {
    /// A words field: its limit in UTF-16 units (what zod's max counts), whether the op trims before it counts, and
    /// the advice said after a refusal.
    struct Words {
        let name: String
        let limit: Int
        var trims = false
        var advice: String?

        /// What the editor says when `value` is past the limit, or nil when it fits.
        func refusal(_ value: String) -> String? {
            let counted = trims ? value.trimmingCharacters(in: .whitespacesAndNewlines) : value
            let count = counted.utf16.count
            guard count > limit else { return nil }
            return "\(name) holds at most \(limit) characters (this one has \(count))" + (advice.map { "; \($0)" } ?? "") + "."
        }
    }

    static let text = Words(name: "A text", limit: 500, trims: true, advice: "split it into two texts")
    static let introTitle = Words(name: "An intro title", limit: 120, trims: true)
    static let introSubtitle = Words(name: "An intro subtitle", limit: 200)
    static let introDate = Words(name: "An intro date", limit: 60)
    static let endText = Words(name: "An end card text", limit: 200, trims: true)
    static let endLink = Words(name: "An end card link", limit: 300)
    static let captionFix = Words(name: "A caption line", limit: 300)
    static let cardSeconds: ClosedRange<Double> = 0.5...15
    static let textAnimateMs: ClosedRange<Double> = 100...5000
    // The sliders' ranges: the ops' own minimum and maximum, so an agent's value sits inside the track.
    static let duckingDb: ClosedRange<Double> = 0...40
    static let duckingFadeMs: ClosedRange<Double> = 0...5000
    static let clicksRadius: ClosedRange<Double> = 0.005...0.2
    static let keysSize: ClosedRange<Double> = 0.02...0.12
    static let captionsSize: ClosedRange<Double> = 0.02...0.1
    /// 0 is "never hide", which the Hide when still switch says; the slider starts at its 250 ms step.
    static let cursorHideAfterMs: ClosedRange<Double> = 0...30000
    static let smoothJitterPx: ClosedRange<Double> = 0...20
    static let smoothIdleFadeSeconds: ClosedRange<Double> = 0...30
    static let framePadding: ClosedRange<Double> = 0...0.3
    static let frameCornerRadius: ClosedRange<Double> = 0...0.1
    static let progressChapterMs: ClosedRange<Double> = 500...10000
}

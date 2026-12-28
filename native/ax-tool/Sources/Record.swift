import AppKit
import AVFoundation
import CoreImage
import Foundation
import ScreenCaptureKit
import SnapshotSupport

// MARK: - screens

/// Displays in the order and coordinate convention `NSScreen` uses: index 0 is the primary,
/// `position` is Cocoa (bottom-left origin), `resolution` is points. The runner already converts
/// that convention to CoreGraphics. 🛑 Peekaboo's `screen list` does NOT match: it reports CG
/// already, so the two sources are parsed with different conventions (ScreenOriginConvention in
/// native-record.ts). `screensInfo()` in main.swift emits a pre-converted `originCG` instead;
/// this command stays raw so the flip lives in exactly one place.
func cmdScreens() {
    let rows: [[String: Any]] = NSScreen.screens.enumerated().map { index, screen in
        let displayID = (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
        return [
            "index": index, "name": screen.localizedName, "isPrimary": index == 0, "displayID": displayID,
            "scaleFactor": screen.backingScaleFactor,
            "position": ["x": screen.frame.origin.x, "y": screen.frame.origin.y],
            "resolution": ["width": screen.frame.width, "height": screen.frame.height],
        ]
    }
    jsonOutput(["ok": true, "screens": rows])
}

// MARK: - record

struct RecordOptions {
    let selection: CaptureSelectionOptions
    let mode: String
    let screenIndex: Int?
    let app: String?
    let windowTitle: String?
    let windowIndex: Int?
    let windowID: CGWindowID?
    let region: CGRect?
    let duration: Double
    let activeFps: Double
    let idleFps: Double
    let threshold: Double
    let videoOut: String?
    let outDir: String
    let maxFrames: Int
    /// `--display-id`: the CGDirectDisplayID to record in screen mode; wins over `--screen-index`.
    let displayID: CGDirectDisplayID?
    /// `--follow-focus`: record the display the pointer moved to or the focused window moved to, whichever moved last,
    /// switching live.
    let followFocus: Bool
    /// `--max-long-side`: the longer side of a kept frame in pixels, at most.
    let maxLongSide: Int?
    /// `--quiet-ms`: calm time before the idle rate; nil keeps the eight-still-frames rule.
    let quietMs: Int?
    /// `--heartbeat-sec`: keep a frame at least this often while nothing changes; 0 is off.
    let heartbeatSec: Double
    /// `--max-mb`: stop keeping frames after this many megabytes were written.
    let maxMb: Double?
    /// `--frame-jpeg`: kept frames are JPEGs of this quality (0 to 1) instead of PNGs.
    let frameJpeg: Double?
    /// `--control-stdin`: JSON-line commands on stdin, JSON-line events on stderr.
    let controlStdin: Bool
    /// `--until-stop`: the run ends on a `stop` command, not at `--duration`, and `rotate` cuts it into pieces on one
    /// stream (`untilStopRefusal`).
    let untilStop: Bool
    /// `--keep-overlays`: a display or area recording keeps the windows of screen dimmers (HazeOver and the like),
    /// which it leaves out by default (`DimmingOverlayRule`).
    let keepOverlays: Bool
    /// `--frame-source`: the stream (the default), one screenshot per frame with no open stream, or `auto`, which
    /// takes screenshots only where a never-capture window makes a stream costly (`NeverCaptureRule`).
    let frameSource: FrameSourceRequest
    /// `--audio system,mic`: the audio sources, each its own track.
    let audioSources: [CaptureAudioSource]
    /// `--mic-device <uid>` from `ax-tool audio-devices`; nil is the default input.
    let micDevice: String?
    /// `--audio-sidecar`: also write each source as `audio-<source>.m4a` next to the frames.
    let audioSidecar: Bool
    /// `--system-audio-scope all|app`: whose sound the system track of an isolated movie keeps.
    let systemAudioScope: SystemAudioScope
    /// Warnings raised before the recorder existed; they open its warning list.
    let startWarnings: [String]
}

/// Whose sound the system track keeps. ScreenCaptureKit filters sound per app, never per window, so an isolated movie
/// keeps everything the Mac plays (`all`, as a display movie does) or only the selected windows' apps (`app`).
enum SystemAudioScope: String {
    case all, app
}

/// What `--frame-jpeg` accepts. 0 is a quality too: the TS option `jpegQuality` goes from 0 to 1.
let frameJpegQualityRange: ClosedRange<Double> = 0...1

private func recordOptions(startWarnings: [String]) -> RecordOptions {
    let mode = argValue("--mode") ?? "window"
    guard ["screen", "window", "region", "isolated"].contains(mode) else {
        errorExit("--mode must be screen, window, region or isolated", code: "invalid-argument")
    }
    func number(_ flag: String, default fallback: Double, min lower: Double, max upper: Double) -> Double {
        guard let raw = argValue(flag) else { return fallback }
        guard let value = Double(raw), value.isFinite, value >= lower, value <= upper else {
            errorExit("\(flag) must be a number between \(lower) and \(upper)", code: "invalid-argument")
        }
        return value
    }
    func optionalNumber(_ flag: String, min lower: Double, max upper: Double) -> Double? {
        argValue(flag) == nil ? nil : number(flag, default: 0, min: lower, max: upper)
    }
    var region: CGRect?
    if let raw = argValue("--region") {
        let parts = commaNumbers(raw)
        guard parts.count == 4, parts[2] > 0, parts[3] > 0 else {
            errorExit("--region must be x,y,w,h in global screen points", code: "invalid-argument")
        }
        region = CGRect(x: parts[0], y: parts[1], width: parts[2], height: parts[3])
    }
    var windowID: CGWindowID?
    if let raw = argValue("--window-id") {
        guard let id = UInt32(raw), id > 0 else { errorExit("--window-id must be a positive integer", code: "invalid-argument") }
        windowID = id
    }
    var displayID: CGDirectDisplayID?
    if let raw = argValue("--display-id") {
        guard let id = UInt32(raw), id > 0 else { errorExit("--display-id must be a positive CGDirectDisplayID; run `ax-tool screens`", code: "invalid-argument") }
        displayID = id
    }
    let followFocus = CommandLine.arguments.contains("--follow-focus")
    if (displayID != nil || followFocus) && mode != "screen" {
        errorExit("--display-id and --follow-focus require --mode screen", code: "invalid-argument")
    }
    if displayID != nil && followFocus {
        errorExit("--display-id and --follow-focus name different targets; pass one", code: "invalid-argument")
    }
    if followFocus {
        if #unavailable(macOS 14.0) {
            errorExit("--follow-focus needs macOS 14 or newer (SCStream.updateContentFilter)", code: "invalid-argument")
        }
    }
    var frameSource = FrameSourceRequest.stream
    if let raw = argValue("--frame-source") {
        guard let parsed = FrameSourceRequest(rawValue: raw) else {
            errorExit("--frame-source must be stream, screenshot or auto", code: "invalid-argument")
        }
        frameSource = parsed
    }
    let controlStdin = CommandLine.arguments.contains("--control-stdin")
    if controlStdin && mode == "isolated" {
        errorExit("--control-stdin applies to screen, window and region mode", code: "invalid-argument")
    }
    let untilStop = CommandLine.arguments.contains("--until-stop")
    if untilStop, let refusal = untilStopRefusal(controlStdin: controlStdin, mode: mode,
                                                 movie: argValue("--video-out") != nil,
                                                 cursorTrack: argValue("--cursor-track") != nil) {
        errorExit(refusal, code: "invalid-argument")
    }
    var audioSources: [CaptureAudioSource] = []
    if let raw = argValue("--audio") {
        switch parseAudioSources(raw) {
        case .success(let sources):
            audioSources = sources
        case .failure(let error):
            errorExit(error.message, code: "invalid-argument")
        }
    }
    let micDevice = argValue("--mic-device")
    let audioSidecar = CommandLine.arguments.contains("--audio-sidecar")
    var systemAudioScope = SystemAudioScope.all
    if let raw = argValue("--system-audio-scope") {
        guard let scope = SystemAudioScope(rawValue: raw) else {
            errorExit("--system-audio-scope must be all or app", code: "invalid-argument")
        }
        guard mode == "isolated" else {
            errorExit("--system-audio-scope applies to isolated mode; a window mode movie keeps its app's sound, a screen or region movie everything", code: "invalid-argument")
        }
        guard audioSources.contains(.system) else {
            errorExit("--system-audio-scope needs --audio system", code: "invalid-argument")
        }
        systemAudioScope = scope
    }
    if !audioSources.isEmpty {
        if argValue("--video-out") == nil && !audioSidecar {
            errorExit("--audio needs --video-out (tracks in the movie) or --audio-sidecar (.m4a files)", code: "invalid-argument")
        }
    }
    if (micDevice != nil || audioSidecar) && audioSources.isEmpty {
        errorExit("--mic-device and --audio-sidecar need --audio", code: "invalid-argument")
    }
    if micDevice != nil && !audioSources.contains(.mic) {
        errorExit("--mic-device needs --audio mic", code: "invalid-argument")
    }
    if audioSources.contains(.mic) {
        if #unavailable(macOS 15.0) {
            errorExit("microphone capture needs macOS 15 or newer (SCStreamConfiguration.captureMicrophone)", code: "unsupported")
        }
    }
    if let micDevice, !audioDevices().contains(where: { $0.uid == micDevice && $0.inputChannels > 0 }) {
        errorExit("no input device \(micDevice); run `ax-tool audio-devices`", code: "device-missing")
    }
    let maxLongSide = optionalNumber("--max-long-side", min: 16, max: 16384).map { Int($0) }
    if maxLongSide != nil && mode == "isolated" {
        errorExit("--max-long-side applies to screen, window and region mode; isolated mode takes --output-size", code: "invalid-argument")
    }
    let outDir = argValue("--out") ?? FileManager.default.temporaryDirectory
        .appendingPathComponent("control-record-\(UUID().uuidString)").path
    // Clamp here rather than inside the rate policy, so `metadata.json` and `--help` report the
    // rate the recorder actually used. An idle rate above the active one would ask the stream
    // for MORE frames while nothing moves, which is the opposite of what the flag is for.
    // A movie keeps the active rate by default; an explicit idle rate remains an override.
    // The first frames of motion otherwise arrived at 2 fps until the stream switched back. PNGs alone keep 8 fps.
    let videoOut = argValue("--video-out")
    let activeFps = number("--active-fps", default: videoOut == nil ? 8 : 60, min: 0.5, max: 120)
    let idleFps = argValue("--idle-fps") == nil && videoOut != nil
        ? activeFps : min(number("--idle-fps", default: 2, min: 0.1, max: 5), activeFps)
    return RecordOptions(
        selection: captureSelectionOptions(mode: mode),
        mode: mode,
        screenIndex: argValue("--screen-index").flatMap { Int($0) },
        app: argValue("--app"),
        windowTitle: argValue("--window-title"),
        windowIndex: argValue("--window-index").flatMap { Int($0) },
        windowID: windowID,
        region: region,
        duration: number("--duration", default: 3, min: 0.1, max: videoOut == nil ? 180 : 14_400),
        activeFps: activeFps,
        idleFps: idleFps,
        threshold: number("--threshold", default: 2.5, min: 0, max: 100),
        videoOut: videoOut,
        outDir: outDir,
        maxFrames: Int(number("--max-frames", default: 800, min: 1, max: 5000)),
        displayID: displayID,
        followFocus: followFocus,
        maxLongSide: maxLongSide,
        quietMs: optionalNumber("--quiet-ms", min: 0, max: 3_600_000).map { Int($0) },
        heartbeatSec: number("--heartbeat-sec", default: 0, min: 0, max: 3600),
        maxMb: optionalNumber("--max-mb", min: 0.01, max: 1_000_000),
        frameJpeg: optionalNumber(
            "--frame-jpeg", min: frameJpegQualityRange.lowerBound, max: frameJpegQualityRange.upperBound),
        controlStdin: controlStdin,
        untilStop: untilStop,
        keepOverlays: CommandLine.arguments.contains("--keep-overlays"),
        frameSource: frameSource,
        audioSources: audioSources,
        micDevice: micDevice,
        audioSidecar: audioSidecar,
        systemAudioScope: systemAudioScope,
        startWarnings: startWarnings
    )
}

private var privateRecorderCopy: URL?

private var privateRecorderRoot: URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("ax-tool-recorders", isDirectory: true)
}

/// Re-executes this recorder from its own clone of the binary, before any ScreenCaptureKit call:
/// replayd ends the streams of every process started from one path when any of them exits
/// (`RecorderExecutable` has the measurements). In the clone it returns no warning and removes the
/// clone at exit. When no clone can be made the recording runs from the shared path, and the
/// returned warning says that another recorder stopping can now end it.
func runFromPrivateRecorderCopy() -> [String] {
    if let copy = ProcessInfo.processInfo.environment[RecorderExecutable.environmentKey] {
        unsetenv(RecorderExecutable.environmentKey)
        privateRecorderCopy = URL(fileURLWithPath: copy)
        atexit {
            guard let copy = privateRecorderCopy else { return }
            RecorderExecutable.removeCopy(copy, root: privateRecorderRoot, pid: getpid())
        }
        return []
    }
    let exposed = "another recording that stops can end this one (ScreenCaptureKit error -3805)"
    guard let source = Bundle.main.executableURL?.resolvingSymlinksInPath() else {
        return ["the recorder runs from the shared ax-tool path, because its executable path is unknown; \(exposed)"]
    }
    let copy: URL
    do {
        copy = try RecorderExecutable.makePrivateCopy(of: source, root: privateRecorderRoot, pid: getpid())
    } catch {
        return ["the recorder runs from the shared ax-tool path, because no private copy could be made (\(error.localizedDescription)); \(exposed)"]
    }
    setenv(RecorderExecutable.environmentKey, copy.path, 1)
    var argv = CommandLine.arguments.map { strdup($0) } + [nil]
    execv(copy.path, &argv)
    let reason = String(cString: strerror(errno))
    unsetenv(RecorderExecutable.environmentKey)
    RecorderExecutable.removeCopy(copy, root: privateRecorderRoot, pid: getpid())
    return ["the recorder runs from the shared ax-tool path, because it could not start from its private copy (\(reason)); \(exposed)"]
}

private struct DisplayGeometry {
    let id: CGDirectDisplayID
    let bounds: CGRect
    let scale: CGFloat
}

/// `scale` is backing pixels per point. `CGDisplayPixelsWide` answers in points for a scaled (HiDPI) mode, so a 2x
/// display recorded at 1x; the display mode's `pixelWidth` is the backing size.
private func displayGeometry(_ id: CGDirectDisplayID) -> DisplayGeometry {
    let bounds = CGDisplayBounds(id)
    let pixels = CGDisplayCopyDisplayMode(id).map { CGFloat($0.pixelWidth) } ?? CGFloat(CGDisplayPixelsWide(id))
    return DisplayGeometry(id: id, bounds: bounds, scale: displayScale(pixelWidth: pixels, pointWidth: bounds.width))
}

private func activeDisplays() -> [DisplayGeometry] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    return ids.prefix(Int(count)).map(displayGeometry)
}

private func displayContaining(_ point: CGPoint) -> DisplayGeometry? {
    activeDisplays().first { $0.bounds.contains(point) } ?? activeDisplays().first
}

private func displayForScreenIndex(_ index: Int) -> DisplayGeometry {
    let screens = NSScreen.screens
    guard screens.indices.contains(index),
          let id = (screens[index].deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value else {
        errorExit("--screen-index outside the current display list; run `ax-tool screens`", code: "display-missing")
    }
    return displayGeometry(id)
}

private func recordingDisplayName(_ id: CGDirectDisplayID) -> String {
    NSScreen.screens.first {
        ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
    }?.localizedName ?? "Display \(id)"
}

private func displayForID(_ id: CGDirectDisplayID) -> DisplayGeometry {
    guard activeDisplays().contains(where: { $0.id == id }) else {
        let known = activeDisplays().map { String($0.id) }.joined(separator: ", ")
        errorExit("display \(id) is not connected (connected: \(known)); run `ax-tool screens`", code: "display-missing")
    }
    return displayGeometry(id)
}

private func displayIsActive(_ id: CGDirectDisplayID) -> Bool {
    activeDisplays().contains { $0.id == id }
}

/// The display `--follow-focus` should record now: the frontmost app's frontmost normal window (CGWindowList is
/// front to back, so its first layer-0 window of that pid), else the display under the mouse. Reads no AX state.
private func currentFocusDisplay() -> CGDirectDisplayID? {
    let displays = activeDisplays().map { DisplayFrame(id: $0.id, bounds: $0.bounds) }
    var window: CGRect?
    if let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
       let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]],
       let row = rows.first(where: { ($0[kCGWindowOwnerPID] as? Int32) == pid && ($0[kCGWindowLayer] as? Int) == 0 }),
       let raw = row[kCGWindowBounds] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw), bounds.height > 50 {
        window = bounds
    }
    return focusDisplay(window: window, mouse: CGEvent(source: nil)?.location, displays: displays)
}

/// The display reconfiguration callback is a C function pointer and captures nothing; it reaches the recording here.
private var displayReconfigurationHandler: ((CGDirectDisplayID, CGDisplayChangeSummaryFlags) -> Void)?

private let displayReconfigurationCallback: CGDisplayReconfigurationCallBack = { display, flags, _ in
    displayReconfigurationHandler?(display, flags)
}

/// The CG window the recorder should follow: an explicit id, else the app's on-screen windows
/// filtered by title, picked by index or by largest area. Phantom strips under 50 points tall
/// (menu bars, title strips) never qualify, the same rule `capture preflight` uses.
private func resolveRecordWindow(_ options: RecordOptions) -> (id: CGWindowID, bounds: CGRect) {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
    func bounds(_ info: [CFString: Any]) -> CGRect? {
        guard let raw = info[kCGWindowBounds] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: raw)
    }
    if let id = options.windowID {
        guard let info = list.first(where: { ($0[kCGWindowNumber] as? CGWindowID) == id }), let frame = bounds(info) else {
            errorExit("window \(id) is not on screen; inspect again")
        }
        return (id, frame)
    }
    guard let app = options.app else {
        errorExit("window mode needs --app or --window-id")
    }
    // resolveAppPid, not resolveApp: the pid is used for the kCGWindowOwnerPID filter below
    // and nowhere else, and this recorder never reads the AX tree. Going through resolveApp
    // meant `capture --mode window --app "Brave Browser"` permanently flipped Brave into
    // manual-accessibility mode as a side effect of a screen recording.
    let pid = resolveAppPid(app)
    var candidates = list.filter { info in
        guard (info[kCGWindowOwnerPID] as? Int32) == pid, (info[kCGWindowLayer] as? Int) == 0,
              let frame = bounds(info), frame.height > 50 else { return false }
        if let title = options.windowTitle {
            let name = (info[kCGWindowName] as? String) ?? ""
            return name.lowercased().contains(title.lowercased())
        }
        return true
    }
    if let index = options.windowIndex {
        guard candidates.indices.contains(index) else {
            errorExit("--window-index outside the app's \(candidates.count) on-screen window(s)")
        }
        candidates = [candidates[index]]
    }
    guard let picked = candidates.max(by: { (bounds($0)?.width ?? 0) * (bounds($0)?.height ?? 0) < (bounds($1)?.width ?? 0) * (bounds($1)?.height ?? 0) }),
          let id = picked[kCGWindowNumber] as? CGWindowID, let frame = bounds(picked) else {
        errorExit("no on-screen window for \(app)\(options.windowTitle.map { " matching \"\($0)\"" } ?? "")")
    }
    return (id, frame)
}

/// A run's stats with `movieMs`, the movie's own length, when it wrote a movie. `durationMs` is the run's wall time,
/// which also counts the wait for the first frame and the stop.
func withMovieLength(_ stats: [String: Any], _ movieMs: Int?) -> [String: Any] {
    guard let movieMs else { return stats }
    return stats.merging(["movieMs": movieMs]) { _, new in new }
}

/// `--control-stdin` events: one JSON object per line on stderr, so a supervisor can stream them while the final
/// result stays on stdout. Silent without the flag.
enum CaptureEvents {
    static var enabled = false
    private static let lock = NSLock()

    static func emit(_ event: [String: Any]) {
        guard enabled, var data = try? JSONSerialization.data(withJSONObject: event, options: [.sortedKeys]) else { return }
        data.append(0x0a)
        lock.lock()
        FileHandle.standardError.write(data)
        lock.unlock()
    }

    static func error(_ code: String, _ message: String) {
        emit(["event": "error", "code": code, "message": message])
    }
}

/// Metadata only. Holding a thumbnail per kept frame retained about 122 MiB at the default
/// 800-frame cap and 763 MiB at the 5000 allowed, for pictures already on disk; the contact
/// sheet reloads each PNG when it needs it and lets it go again.
struct KeptFrame {
    let index: Int
    let file: String
    let timestampMs: Int
    let changePercent: Double
    let reason: String
    let displayID: CGDirectDisplayID?
    let focusedDisplayID: CGDirectDisplayID?
    let motionBoxes: [MotionBox]

    var motionBoxesJSON: [[Int]] { motionBoxes.map(\.json) }
}

/// One ScreenCaptureKit stream, the keep policy, PNG output and the optional MP4. Frames arrive
/// on a serial queue, so the policy and the counters need no locking.
@available(macOS 13.0, *)
final class NativeRecorder: NSObject, SCStreamOutput, SCStreamDelegate {
    private let options: RecordOptions
    private let queue = DispatchQueue(label: "ax-tool.record.frames")
    private let context = CIContext(options: [.cacheIntermediates: false])
    private var policy: KeepPolicy
    private var rate: FrameRatePolicy
    /// Set once the stream exists, so the recorder can ask it for a different rate. The stream
    /// owns the recorder as its delegate and its output, hence weak.
    weak var stream: (any CaptureFeed)?
    var rateChanged: ((Double) -> Void)?
    private let configuration: SCStreamConfiguration
    private var firstTimestamp: CMTime?
    /// `firstTimestamp` on the wall clock, taken when that frame arrives, before its PNG is written (up to a second
    /// later). Every capture reports it as `firstFrameEpochMs`: the session's markers use the wall clock, so frames
    /// anchored to the PNG's file time would sit late against them (src/utils/screen-recorder/native.ts).
    private var firstFrameEpoch: Double?
    /// `firstTimestamp` for readers off the frame queue, which can be busy for about a second writing the first PNG.
    private let movieStartLock = NSLock()
    private var movieStartTime: CMTime?
    private var lastTimestamp: CMTime?
    private(set) var kept: [KeptFrame] = []
    /// PNG encoding runs here, off `queue` (`consume`). At most `maxPendingEncodes` frames wait, each a full-size
    /// image in memory; a changed frame past that is counted in `encoderBehind` and stays in the movie only.
    private let encodeQueue = DispatchQueue(label: "ax-tool.record.encode", qos: .utility)
    private static let maxPendingEncodes = 6
    private var pendingEncodes = 0
    private var reservedFrames = 0
    private var encoderBehind = 0
    private(set) var captured = 0
    /// Frames the movie writer accepted: `captured` minus the paused, display-switch and encoder-backpressure skips
    /// and the refused appends. The movie's frame count; `captured` stays capture telemetry.
    private(set) var writtenFrames = 0
    private(set) var warnings: [String] = []
    private var writer: AVAssetWriter?
    /// The audio receiver, told when the movie session starts so its tracks begin at the same moment.
    var audio: NativeAudio?
    /// Movie tracks per audio source, added before the writer starts.
    private(set) var audioInputs: [CaptureAudioSource: AVAssetWriterInput] = [:]
    /// `set-fps` and `set-threshold` change these while recording.
    private var activeFps: Double
    private var idleFps: Double
    private var writerInput: AVAssetWriterInput?
    private var adaptor: AVAssetWriterInputPixelBufferAdaptor?
    private var videoAppendFailed = false
    private var rateChangeWarned = false
    private var byteCapWarned = false
    private var streamError: Error?
    private let heartbeat: HeartbeatPolicy
    private var heartbeatTimer: DispatchSourceTimer?
    /// The newest complete frame, held only while a heartbeat is on: a still screen delivers no new frames, so the
    /// heartbeat keeps this one. One retained buffer out of the stream's queue depth of five.
    private var latestBuffer: CVPixelBuffer?
    private var lastKeptMs: Int?
    /// The display the frames come from, `nil` for isolated captures. Changed on this queue by `displayChanged`.
    private var currentDisplayID: CGDirectDisplayID?
    private var currentDisplayName: String?
    private var focusedDisplayID: CGDirectDisplayID?
    private(set) var displaySwitches = 0
    private(set) var heartbeatFrames = 0
    /// Frames kept from the held buffer (a focus change, a heartbeat, a rotate), which `captured` does not count again.
    private var reusedFrames = 0
    /// `pause`: frames are counted but neither sampled, kept nor written to the movie.
    private var paused = false
    private let pauseLock = NSLock()
    /// `paused` under `pauseLock`.
    private var pausedNow = false
    let stopped = DispatchSemaphore(value: 0)
    /// The open piece's folder: `--out`, then the folder of each rotate (`--until-stop`). On `queue`.
    private var outDir: String
    /// The run's first frame, which a rotate does not move: the frame-rate policy's clock (`streamMs`).
    private var streamStart: CMTime?
    /// The events of a piece a rotate opened, held until the closed piece's `piece` event is out; nil while none wait.
    private var heldEvents: [[String: Any]]?

    init(options: RecordOptions, configuration: SCStreamConfiguration, displayID: CGDirectDisplayID? = nil) {
        self.options = options
        self.outDir = options.outDir
        self.configuration = configuration
        self.policy = KeepPolicy(thresholdPercent: options.threshold, maxFrames: options.maxFrames,
                                 maxBytes: maxBytes(megabytes: options.maxMb))
        self.rate = FrameRatePolicy(activeFps: options.activeFps, idleFps: options.idleFps, quietMs: options.quietMs)
        self.heartbeat = HeartbeatPolicy(seconds: options.heartbeatSec)
        self.activeFps = options.activeFps
        self.idleFps = options.idleFps
        self.currentDisplayID = displayID
        self.currentDisplayName = options.followFocus ? displayID.map(recordingDisplayName) : nil
        self.focusedDisplayID = displayID == nil ? nil : currentFocusDisplay()
        self.warnings = options.startWarnings
    }

    var bytesWritten: Int { queue.sync { policy.bytesWritten } }

    /// The display a running switch moves to and the frame size it delivers. The stream delivers new-size frames
    /// before the switch call returns, so the first frame of that size is already the new display.
    private var pendingDisplay: (id: CGDirectDisplayID, width: Int, height: Int)?

    /// The frames now come from another display: tag them with it, and keep the next one as its first frame.
    func displayChanged(to id: CGDirectDisplayID, name: String) {
        queue.async { [self] in
            applyDisplayChange(id, name: name)
        }
    }

    private func applyDisplayChange(_ id: CGDirectDisplayID, name: String) {
        pendingDisplay = nil
        guard id != currentDisplayID else { return }
        var event: [String: Any] = ["event": "display-switch", "to": id]
        if let currentDisplayID {
            event["from"] = currentDisplayID
        }
        currentDisplayID = id
        if options.followFocus {
            currentDisplayName = name
            if let at = firstFrameEpoch { noteMovieStart(at) }
        }
        latestBuffer = nil
        displaySwitches += 1
        policy.restart(reason: "display-switch")
        emit(event)
    }

    /// A new output size, set on the frame queue that also changes the frame rate. The caller hands the returned
    /// configuration to the stream.
    func setOutputSize(width: Int, height: Int, for display: CGDirectDisplayID) -> SCStreamConfiguration {
        queue.sync {
            if width != configuration.width || height != configuration.height {
                pendingDisplay = (display, width, height)
            }
            configuration.width = width
            configuration.height = height
            return configuration
        }
    }

    func cancelPendingDisplay() {
        queue.sync { pendingDisplay = nil }
    }

    /// Holds every frame until the switch to `display` ends (`displayChanged` or `cancelPendingDisplay`): while the
    /// content filter changes a frame can show either display, also when both displays give the same size.
    func holdFrames(for display: CGDirectDisplayID) {
        queue.sync {
            if pendingDisplay == nil {
                pendingDisplay = (display, configuration.width, configuration.height)
            }
        }
    }

    /// A warning from outside the frame queue; a repeat of the same text is dropped.
    func warn(_ text: String) {
        queue.async { [self] in
            if !warnings.contains(text) {
                warnings.append(text)
            }
        }
    }

    func setPaused(_ value: Bool) {
        queue.async { [self] in
            if paused && !value {
                policy.restart(reason: "resume")
                latestBuffer = nil
            }
            let changed = paused != value
            paused = value
            pauseLock.lock()
            pausedNow = value
            pauseLock.unlock()
            // The stream stays open: stopping one can end another app's screen share, and a new one can take many
            // seconds to give a frame. It only gets as slow as on a still screen.
            if changed, options.videoOut == nil {
                applyRate(value ? idleFps : rate.currentFps)
            }
        }
    }

    /// Whether the recording is paused, without waiting for the frame queue: a feed asks before it takes a screenshot.
    var isPausedNow: Bool {
        pauseLock.lock()
        defer { pauseLock.unlock() }
        return pausedNow
    }

    /// Keep the focus transition even on a still desktop. The same metadata travels with every display's frames.
    func focusChanged(to id: CGDirectDisplayID?) {
        queue.async { [self] in
            guard let id, id != focusedDisplayID else { return }
            focusedDisplayID = id
            guard firstTimestamp != nil else { return }
            policy.restart(reason: "focus-change")
            guard !paused, pendingDisplay == nil, let buffer = latestBuffer,
                  let signature = signature(of: buffer) else { return }
            var candidate = policy
            let decision = candidate.consider(signature)
            guard decision.keep else { return }
            let nowMs = elapsedMs(CMClockGetTime(CMClockGetHostTimeClock()))
            _ = keepHeld(buffer, timestampMs: nowMs, decision: decision, candidate: candidate)
        }
    }

    /// The `status` answer, read on the frame queue.
    func status() -> [String: Any] {
        let pace = stream?.pace
        return queue.sync {
            var row: [String: Any] = ["state": paused ? "paused" : "recording", "frames": kept.count,
                                      "capturedFrames": captured, "writtenFrames": writtenFrames,
                                      "bytesWritten": policy.bytesWritten]
            if let currentDisplayID {
                row["displayId"] = currentDisplayID
            }
            if let lastTimestamp {
                row["elapsedMs"] = elapsedMs(lastTimestamp)
            }
            if let pace {
                row["screenshotPace"] = pace.row
            }
            return row
        }
    }

    /// A stream restarted after its display went away starts without the old stream's error.
    func clearFailure() {
        queue.sync { streamError = nil }
    }

    func startHeartbeat() {
        guard heartbeat.enabled else { return }
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + .milliseconds(250), repeating: .milliseconds(250))
        timer.setEventHandler { [weak self] in self?.heartbeatTick() }
        timer.resume()
        heartbeatTimer = timer
    }

    func stopHeartbeat() {
        heartbeatTimer?.cancel()
        heartbeatTimer = nil
        queue.sync { latestBuffer = nil }
    }

    private func elapsedMs(_ timestamp: CMTime) -> Int {
        let elapsed = CMTimeSubtract(timestamp, firstTimestamp ?? timestamp)
        return Int((CMTimeGetSeconds(elapsed) * 1000).rounded())
    }

    private func heartbeatTick() {
        guard !paused, let buffer = latestBuffer, firstTimestamp != nil else { return }
        let nowMs = elapsedMs(CMClockGetTime(CMClockGetHostTimeClock()))
        guard heartbeat.due(nowMs: nowMs, lastKeptMs: lastKeptMs), let signature = signature(of: buffer) else { return }
        var candidate = policy
        guard let beat = candidate.heartbeat(signature) else { return }
        if keepHeld(buffer, timestampMs: nowMs, decision: beat, candidate: candidate) {
            heartbeatFrames += 1
        }
    }

    /// `keep` for a buffer that was already delivered once.
    private func keepHeld(_ pixelBuffer: CVPixelBuffer, timestampMs: Int, decision: KeepPolicy.Decision,
                          candidate: KeepPolicy) -> Bool {
        guard keep(pixelBuffer, timestampMs: timestampMs, decision: decision, candidate: candidate) else { return false }
        reusedFrames += 1
        return true
    }

    private func signature(of pixelBuffer: CVPixelBuffer) -> FrameSignature? {
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
        return FrameSignature(bgra: UnsafeRawPointer(base), width: CVPixelBufferGetWidth(pixelBuffer),
                              height: CVPixelBufferGetHeight(pixelBuffer),
                              bytesPerRow: CVPixelBufferGetBytesPerRow(pixelBuffer), stride: 4)
    }

    /// Asks the live stream for a new delivery rate. Frames arrive on `queue`, so this is called
    /// from there; `updateConfiguration` is async, and a refusal simply leaves the current rate
    /// in place, which is the behaviour a recorder without rate switching already had.
    private func applyRate(_ fps: Double) {
        let interval = frameInterval(fps: fps)
        configuration.minimumFrameInterval = CMTime(value: interval.value, timescale: interval.timescale)
        rateChanged?(fps)
        guard let stream else { return }
        let configuration = self.configuration
        Task { [weak stream, weak self] in
            do {
                try await stream?.updateConfiguration(configuration)
            } catch {
                self?.noteRateChangeRefused(error)
            }
        }
    }

    private func noteRateChangeRefused(_ error: Error) {
        queue.async { [self] in
            guard !rateChangeWarned else { return }
            rateChangeWarned = true
            warnings.append("the stream refused a frame-rate change, recording continues at the previous rate: \(error.localizedDescription)")
        }
    }

    /// `standard` is the size the movie would have at `--movie-quality standard`, which its bit rate is computed from.
    func prepareVideo(width: Int, height: Int, standard: CGSize) throws {
        guard let path = options.videoOut else { return }
        let url = URL(fileURLWithPath: path)
        guard !FileManager.default.fileExists(atPath: path) else {
            throw NSError(domain: "ax-tool", code: 1, userInfo: [NSLocalizedDescriptionKey: "video already exists; choose a new output path"])
        }
        let writer = try AVAssetWriter(outputURL: url, fileType: options.selection.codec == "prores4444" ? .mov : .mp4)
        // Retain completed fragments if the process dies before finishWriting. This keeps long recordings
        // recoverable without stopping the stream, audio receiver or cursor monitor every three minutes.
        writer.movieFragmentInterval = CMTime(seconds: 10, preferredTimescale: 600)
        if #available(macOS 14.0, *) {
            writer.initialMovieFragmentInterval = CMTime(seconds: 1, preferredTimescale: 600)
        }
        var settings: [String: Any] = [
            AVVideoCodecKey: options.selection.codec == "prores4444" ? AVVideoCodecType.proRes4444 : AVVideoCodecType.h264,
            AVVideoWidthKey: width,
            AVVideoHeightKey: height,
        ]
        if options.selection.codec != "prores4444" {
            settings[AVVideoCompressionPropertiesKey] = h264Compression(standard: standard, fps: options.activeFps)
        }
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: settings)
        input.expectsMediaDataInRealTime = true
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        for source in options.audioSources {
            let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: aacSettings(channels: audioChannelCount(source)))
            audioInput.expectsMediaDataInRealTime = true
            guard writer.canAdd(audioInput) else {
                throw NSError(domain: "ax-tool", code: 1, userInfo: [NSLocalizedDescriptionKey: "the movie cannot take a \(source.rawValue) audio track"])
            }
            writer.add(audioInput)
            audioInputs[source] = audioInput
        }
        guard writer.startWriting() else {
            throw writer.error ?? NSError(domain: "ax-tool", code: 1, userInfo: [NSLocalizedDescriptionKey: "video writer refused to start"])
        }
        self.writer = writer
        self.writerInput = input
        self.adaptor = adaptor
    }

    private func h264Compression(standard: CGSize, fps: Double) -> [String: Any] {
        [
            AVVideoAverageBitRateKey: options.selection.movieQuality.bitRate(standardWidth: Int(standard.width),
                                                                             standardHeight: Int(standard.height), fps: fps),
            AVVideoExpectedSourceFrameRateKey: Int(fps.rounded()),
            AVVideoMaxKeyFrameIntervalKey: max(1, Int((fps * 2).rounded())),
            AVVideoAllowFrameReorderingKey: false,
            // Varying ScreenCaptureKit cadence with reordered H.264 frames made fragment closure fail (-16341).
            AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
        ]
    }

    var frameQueue: DispatchQueue { queue }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[String: Any]],
              let rawStatus = attachments.first?[SCStreamFrameInfo.status.rawValue] as? Int,
              SCFrameStatus(rawValue: rawStatus) == .complete,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        consume(pixelBuffer, timestamp: CMSampleBufferGetPresentationTimeStamp(sampleBuffer))
    }

    /// Called on frameQueue by either the desktop stream or the isolated-window compositor.
    func consume(_ pixelBuffer: CVPixelBuffer, timestamp: CMTime) {
        if firstTimestamp == nil {
            firstTimestamp = timestamp
            if streamStart == nil {
                streamStart = timestamp
            }
            movieStartLock.lock()
            movieStartTime = timestamp
            movieStartLock.unlock()
            writer?.startSession(atSourceTime: timestamp)
            audio?.movieStarted(at: timestamp)
            let hostNow = CMClockGetTime(CMClockGetHostTimeClock())
            let at = epochMs(ofHostTime: timestamp, hostNow: hostNow, epochNowMs: Date().timeIntervalSince1970 * 1000)
            firstFrameEpoch = at
            noteMovieStart(at)
        }
        lastTimestamp = timestamp
        captured += 1
        guard !paused else { return }
        // Configuration can deliver the new size before the content filter succeeds.
        guard pendingDisplay == nil else { return }
        if let adaptor, let writerInput, writerInput.isReadyForMoreMediaData {
            // A refused append is how a dimension or format mismatch shows itself. Warn once:
            // the rest of the recording would repeat it on every frame.
            if adaptor.append(pixelBuffer, withPresentationTime: timestamp) {
                writtenFrames += 1
            } else if !videoAppendFailed {
                videoAppendFailed = true
                warnings.append("the video writer refused a frame: \(writer?.error.map { String(describing: $0) } ?? "no writer error reported")")
            }
        }
        // A focus transition needs the current image even when the desktop is still and heartbeats are off.
        latestBuffer = pixelBuffer
        guard let signature = signature(of: pixelBuffer) else { return }
        let timestampMs = elapsedMs(timestamp)
        var candidate = policy
        let decision = candidate.consider(signature)
        if let fps = rate.observe(kept: decision.moved, atMs: streamMs(timestamp)) {
            applyRate(fps)
        }

        guard decision.keep else {
            policy = candidate
            return
        }
        keep(pixelBuffer, timestampMs: timestampMs, decision: decision, candidate: candidate)
    }

    /// Writes one kept frame and commits `candidate`. False when the frame was not admitted.
    @discardableResult
    private func keep(_ pixelBuffer: CVPixelBuffer, timestampMs: Int, decision: KeepPolicy.Decision,
                      candidate: KeepPolicy) -> Bool {
        // A full-size PNG takes longer to encode than a frame lasts (a retina window: 150 to 400 ms). Encoded here, it
        // held this queue, so the stream and the movie fell to about 6 fps (2026-10-26). The encoder has its own queue;
        // only the pixels are copied out here, because the stream reuses its few buffers.
        guard admitPNG(videoConfigured: options.videoOut != nil, pending: pendingEncodes, maximum: Self.maxPendingEncodes) else {
            encoderBehind += 1
            return false
        }
        let image = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cgImage = context.createCGImage(image, from: image.extent) else {
            warnings.append("frame at \(timestampMs) ms could not be rendered")
            return false
        }
        policy = candidate
        lastKeptMs = timestampMs
        reservedFrames += 1
        let index = reservedFrames
        let jpeg = options.frameJpeg
        let file = String(format: "keep-%04d.%@", index, jpeg == nil ? "png" : "jpg")
        let url = URL(fileURLWithPath: outDir).appendingPathComponent(file)
        let frame = KeptFrame(index: index, file: file, timestampMs: timestampMs, changePercent: decision.changePercent,
                              reason: decision.reason, displayID: currentDisplayID, focusedDisplayID: focusedDisplayID,
                              motionBoxes: decision.motionBoxes)
        let encode = { () -> (failure: String?, bytes: Int) in
            guard let data = encodedFrame(cgImage, jpegQuality: jpeg) else {
                return ("frame at \(timestampMs) ms could not be encoded", 0)
            }
            do {
                try data.write(to: url, options: .atomic)
                return (nil, data.count)
            } catch {
                return ("frame at \(timestampMs) ms could not be written: \(error.localizedDescription)", 0)
            }
        }
        // On this queue: the frame is kept, or its failure is a warning.
        func land(_ result: (failure: String?, bytes: Int)) {
            if let failure = result.failure {
                warnings.append(failure)
                return
            }

            kept.append(frame)
            policy.noteWritten(bytes: result.bytes)
            var event: [String: Any] = ["event": "frame", "index": frame.index - 1, "file": frame.file, "path": url.path,
                                        "timestampMs": frame.timestampMs, "reason": frame.reason]
            if let id = frame.displayID {
                event["displayId"] = id
            }
            if let id = frame.focusedDisplayID { event["focusedDisplayId"] = id }
            emit(event)
            if let maxMb = options.maxMb, policy.capReached, policy.keptCount < policy.maxFrames, !byteCapWarned {
                byteCapWarned = true
                warnings.append("--max-mb \(maxMb) reached after \(kept.count) frames; later frames were measured, not kept")
            }
        }
        if options.videoOut == nil {
            land(encode())
        } else {
            pendingEncodes += 1
            encodeQueue.async { [self] in
                let result = encode()
                queue.async { [self] in
                    pendingEncodes -= 1
                    land(result)
                }
            }
        }

        return true
    }

    /// Waits until every kept frame is on disk and in `kept`. Call it after the stream stopped.
    func drainFrames() {
        queue.sync {}
        encodeQueue.sync {}
        queue.sync {
            if encoderBehind > 0 {
                warnings.append("\(encoderBehind) changed frames were not saved as PNG because the encoder fell behind")
            }
        }
    }

    /// What one piece kept: its frames, counters and warnings, and its time 0.
    struct PieceTally {
        let outDir: String
        let kept: [KeptFrame]
        let captured: Int
        let writtenFrames: Int
        let bytesWritten: Int
        let displaySwitches: Int
        let heartbeatFrames: Int
        let reusedFrames: Int
        let warnings: [String]
        /// The host time of the piece's time 0; nil before the run's first frame.
        let origin: CMTime?
        let firstFrameEpochMs: Double?

        /// Frames that could have been kept and were not.
        var droppedFrames: Int { captured + reusedFrames - kept.count }
    }

    /// On `queue`.
    private func currentTally() -> PieceTally {
        PieceTally(outDir: outDir, kept: kept, captured: captured, writtenFrames: writtenFrames,
                   bytesWritten: policy.bytesWritten, displaySwitches: displaySwitches, heartbeatFrames: heartbeatFrames,
                   reusedFrames: reusedFrames, warnings: warnings, origin: firstTimestamp, firstFrameEpochMs: firstFrameEpoch)
    }

    /// The open piece as it stands. At the end of a run, read it after `drainFrames` and `finishVideo`.
    var tally: PieceTally { queue.sync { currentTally() } }

    /// The open piece's folder.
    var pieceDir: String { queue.sync { outDir } }

    /// The receiver of the first sound an `unmute` adds (`addSource`), paused when the recording is.
    func newAudio() -> NativeAudio {
        let (directory, paused) = queue.sync { (outDir, self.paused) }
        let audio = NativeAudio(sources: [], movieInputs: [:], sidecarDirectory: URL(fileURLWithPath: directory))
        audio.setPaused(paused)
        return audio
    }

    /// `--until-stop`: closes the open piece and opens the next one in `nextDir` on the same stream, between two frames
    /// on this queue. The next piece counts its time from now, starts with `warnings`, and takes the newest frame as
    /// its first one, because a still screen sends no new frame. Its events wait for `releaseEvents`, so a reader gets
    /// the closed piece's `piece` event first. An until-stop run has no movie, so every PNG is written on this queue and
    /// every frame kept so far is in the closed piece's tally.
    func rotate(to nextDir: String, warnings next: [String]) -> PieceTally {
        queue.sync {
            if encoderBehind > 0 {
                warnings.append("\(encoderBehind) changed frames were not saved as PNG because the encoder fell behind")
            }
            let closed = currentTally()
            outDir = nextDir
            kept = []
            reservedFrames = 0
            captured = 0
            writtenFrames = 0
            encoderBehind = 0
            displaySwitches = 0
            heartbeatFrames = 0
            reusedFrames = 0
            warnings = next
            byteCapWarned = false
            lastKeptMs = nil
            policy = KeepPolicy(thresholdPercent: policy.thresholdPercent, maxFrames: options.maxFrames,
                                maxBytes: maxBytes(megabytes: options.maxMb))
            heldEvents = []
            // Before the run's first frame there is no time to count from: the next frame sets it, as at the start.
            guard firstTimestamp != nil else { return closed }
            let now = CMClockGetTime(CMClockGetHostTimeClock())
            firstTimestamp = now
            firstFrameEpoch = Date().timeIntervalSince1970 * 1000
            lastTimestamp = now
            if !paused, pendingDisplay == nil, let buffer = latestBuffer, let signature = signature(of: buffer) {
                var candidate = policy
                let decision = candidate.consider(signature)
                if decision.keep {
                    _ = keepHeld(buffer, timestampMs: 0, decision: decision, candidate: candidate)
                }
            }
            return closed
        }
    }

    /// Sends the events the open piece held since `rotate`, after the closed piece's `piece` event.
    func releaseEvents() {
        queue.sync {
            let held = heldEvents ?? []
            heldEvents = nil
            held.forEach(CaptureEvents.emit)
        }
    }

    /// A frame or display event, held while a rotate's `piece` event is not out yet. On `queue`.
    private func emit(_ event: [String: Any]) {
        if heldEvents != nil {
            heldEvents?.append(event)
        } else {
            CaptureEvents.emit(event)
        }
    }

    /// Milliseconds since the run's first frame. A rotate restarts `elapsedMs` for the next piece, not this clock, so
    /// the frame-rate policy's calm time does not jump back.
    private func streamMs(_ timestamp: CMTime) -> Int {
        Int((CMTimeGetSeconds(CMTimeSubtract(timestamp, streamStart ?? timestamp)) * 1000).rounded())
    }

    // Delegate callbacks are NOT bound to sampleHandlerQueue, so this runs on some other queue.
    // `stopped.wait` can also return on its timeout rather than on this signal, and a
    // `frameQueue.sync {}` cannot order a write made elsewhere — so both the write and the read
    // go through the frame queue, and the signal stays inside the block that did the write.
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        queue.async { [self] in
            streamError = error
            stopped.signal()
        }
    }

    /// A frame source with no delegate (`ScreenshotFeed`) reports its end here, as the stream does above.
    func feedFailed(_ error: Error) {
        queue.async { [self] in
            streamError = error
            stopped.signal()
        }
    }

    var failure: Error? {
        queue.sync {
            streamError ?? (writer?.status == .failed
                ? writer?.error ?? NSError(domain: "ax-tool", code: 1,
                    userInfo: [NSLocalizedDescriptionKey: "the movie writer stopped accepting frames"])
                : nil)
        }
    }
    var streamHasFailed: Bool { queue.sync { streamError != nil } }

    /// The first frame's host time: the origin of every timestamp in the result, audio included.
    var origin: CMTime? { queue.sync { firstTimestamp } }

    /// `origin` on the wall clock, in epoch milliseconds; nil before the first frame.
    var firstFrameEpochMs: Double? { queue.sync { firstFrameEpoch } }

    /// The same moment without waiting for the frame queue, for the cursor track's 60 Hz samples; nil before it.
    var movieStart: CMTime? {
        movieStartLock.lock()
        defer { movieStartLock.unlock() }
        return movieStartTime
    }

    /// `set-fps`: a new rate pair, applied at once at the new active rate.
    func setFrameRates(active: Double?, idle: Double?) -> (active: Double, idle: Double) {
        queue.sync {
            activeFps = active ?? activeFps
            idleFps = min(idle ?? idleFps, activeFps)
            rate = FrameRatePolicy(activeFps: activeFps, idleFps: idleFps,
                                   quietMs: options.quietMs)
            applyRate(paused && options.videoOut == nil ? idleFps : activeFps)
            return (activeFps, idleFps)
        }
    }

    /// `set-threshold`.
    func setThreshold(_ percent: Double) {
        queue.sync { policy.setThreshold(percent) }
    }

    /// The next frame is kept as the first one at a new output size.
    func noteResize() {
        queue.async { [self] in policy.restart(reason: "resize") }
    }

    /// A change to the live configuration, made on the frame queue; the caller hands the result to the stream.
    func changeConfiguration(_ change: (SCStreamConfiguration) -> Void) -> SCStreamConfiguration {
        queue.sync {
            change(configuration)
            return configuration
        }
    }

    var rateSettings: (active: Double, idle: Double, threshold: Double) {
        queue.sync { (activeFps, idleFps, policy.thresholdPercent) }
    }

    var videoSucceeded: Bool { options.videoOut == nil || (writer?.status == .completed && !videoAppendFailed) }

    /// The movie starts at this frame. Its wall-clock time goes into `movie-start.json` now, before the frame's PNG
    /// (up to a second for a first retina frame), because the session hears of the start only from that PNG and
    /// counts marks in movie time from this moment (src/control/lib/recording-native.ts MOVIE_START_FILE).
    private func noteMovieStart(_ at: Double) {
        guard options.videoOut != nil else { return }
        let url = URL(fileURLWithPath: outDir).appendingPathComponent("movie-start.json")
        do {
            var status: [String: Any] = ["firstFrameEpochMs": at]
            if let currentDisplayID, let currentDisplayName {
                status["display"] = ["id": currentDisplayID, "name": currentDisplayName] as [String: Any]
            }
            try JSONSerialization.data(withJSONObject: status).write(to: url, options: .atomic)
        } catch {
            warnings.append("the movie's first-frame time could not be written: \(error.localizedDescription)")
        }
    }

    /// The movie's length (its first frame to its end), once `finishVideo` ended its writer session.
    private(set) var movieMs: Int?

    /// `stop` is the host-clock moment recording stopped. Frames carry host-clock timestamps and
    /// the session started at the first one, so the end needs no duration from another origin.
    func finishVideo(stoppedAt stop: CMTime) {
        guard let writer, let writerInput else { return }
        if let firstTimestamp {
            let end = movieSessionEnd(stop: stop, lastFrame: lastTimestamp)
            writer.endSession(atSourceTime: end)
            movieMs = movieLengthMs(first: firstTimestamp, end: end)
        }
        writerInput.markAsFinished()
        let done = DispatchSemaphore(value: 0)
        writer.finishWriting { done.signal() }
        // A writer that never calls back used to hold this thread forever, after the capture had
        // already succeeded. Ten seconds is generous for finalising a file; past that, warn and go on.
        if done.wait(timeout: .now() + 10) == .timedOut {
            warnings.append("video writer did not finish within 10s; the file may be truncated")
        }
        if writer.status != .completed {
            warnings.append("video writer ended with status \(writer.status.rawValue): \(writer.error.map { String(describing: $0) } ?? "unknown")")
        }
    }
}

/// At most this many cells on one sheet. 5000 kept frames would otherwise ask for a
/// 1200x181812 bitmap (about 832 MiB, and past what CoreGraphics will allocate); the sheet is
/// something a human looks at in one glance, so beyond this it samples evenly and says which
/// frames it took under `sampledFrameIndexes`.
/// A kept frame's file. The JPEG has the pixels that `sips -s formatOptions` makes from the PNG, for about a fifteenth
/// of the CPU time: the PNG encoder and a second process fall away (measured 2026-12-26 on 12 frames of 2560 and 2880 px).
func encodedFrame(_ image: CGImage, jpegQuality: Double?) -> Data? {
    guard let jpegQuality else {
        return NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
    }
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: jpegQuality] as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
}

private let contactSheetMaxCells = 200

/// Picks up to `contactSheetMaxCells` frames, evenly spaced, keeping the first and the last.
private func contactSheetSelection(_ count: Int) -> [Int] {
    guard count > contactSheetMaxCells else { return Array(0..<count) }
    return (0..<contactSheetMaxCells).map { slot in
        Int((Double(slot) * Double(count - 1) / Double(contactSheetMaxCells - 1)).rounded())
    }
}

/// Kept frames tiled six per row at 200 px thumbnails with a timestamp label, the shape the
/// capture review discipline expects: one PNG that shows the whole motion in one look. Each
/// thumbnail is read back from its own PNG and released again, so the sheet costs one frame of
/// memory at a time rather than one per kept frame.
func writeContactSheet(_ frames: [KeptFrame], in directory: URL, to url: URL) -> (rows: Int, columns: Int, sampled: [Int])? {
    guard !frames.isEmpty else { return nil }
    let selection = contactSheetSelection(frames.count)
    let cell = 200
    let label = 18
    let columns = min(6, selection.count)
    let rows = (selection.count + columns - 1) / columns
    let width = columns * cell
    let height = rows * (cell + label)
    guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8,
                                        samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                        bytesPerRow: 0, bitsPerPixel: 0),
          let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else {
        return nil
    }
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphics
    let cg = graphics.cgContext
    cg.setFillColor(CGColor(gray: 0.12, alpha: 1))
    cg.fill(CGRect(x: 0, y: 0, width: width, height: height))
    let attributes: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedSystemFont(ofSize: 11, weight: .regular),
        .foregroundColor: NSColor.white,
    ]
    for (position, frameIndex) in selection.enumerated() {
        let frame = frames[frameIndex]
        let column = position % columns
        let row = position / columns
        // Bitmap contexts are bottom-left origin; lay rows out from the top.
        let originY = height - (row + 1) * (cell + label)
        let originX = column * cell
        // autoreleasepool: the decoded frame is full screen resolution, so without it every
        // image read here would stay alive until the whole loop ends, which is the retention
        // this function was changed to avoid.
        autoreleasepool {
            let source = CGImageSourceCreateWithURL(directory.appendingPathComponent(frame.file) as CFURL, nil)
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: cell,
            ]
            if let source, let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
                let fit = min(CGFloat(cell) / CGFloat(thumb.width), CGFloat(cell) / CGFloat(thumb.height), 1)
                let drawWidth = CGFloat(thumb.width) * fit
                let drawHeight = CGFloat(thumb.height) * fit
                cg.draw(thumb, in: CGRect(x: CGFloat(originX) + (CGFloat(cell) - drawWidth) / 2,
                                          y: CGFloat(originY + label) + (CGFloat(cell) - drawHeight) / 2,
                                          width: drawWidth, height: drawHeight))
            }
        }
        let text = String(format: "#%d  +%dms  %.1f%%", frame.index, frame.timestampMs, frame.changePercent) as NSString
        text.draw(at: NSPoint(x: CGFloat(originX) + 4, y: CGFloat(originY) + 3), withAttributes: attributes)
    }
    NSGraphicsContext.restoreGraphicsState()
    guard let png = bitmap.representation(using: .png, properties: [:]) else { return nil }
    do {
        try png.write(to: url, options: .atomic)
    } catch {
        return nil
    }
    return (rows, columns, selection)
}

func cmdCaptureScreen() {
    defaultErrorCode = "failed"
    guard #available(macOS 13.0, *) else {
        errorExit("capture needs macOS 13 or newer")
    }
    let startWarnings = runFromPrivateRecorderCopy()
    requireScreenRecording()
    let options = recordOptions(startWarnings: startWarnings)
    do {
        try FileManager.default.createDirectory(atPath: options.outDir, withIntermediateDirectories: true)
    } catch {
        errorExit("cannot create --out directory: \(error.localizedDescription)")
    }

    if options.mode == "isolated" {
        captureIsolatedWindows(options)
        return
    }

    // Resolve what to capture before touching ScreenCaptureKit, so every refusal names its cause.
    var windowTarget: (id: CGWindowID, bounds: CGRect)?
    var display: DisplayGeometry?
    var sourceRect: CGRect?
    switch options.mode {
    case "window":
        let target = resolveRecordWindow(options)
        do {
            try validateRecordingWindow(target.id, excluding: options.selection.excludedWindowIDs)
        } catch {
            errorExit(error.localizedDescription)
        }
        windowTarget = target
        display = displayContaining(CGPoint(x: target.bounds.midX, y: target.bounds.midY))
    case "region":
        guard let region = options.region else { errorExit("region mode needs --region x,y,w,h", code: "invalid-argument") }
        // One display holds all of it: a midpoint lookup recorded past the display's edge or failed after the folder.
        let displays = activeDisplays()
        guard let id = regionDisplay(region, displays: displays.map { DisplayFrame(id: $0.id, bounds: $0.bounds) }),
              let found = displays.first(where: { $0.id == id }) else {
            let area = [region.minX, region.minY, region.width, region.height].map { String(Int($0.rounded())) }
            errorExit("the area \(area.joined(separator: ",")) is not inside one display; run `ax-tool screens`", code: "display-missing")
        }
        display = found
        sourceRect = CGRect(x: region.minX - found.bounds.minX, y: region.minY - found.bounds.minY,
                            width: region.width, height: region.height)
    default:
        if let id = options.displayID {
            display = displayForID(id)
        } else if options.followFocus,
                  let id = displayUnder(CGEvent(source: nil)?.location,
                                        displays: activeDisplays().map { DisplayFrame(id: $0.id, bounds: $0.bounds) })
                      ?? currentFocusDisplay() {
            // It starts on the screen with the pointer, as the follow rule's first tick does.
            display = displayGeometry(id)
        } else {
            display = displayForScreenIndex(options.screenIndex ?? 0)
        }
    }
    guard let display else { errorExit("no display for the capture target", code: "display-missing") }

    // A window marked never-capture on a display makes every open stream on it costly (`NeverCaptureRule`), so
    // `--frame-source auto` takes screenshots there. A recording that follows the focus can show any display.
    var neverCapture: [NeverCaptureApp] = []
    if options.mode == "screen" {
        do {
            neverCapture = try neverCaptureApps(on: options.followFocus ? nil : display.id)
        } catch {
            // Unknown is not clean: the capture goes on as before, and the log says the probe did not answer.
            FileHandle.standardError.write(Data("record: never-capture probe failed, capture source chosen without it: \(error)\n".utf8))
        }
    }
    var screenshotsAvailable = false
    if #available(macOS 14.0, *) { screenshotsAvailable = true }
    let frameSource: FrameSource
    var frameSourceNote: String?
    switch chooseFrameSource(options.frameSource, FrameSourceFacts(
        screenMode: options.mode == "screen", movie: options.videoOut != nil, audio: !options.audioSources.isEmpty,
        screenshotsAvailable: screenshotsAvailable, blocked: !neverCapture.isEmpty)) {
    case .refuse(let reason):
        errorExit(reason, code: "invalid-argument")
    case .use(let source, let note):
        frameSource = source
        frameSourceNote = note.map { "\(neverCapture.map(\.name).joined(separator: ", ")): \($0)" }
    }

    let indicator = RecordingIndicator(enabled: options.selection.indicator)
    indicator.update([windowTarget?.bounds ?? options.region ?? display.bounds])
    defer { indicator.close() }

    let content: SCShareableContent
    do {
        // The windows the movie leaves out too (the camera preview, a countdown): one the list does not hold yet
        // could not be left out, so the movie would show it.
        content = try shareableContent(listing: indicator.windowIDs.union(options.selection.excludedWindowIDs))
    } catch {
        errorExit("ScreenCaptureKit refused to enumerate content: \(error.localizedDescription)", code: captureErrorCode(error))
    }
    let filter: SCContentFilter
    let pointSize: CGSize
    if let windowTarget {
        guard let window = content.windows.first(where: { $0.windowID == windowTarget.id }) else {
            errorExit("window \(windowTarget.id) is not shareable; inspect again")
        }
        filter = SCContentFilter(desktopIndependentWindow: window)
        pointSize = window.frame.size
    } else {
        guard let scDisplay = content.displays.first(where: { $0.displayID == display.id }) else {
            errorExit("display \(display.id) is not shareable", code: "display-missing")
        }
        // Fail closed: a window the caller asked to leave out that is not listed cannot be left out, and it would be
        // filmed. The border's panels stay best effort (`shareableContent` warns about them).
        do {
            try requireExclusionsListed(options.selection.excludedWindowIDs, in: content)
        } catch {
            errorExit("\(error.localizedDescription), so nothing was recorded; try again", code: "failed")
        }
        let excluded = indicator.windowIDs.union(options.selection.excludedWindowIDs)
            .union(overlayExclusions(in: content, keep: options.keepOverlays))
        filter = SCContentFilter(display: scDisplay, excludingWindows: content.windows.filter { excluded.contains($0.windowID) })
        pointSize = sourceRect?.size ?? display.bounds.size
    }
    let configuration = SCStreamConfiguration()
    // Round DOWN to even here, not later in prepareVideo: h264 needs even dimensions, and an
    // odd capture size used to mean SCStream delivered an odd CVPixelBuffer while the writer had
    // been configured one pixel smaller. The adaptor then refused every append and only a
    // generic writer-status warning said so.
    let output = recordOutputSize(options, points: pointSize, scale: display.scale)
    let standard = recordOutputSize(options, points: pointSize, scale: display.scale, quality: .standard)
    let width = Int(output.width)
    let height = Int(output.height)
    configuration.width = width
    configuration.height = height
    if let sourceRect {
        configuration.sourceRect = sourceRect
    }
    configuration.pixelFormat = kCVPixelFormatType_32BGRA
    let activeInterval = frameInterval(fps: options.activeFps)
    configuration.minimumFrameInterval = CMTime(value: activeInterval.value, timescale: activeInterval.timescale)
    configuration.queueDepth = 5
    // The editor draws the cursor again from the track (`--cursor-shapes`), smoothed and scaled.
    configuration.showsCursor = !CommandLine.arguments.contains("--hide-cursor")
    configuration.backgroundColor = options.selection.transparent ? captureClearColor : captureOpaqueColor
    if #available(macOS 14.0, *) {
        configuration.ignoreShadowsSingleWindow = true
        configuration.preservesAspectRatio = true
    }
    configureAudio(configuration, options)

    let recorder = NativeRecorder(options: options, configuration: configuration, displayID: display.id)
    do {
        try recorder.prepareVideo(width: width, height: height, standard: standard)
    } catch {
        errorExit("cannot open --video-out: \(error.localizedDescription)")
    }
    let audio = options.audioSources.isEmpty ? nil : NativeAudio(
        sources: options.audioSources, movieInputs: recorder.audioInputs,
        sidecarDirectory: options.audioSidecar ? URL(fileURLWithPath: options.outDir) : nil)
    recorder.audio = audio
    if let frameSourceNote {
        recorder.warn(frameSourceNote)
    }
    // The start, a restart on another display and a rotate that chose the frame source again make their feeds here.
    let makeFeed: (SCContentFilter, FrameSource) throws -> any CaptureFeed = { filter, source in
        if source == .screenshot, #available(macOS 14.0, *) {
            return ScreenshotFeed(filter: filter, configuration: configuration, recorder: recorder) { pace in
                CaptureEvents.emit(["event": "screenshot-pace"].merging(pace.row) { first, _ in first })
            }
        }
        let stream = SCStream(filter: filter, configuration: configuration, delegate: recorder)
        try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: recorder.frameQueue)
        if let audio = recorder.audio {
            try addAudioOutputs(audio, to: stream)
        }
        return stream
    }
    let stream: any CaptureFeed
    do {
        stream = try makeFeed(filter, frameSource)
        recorder.stream = stream
        try awaitResult { try await stream.startCapture() }
    } catch {
        errorExit("recording never started: \(error.localizedDescription)", code: captureErrorCode(error))
    }
    if frameSource == .screenshot, #available(macOS 14.0, *), options.activeFps > ScreenshotFeed.maxFps {
        recorder.warn("frames come by screenshot, \(Int(ScreenshotFeed.maxFps)) a second at most (asked: \(options.activeFps))")
    }
    recorder.startHeartbeat()
    let host = ScreenStreamHost(options: options, recorder: recorder, configuration: configuration, indicator: indicator,
                                stream: stream, filter: filter, frameSource: frameSource, makeFeed: makeFeed,
                                display: display, pointSize: pointSize, audio: audio)
    // Only a caller that passed the flag knows these fields and this event.
    let reportsFrameSource = argValue("--frame-source") != nil
    if options.controlStdin {
        CaptureEvents.enabled = true
        host.startControlChannel()
        CaptureEvents.emit(["event": "state", "state": "recording", "displayId": display.id])
        if reportsFrameSource {
            CaptureEvents.emit(["event": "frame-source", "source": frameSource.rawValue, "displayId": display.id,
                                "neverCapture": neverCapture.map(\.row)])
            // The first screenshot was timed before the events were on.
            if let pace = stream.pace {
                CaptureEvents.emit(["event": "screenshot-pace"].merging(pace.row) { first, _ in first })
            }
        }
    }
    if options.mode == "screen" {
        displayReconfigurationHandler = { changed, flags in
            DispatchQueue.main.async {
                switch displayChangeAction(changed: changed, flags: flags, recorded: host.display.id,
                                           followFocus: options.followFocus) {
                case .ignore:
                    break
                case .switchToFocus:
                    host.displayLost = true
                case .end:
                    host.displayRemoved = true
                }
            }
        }
        CGDisplayRegisterReconfigurationCallback(displayReconfigurationCallback, nil)
    }
    // The rectangle the cursor track is relative to, in global points: the window as it moves (the loop's 0.25 s
    // tick keeps it current), the region, or the recorded display, which a switch or follow-focus changes. A movie keeps
    // its first size and letterboxes a display of another shape into it, so that rectangle takes the movie's shape.
    let movieSize = options.videoOut == nil ? nil : CGSize(width: width, height: height)
    let capturedRect = windowTarget?.bounds ?? options.region ?? sourceRect.map {
        $0.offsetBy(dx: display.bounds.minX, dy: display.bounds.minY)
    } ?? display.bounds
    let trackedGeometry = LockedCursorGeometry(CursorTrackGeometry(
        rect: cursorTrackRect(display: capturedRect, movie: movieSize), clickRegions: [capturedRect]))
    var cursorTrack: CursorTrackWriter?
    if let path = argValue("--cursor-track") {
        cursorTrack = CursorTrackWriter(path: path, shapes: argValue("--cursor-shapes")) { trackedGeometry.value }
        if CommandLine.arguments.contains("--shortcuts") { cursorTrack?.watchShortcuts() }
        if cursorTrack == nil { recorder.warn("the cursor track \(path) could not be created") }
    }
    // `piece.at` only measures the piece's wall time (stats.durationMs). The cursor track counts from the movie's first
    // frame, which came up to 0.18 s before it when the capture records audio.
    var piece = PieceStart(at: Date(), width: width, height: height, scale: display.scale, displayID: display.id,
                           frameSource: frameSource, neverCapture: neverCapture)
    host.cursorTrack = cursorTrack
    if options.mode == "screen", sourceRect == nil {
        // Moved when the stream takes the new display, not on a later tick; the next row names the new point width.
        host.onDisplayChange = { geometry in
            trackedGeometry.value = CursorTrackGeometry(
                rect: cursorTrackRect(display: geometry.bounds, movie: movieSize), clickRegions: [geometry.bounds])
            cursorTrack?.pointWidthChanged()
        }
    }
    cursorTrack?.start { recorder.movieStart }
    if options.untilStop {
        /// At a rotate, what a capture of its own would find at its start: the never-capture windows now, and with
        /// `--frame-source auto` the frame source they call for. A window that came or went moves the next piece to
        /// screenshots or back to the stream.
        func chooseFrameSourceAgain() {
            let blockers: [NeverCaptureApp]
            do {
                blockers = try neverCaptureApps(on: options.followFocus ? nil : host.display.id)
            } catch {
                FileHandle.standardError.write(Data("record: never-capture probe failed at a rotate, the frame source stays: \(error)\n".utf8))
                return
            }
            piece.neverCapture = blockers
            guard options.frameSource == .auto, case .use(let source, let note) = chooseFrameSource(.auto, FrameSourceFacts(
                screenMode: true, movie: false, audio: host.audio != nil, screenshotsAvailable: screenshotsAvailable,
                blocked: !blockers.isEmpty)) else { return }
            if let note {
                recorder.warn("\(blockers.map(\.name).joined(separator: ", ")): \(note)")
            }
            guard source != host.frameSource else { return }
            do {
                try host.useFrameSource(source)
            } catch {
                recorder.warn("could not move the recording to frames by \(source.rawValue): \(error.localizedDescription)")
            }
            piece.frameSource = host.frameSource
        }

        host.onRotate = { next in
            // A refused folder leaves the open piece recording: nothing has changed yet.
            if let problem = rotateTargetProblem(next, open: recorder.pieceDir) {
                recorder.warn(problem)
                CaptureEvents.error("invalid-argument", problem)
                return
            }
            do {
                try FileManager.default.createDirectory(atPath: next, withIntermediateDirectories: true)
            } catch {
                // The open piece stays whole: the run ends, and its result goes to stdout as at any end.
                let reason = "could not create the next piece's folder \(next), so the recording ends: \(error.localizedDescription)"
                recorder.warn(reason)
                CaptureEvents.error("failed", reason)
                host.stopRequested = true
                return
            }
            let closedStart = piece
            let tally = recorder.rotate(to: next, warnings: options.startWarnings)
            let closedTracks = host.audio?.rotate(sidecarDirectory: URL(fileURLWithPath: next))
            let rotatedAt = Date()
            let displaysUsed = host.displaysUsed
            host.startPiece()
            let size = recorder.changeConfiguration { _ in }
            piece = PieceStart(at: rotatedAt, width: size.width, height: size.height, scale: host.display.scale,
                               displayID: host.display.id, frameSource: host.frameSource,
                               neverCapture: closedStart.neverCapture)
            let result = pieceResult(ClosedPiece(
                tally: tally, start: closedStart,
                durationMs: Int((rotatedAt.timeIntervalSince(closedStart.at) * 1000).rounded()),
                cancelled: false, endedEarly: nil, exclusionFailure: nil, streamFailure: nil, displayID: host.display.id,
                displaysUsed: displaysUsed, tracks: closedTracks.flatMap { host.audio?.closeRotated($0, origin: tally.origin) },
                movieMs: nil, videoSucceeded: true, cursorTrack: nil, window: nil
            ), options: options, reportsFrameSource: reportsFrameSource)
            CaptureEvents.emit(["event": "piece", "out": tally.outDir, "result": result])
            recorder.releaseEvents()
            chooseFrameSourceAgain()
            if reportsFrameSource {
                CaptureEvents.emit(["event": "frame-source", "source": host.frameSource.rawValue, "displayId": host.display.id,
                                    "neverCapture": piece.neverCapture.map(\.row)])
            }
            if host.frameSource == .screenshot, #available(macOS 14.0, *), options.activeFps > ScreenshotFeed.maxFps {
                recorder.warn("frames come by screenshot, \(Int(ScreenshotFeed.maxFps)) a second at most (asked: \(options.activeFps))")
            }
        }
    }
    let cancelled = runRecordingLoop(duration: options.untilStop ? nil : options.duration) {
        if let target = windowTarget,
           let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow], target.id) as? [[CFString: Any]],
           let raw = rows.first?[kCGWindowBounds] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw) {
            indicator.update([bounds])
            trackedGeometry.value = CursorTrackGeometry(
                rect: cursorTrackRect(display: bounds, movie: movieSize), clickRegions: [bounds])
        }
        guard options.mode == "screen" else { return recorder.failure == nil && !host.stopRequested }

        return host.tick()
    }
    if options.mode == "screen" {
        CGDisplayRemoveReconfigurationCallback(displayReconfigurationCallback, nil)
        displayReconfigurationHandler = nil
    }
    indicator.close()
    cursorTrack?.stop()
    recorder.stopHeartbeat()
    let streamFailure = recorder.failure
    // A writer failure still leaves a live ScreenCaptureKit stream to stop.
    if !recorder.streamHasFailed {
        do {
            try awaitResult(timeoutSeconds: host.displayRemoved ? 5 : 30) { try await host.stream.stopCapture() }
        } catch {
            if !host.displayRemoved {
                recorder.warn("the stream did not stop cleanly: \(error.localizedDescription)")
            }
        }
    }
    let stoppedAt = CMClockGetTime(CMClockGetHostTimeClock())
    let durationMs = Int((Date().timeIntervalSince(piece.at) * 1000).rounded())
    if let streamFailure, !host.displayRemoved {
        recorder.warn("recording stopped early: \(streamFailure.localizedDescription)")
    }
    // Drain the frame and encode queues so the last kept frame is on disk before the sheet is built.
    recorder.drainFrames()
    host.audio?.close()
    recorder.finishVideo(stoppedAt: stoppedAt)
    // A `stop` is how an --until-stop run ends after its last piece, not a cancel; a signal still cancels it.
    let stoppedByCaller = cancelled || (host.stopRequested && !options.untilStop)
    let endedEarly = captureEarlyEnd(cancelled: stoppedByCaller, displayRemoved: host.displayRemoved,
                                     streamFailed: streamFailure != nil, exclusionUnresolved: host.exclusionFailure != nil)
    let tally = recorder.tally
    let result = pieceResult(ClosedPiece(
        tally: tally, start: piece, durationMs: durationMs, cancelled: stoppedByCaller, endedEarly: endedEarly,
        exclusionFailure: host.exclusionFailure, streamFailure: streamFailure, displayID: host.display.id,
        displaysUsed: host.displaysUsed, tracks: host.audio?.summaries(origin: tally.origin), movieMs: recorder.movieMs,
        videoSucceeded: recorder.videoSucceeded, cursorTrack: cursorTrack, window: windowTarget
    ), options: options, reportsFrameSource: reportsFrameSource)
    jsonOutput(result)
    if !recorder.videoSucceeded { exit(1) }
}

/// Why a rotate must not write into `next`, or nil: it is the open piece's folder under any name, or it already
/// holds a recording, whose frames and metadata the new piece would overwrite.
func rotateTargetProblem(_ next: String, open: String) -> String? {
    let files = FileManager.default
    func resolved(_ path: String) -> String { URL(fileURLWithPath: path).resolvingSymlinksInPath().path }
    func identity(_ path: String) -> [Int]? {
        guard let attributes = try? files.attributesOfItem(atPath: resolved(path)),
              let device = attributes[.systemNumber] as? Int, let file = attributes[.systemFileNumber] as? Int else { return nil }
        return [device, file]
    }
    if resolved(next) == resolved(open) || identity(next).map({ $0 == identity(open) }) == true {
        return "rotate refused: \(next) is the open piece's folder"
    }
    let taken = ((try? files.contentsOfDirectory(atPath: next)) ?? []).contains { name in
        ["metadata.json", "contact.png", "movie-start.json"].contains(name)
            || (name.hasPrefix("keep-") && (name.hasSuffix(".png") || name.hasSuffix(".jpg")))
            || (name.hasPrefix("audio-") && name.hasSuffix(".m4a"))
    }
    return taken ? "rotate refused: \(next) already holds a recording" : nil
}

/// How a piece began: the stream size, the display and the frame source then. Its result reports them.
private struct PieceStart {
    let at: Date
    let width: Int
    let height: Int
    let scale: CGFloat
    let displayID: CGDirectDisplayID
    var frameSource: FrameSource
    var neverCapture: [NeverCaptureApp]
}

/// One finished piece: what it kept and how it ended (`pieceResult`).
@available(macOS 13.0, *)
private struct ClosedPiece {
    let tally: NativeRecorder.PieceTally
    let start: PieceStart
    let durationMs: Int
    let cancelled: Bool
    let endedEarly: CaptureEarlyEnd?
    let exclusionFailure: String?
    let streamFailure: Error?
    /// The display at the piece's end.
    let displayID: CGDirectDisplayID
    let displaysUsed: [CGDirectDisplayID]
    let tracks: [[String: Any]]?
    let movieMs: Int?
    let videoSucceeded: Bool
    let cursorTrack: CursorTrackWriter?
    let window: (id: CGWindowID, bounds: CGRect)?
}

/// One piece's result: what ax-tool prints on stdout at its exit, and the `result` of a `piece` event at a rotate
/// (`--until-stop`). Both build it here, so a rotated piece reads like a piece that was a process of its own. It also
/// writes the piece's contact sheet and `metadata.json` into the piece's folder.
@available(macOS 13.0, *)
private func pieceResult(_ piece: ClosedPiece, options: RecordOptions, reportsFrameSource: Bool) -> [String: Any] {
    let tally = piece.tally
    let outURL = URL(fileURLWithPath: tally.outDir)
    let frames: [[String: Any]] = tally.kept.map { frame in
        var row: [String: Any] = [
            "index": frame.index - 1, "file": frame.file, "path": outURL.appendingPathComponent(frame.file).path,
            "timestampMs": frame.timestampMs, "changePercent": (frame.changePercent * 100).rounded() / 100,
            "reason": frame.reason, "captureEngine": "ScreenCaptureKit", "motionBoxes": frame.motionBoxesJSON,
        ]
        if let id = frame.displayID {
            row["displayId"] = id
        }
        if let id = frame.focusedDisplayID { row["focusedDisplayId"] = id }
        return row
    }
    var sheet: [String: Any] = [:]
    let sheetURL = outURL.appendingPathComponent("contact.png")
    if let layout = writeContactSheet(tally.kept, in: outURL, to: sheetURL) {
        sheet = ["path": sheetURL.path, "file": "contact.png", "rows": layout.rows, "columns": layout.columns,
                 "thumbSize": [200, 200], "sampledFrameIndexes": layout.sampled]
    }
    var recordedOptions: [String: Any] = [
        "mode": options.mode, "duration": options.duration, "activeFps": options.activeFps,
        "idleFps": options.idleFps, "changeThresholdPercent": options.threshold, "maxFrames": options.maxFrames,
        "width": piece.start.width, "height": piece.start.height, "scaleFactor": piece.start.scale,
        "transparent": options.selection.transparent, "codec": options.selection.codec,
        "indicator": options.selection.indicator, "indicatorCaptured": false,
        "displayId": piece.start.displayID, "followFocus": options.followFocus, "heartbeatSec": options.heartbeatSec,
        "quietMs": options.quietMs ?? FrameRatePolicy.defaultQuietMs(activeFps: options.activeFps),
        "audio": options.audioSources.map(\.rawValue), "audioSidecar": options.audioSidecar,
    ]
    if let micDevice = options.micDevice {
        recordedOptions["micDevice"] = micDevice
    }
    if let maxLongSide = options.maxLongSide {
        recordedOptions["maxLongSide"] = maxLongSide
    }
    if let maxMb = options.maxMb {
        recordedOptions["maxMb"] = maxMb
    }
    var data: [String: Any] = [
        "source": "native", "captureEngine": "ScreenCaptureKit", "scope": options.mode, "cancelled": piece.cancelled,
        "options": recordedOptions,
        "frames": frames,
        "stats": withMovieLength(["durationMs": piece.durationMs, "capturedFrames": tally.captured,
                                  "writtenFrames": tally.writtenFrames, "keptFrames": tally.kept.count,
                                  "droppedFrames": tally.droppedFrames, "bytesWritten": tally.bytesWritten,
                                  "displaySwitches": tally.displaySwitches, "heartbeatFrames": tally.heartbeatFrames],
                                 piece.movieMs),
        "warnings": tally.warnings,
        "sessionDir": tally.outDir,
        "display": ["id": piece.displayID],
        "displays": piece.displaysUsed,
    ]
    if reportsFrameSource {
        data["frameSource"] = piece.start.frameSource.rawValue
        if !piece.start.neverCapture.isEmpty {
            data["neverCapture"] = piece.start.neverCapture.map(\.row)
        }
    }
    if let tracks = piece.tracks {
        data["tracks"] = tracks
    }
    if let firstFrameEpochMs = tally.firstFrameEpochMs {
        data["firstFrameEpochMs"] = firstFrameEpochMs
    }
    if let endedEarly = piece.endedEarly {
        data["endedEarly"] = endedEarly.rawValue
    }
    if let exclusionFailure = piece.exclusionFailure {
        data["endedEarlyReason"] = exclusionFailure
    }
    if let streamFailure = piece.streamFailure {
        data["streamError"] = streamFailure.localizedDescription
    }
    if !sheet.isEmpty {
        data["contactSheet"] = sheet
    }
    if let videoOut = options.videoOut {
        data["videoOut"] = videoOut
    }
    if let cursorTrack = piece.cursorTrack {
        data["cursorTrack"] = ["path": cursorTrack.path, "samples": cursorTrack.samples, "clicks": cursorTrack.clicks,
                               "shapes": cursorTrack.shapeCount, "shortcuts": cursorTrack.shortcuts]
    }
    if let window = piece.window {
        data["window"] = ["id": window.id, "x": window.bounds.minX, "y": window.bounds.minY,
                          "width": window.bounds.width, "height": window.bounds.height]
    }
    let metadataURL = outURL.appendingPathComponent("metadata.json")
    if let metadata = try? JSONSerialization.data(withJSONObject: data, options: [.sortedKeys, .prettyPrinted]) {
        try? metadata.write(to: metadataURL, options: .atomic)
        data["metadataFile"] = metadataURL.path
    }
    return ["success": piece.videoSucceeded, "ok": piece.videoSucceeded, "data": data]
}

/// The stream output size: the selection's Standard size at the display scale, capped by `--max-long-side`, then
/// sized by `quality` (default: the `--movie-quality` preset) for an H.264 movie.
private func recordOutputSize(_ options: RecordOptions, points: CGSize, scale: CGFloat,
                              maxLongSide: Int?? = nil, quality: MovieQuality? = nil) -> CGSize {
    let video = options.videoOut != nil
    let standard = options.selection.dimensions(points: points, nativeScale: scale, video: video, quality: .standard)
    return cappedMovieSize(standard: standard, maxLongSide: maxLongSide ?? options.maxLongSide,
                           h264Movie: video && options.selection.codec == "h264",
                           quality: quality ?? options.selection.movieQuality)
}

/// `no-permission` when ScreenCaptureKit says the user declined, else `failed`.
private func captureErrorCode(_ error: Error) -> String {
    let error = error as NSError
    return error.domain == SCStreamErrorDomain && error.code == SCStreamError.userDeclined.rawValue ? "no-permission" : "failed"
}

/// System audio and the microphone on the stream configuration. The caller checked the OS version for the microphone.
func configureAudio(_ configuration: SCStreamConfiguration, _ options: RecordOptions) {
    guard !options.audioSources.isEmpty else { return }
    configuration.sampleRate = 48_000
    configuration.channelCount = 2
    if options.audioSources.contains(.system) {
        configuration.capturesAudio = true
        configuration.excludesCurrentProcessAudio = true
    }
    if options.audioSources.contains(.mic), #available(macOS 15.0, *) {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .denied, .restricted:
            errorExit("microphone access is not granted to the app that started ax-tool (GenesisTools.app when it is the launcher)",
                      code: "no-permission")
        default:
            break
        }
        configuration.captureMicrophone = true
        configuration.microphoneCaptureDeviceID = options.micDevice
    }
}

func addAudioOutputs(_ audio: NativeAudio, to stream: SCStream) throws {
    if audio.sources.contains(.system) {
        try stream.addStreamOutput(audio, type: .audio, sampleHandlerQueue: audio.queue)
    }
    if audio.sources.contains(.mic), #available(macOS 15.0, *) {
        try stream.addStreamOutput(audio, type: .microphone, sampleHandlerQueue: audio.queue)
    }
}

/// Owns the stream of a screen, window or region recording. In screen mode it also moves the stream between
/// displays: `--follow-focus` switches the content filter live, and a stream whose display went away starts again
/// on the display that now holds focus. Everything here runs on the main thread.
@available(macOS 13.0, *)
private final class ScreenStreamHost {
    let options: RecordOptions
    let recorder: NativeRecorder
    let configuration: SCStreamConfiguration
    let indicator: RecordingIndicator
    private(set) var stream: any CaptureFeed
    /// Makes the feed of a restart on another display, or of another frame source (`useFrameSource`).
    private let makeFeed: (SCContentFilter, FrameSource) throws -> any CaptureFeed
    /// The content filter the feed records now: a live switch or a restart replaces it.
    private(set) var filter: SCContentFilter
    /// Where the frames come from now; a rotate can choose again (`useFrameSource`).
    private(set) var frameSource: FrameSource
    private(set) var display: DisplayGeometry
    /// The displays the open piece recorded (the whole run without `--until-stop`).
    private(set) var displaysUsed: [CGDirectDisplayID]
    /// `rotate` (`--until-stop`): closes the open piece and opens the next one in the folder it names.
    var onRotate: ((String) -> Void)?
    /// The recorded display is gone and the recording ends with `display-removed`.
    var displayRemoved = false
    /// Why a restart could not leave the excluded windows out; it ended the recording (`exclusion-unresolved`).
    var exclusionFailure: String?
    /// The reconfiguration callback saw the recorded display leave while following focus.
    var displayLost = false
    /// A `stop` command or the end of stdin: end like SIGINT.
    var stopRequested = false
    private var switching = false
    /// Which live switch may still change the stream and adopt its display (`switchLive`).
    private let switchOwner = LiveSwitchOwner()
    private var failedSwitch: (id: CGDirectDisplayID, at: Date)?
    /// Ticks since the stream reported an error; a removed display can report it before the display list changes.
    private var deadTicks = 0

    /// The stream's sound; the `unmute` of a source an `--until-stop` run lacks adds it (`addSource`).
    private(set) var audio: NativeAudio?
    var cursorTrack: CursorTrackWriter?
    /// Runs on the main thread each time the stream takes another display (a live switch or a restart).
    var onDisplayChange: ((DisplayGeometry) -> Void)?
    /// `set-max-long-side` replaces `--max-long-side`.
    private var maxLongSide: Int?
    /// The size in points the stream records: the display in screen mode, else the window or region.
    private var pointSize: CGSize
    private var micDevice: String?

    init(options: RecordOptions, recorder: NativeRecorder, configuration: SCStreamConfiguration,
         indicator: RecordingIndicator, stream: any CaptureFeed, filter: SCContentFilter, frameSource: FrameSource,
         makeFeed: @escaping (SCContentFilter, FrameSource) throws -> any CaptureFeed, display: DisplayGeometry,
         pointSize: CGSize, audio: NativeAudio?) {
        self.audio = audio
        self.makeFeed = makeFeed
        self.maxLongSide = options.maxLongSide
        self.pointSize = pointSize
        self.micDevice = options.micDevice
        self.options = options
        self.recorder = recorder
        self.configuration = configuration
        self.indicator = indicator
        self.stream = stream
        self.filter = filter
        self.frameSource = frameSource
        self.display = display
        self.displaysUsed = [display.id]
        recorder.focusChanged(to: currentFocusDisplay())
    }

    private var excludedWindowIDs: Set<CGWindowID> { indicator.windowIDs.union(options.selection.excludedWindowIDs) }
    /// Which display `--follow-focus` records: the pointer's or the focused window's, whichever moved last.
    private var followState = FollowState()

    /// One 250 ms check of a screen recording. False ends the recording.
    func tick() -> Bool {
        if displayRemoved || stopRequested {
            return false
        }

        let focused = currentFocusDisplay()
        recorder.focusChanged(to: focused)
        if options.followFocus, #available(macOS 14.0, *) {
            follow(focused: focused)
        }
        guard recorder.failure != nil else {
            deadTicks = 0
            return !displayRemoved
        }

        deadTicks += 1
        if !displayIsActive(display.id) {
            if options.followFocus && (switching || deadTicks < 4) { return true }
            displayRemoved = true
            return false
        }

        // About a second for the display list to catch up with a stream that died with its display.
        return deadTicks < 4
    }

    /// One `--control-stdin` command, on the main thread.
    func handle(_ command: CaptureCommand) {
        switch command {
        case .pause, .resume:
            let paused = command == .pause
            recorder.setPaused(paused)
            audio?.setPaused(paused)
            cursorTrack?.setPaused(paused)
            CaptureEvents.emit(["event": "state", "state": paused ? "paused" : "recording"])
        case .mute(let source), .unmute(let source):
            let muted: Bool
            if case .mute = command { muted = true } else { muted = false }
            if options.untilStop, audio?.sources.contains(source) != true {
                if muted {
                    // Nothing of the source is recorded, which is what the mute asks for.
                    CaptureEvents.emit(["event": "state", "state": recorder.status()["state"] ?? "recording",
                                        "muted": audio?.mutedState ?? [:]])
                } else {
                    addSource(source)
                }
                return
            }
            guard let audio, audio.setMuted(source, muted) else {
                CaptureEvents.error("invalid-argument", "\(source.rawValue) audio is not recorded; start with --audio \(source.rawValue)")
                return
            }
            CaptureEvents.emit(["event": "state", "state": recorder.status()["state"] ?? "recording", "muted": audio.mutedState])
        case .setMic(let deviceId):
            setMic(deviceId)
        case .setFps(let active, let idle):
            _ = recorder.setFrameRates(active: active, idle: idle)
            emitSettings()
        case .setThreshold(let percent):
            recorder.setThreshold(percent)
            emitSettings()
        case .setMaxLongSide(let px):
            setMaxLongSide(px)
        case .stop:
            stopRequested = true
        case .rotate(let outDir):
            guard let onRotate else {
                CaptureEvents.error("invalid-argument", "rotate needs --until-stop")
                return
            }
            onRotate(outDir)
        case .status:
            CaptureEvents.emit(["event": "state"].merging(recorder.status()) { first, _ in first })
        case .switchDisplay(let id):
            guard options.mode == "screen", !options.followFocus else {
                CaptureEvents.error("invalid-argument", "switch needs --mode screen without --follow-focus")
                return
            }
            guard displayIsActive(id) else {
                let known = activeDisplays().map { String($0.id) }.joined(separator: ", ")
                CaptureEvents.error("display-missing", "display \(id) is not connected (connected: \(known))")
                return
            }
            guard id != display.id else { return }
            guard #available(macOS 14.0, *) else {
                CaptureEvents.error("failed", "switching a live stream needs macOS 14 or newer")
                return
            }
            guard !switching else {
                CaptureEvents.error("failed", "a display switch is still in progress; send it again")
                return
            }
            switchLive(to: id)
        }
    }

    func emitSettings() {
        let rates = recorder.rateSettings
        var event: [String: Any] = ["event": "settings", "activeFps": rates.active, "idleFps": rates.idle,
                                    "threshold": rates.threshold, "maxLongSide": maxLongSide ?? NSNull()]
        if let audio {
            event["muted"] = audio.mutedState
            event["micDevice"] = micDevice ?? NSNull()
        }
        CaptureEvents.emit(event)
    }

    /// A rotate opened the next piece: so far it recorded the current display.
    func startPiece() {
        displaysUsed = [display.id]
    }

    /// Moves the recording to frames of `source` on the current filter, at a rotate that chose the frame source again.
    /// The new feed starts before the old one stops, so the recording never goes without frames.
    func useFrameSource(_ source: FrameSource) throws {
        guard source != frameSource, !switching, recorder.failure == nil else { return }
        let next = try makeFeed(filter, source)
        try awaitResult(timeoutSeconds: streamCallBudget) { try await next.startCapture() }
        let previous = stream
        stream = next
        recorder.stream = next
        frameSource = source
        do {
            try awaitResult(timeoutSeconds: streamCallBudget) { try await previous.stopCapture() }
        } catch {
            recorder.warn("the previous frame source did not stop cleanly: \(error.localizedDescription)")
        }
    }

    /// Below the 5 s a supervisor waits for the answer to a command (`SETTINGS_TIMEOUT_MS` in
    /// src/utils/screen-recorder/native.ts).
    static let addSourceBudget: TimeInterval = 4

    /// The `unmute` of a source an `--until-stop` run was started without: the stream starts to deliver it, and the
    /// open piece's track of it begins at its first buffer, so the unmute needs no new capture. The answer is a `state`
    /// event with `muted`, or an `error` event, within `addSourceBudget`.
    private func addSource(_ source: CaptureAudioSource) {
        guard let stream = stream as? SCStream else {
            CaptureEvents.error("unsupported", "sound comes through the stream, and this recording takes screenshots")
            return
        }
        let type: SCStreamOutputType
        if source == .system {
            type = .audio
        } else if #available(macOS 15.0, *) {
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .denied, .restricted:
                CaptureEvents.error("no-permission", "microphone access is not granted to the app that started ax-tool")
                return
            default:
                type = .microphone
            }
        } else {
            CaptureEvents.error("unsupported", "microphone capture needs macOS 15 or newer")
            return
        }
        let created = self.audio == nil
        let audio = self.audio ?? self.recorder.newAudio()
        let micDevice = self.micDevice
        let recorder = self.recorder
        func capture(_ on: Bool) -> SCStreamConfiguration {
            recorder.changeConfiguration { configuration in
                configuration.sampleRate = 48_000
                configuration.channelCount = 2
                if source == .system {
                    configuration.capturesAudio = on
                    configuration.excludesCurrentProcessAudio = true
                } else if #available(macOS 15.0, *) {
                    configuration.captureMicrophone = on
                    configuration.microphoneCaptureDeviceID = micDevice
                }
            }
        }
        func undo() {
            try? stream.removeStreamOutput(audio, type: type)
            audio.remove(source)
            // A second `unmute` can have joined the receiver this one created, so only an unused one goes.
            if audio.sources.isEmpty {
                self.audio = nil
                recorder.audio = nil
            }
        }
        audio.add(source)
        if created {
            self.audio = audio
            recorder.audio = audio
        }
        do {
            try stream.addStreamOutput(audio, type: type, sampleHandlerQueue: audio.queue)
        } catch {
            undo()
            CaptureEvents.error("failed", "the stream refused \(source.rawValue) sound: \(error.localizedDescription)")
            return
        }
        let configuration = capture(true)
        Task { @MainActor in
            await answerStreamChange(
                within: Self.addSourceBudget,
                apply: { try await stream.updateConfiguration(configuration) },
                done: {
                    CaptureEvents.emit(["event": "state", "state": recorder.status()["state"] ?? "recording",
                                        "muted": audio.mutedState])
                },
                refused: { error in
                    undo()
                    // `configuration` is the shared one, so from here it says "off" to every later update too.
                    _ = capture(false)
                    CaptureEvents.error("failed", "the stream refused \(source.rawValue) sound: \(error.localizedDescription)")
                },
                rollBack: { try await stream.updateConfiguration(configuration) })
        }
    }

    private func setMic(_ deviceId: String) {
        let recordsMic = audio?.sources.contains(.mic) == true
        guard recordsMic || options.untilStop else {
            CaptureEvents.error("invalid-argument", "the microphone is not recorded; start with --audio mic")
            return
        }
        guard audioDevices().contains(where: { $0.uid == deviceId && $0.inputChannels > 0 }) else {
            CaptureEvents.error("device-missing", "no input device \(deviceId); run `ax-tool audio-devices`")
            return
        }
        guard recordsMic, let audio else {
            // An --until-stop run without the microphone opens this one at the unmute that adds it (`addSource`).
            micDevice = deviceId
            emitSettings()
            return
        }
        guard #available(macOS 15.0, *) else {
            CaptureEvents.error("unsupported", "microphone capture needs macOS 15 or newer")
            return
        }
        let stream = self.stream
        // A refused update restores the shared configuration, so the next update does not carry the rejected device.
        Task { @MainActor in
            let configuration = recorder.changeConfiguration { _ in }
            let previous = configuration.microphoneCaptureDeviceID
            do {
                try await updateCaptureConfiguration(from: previous, to: deviceId, set: { value in
                    _ = self.recorder.changeConfiguration { $0.microphoneCaptureDeviceID = value }
                }, apply: {
                    try await answer(within: Self.addSourceBudget) { try await stream.updateConfiguration(configuration) }
                })
                self.micDevice = deviceId
                audio.queue.async { audio.levels?.micID = deviceId }
                self.emitSettings()
            } catch {
                CaptureEvents.error("failed", "the stream refused the microphone \(deviceId): \(error.localizedDescription)")
                // A stalled update can still apply, so the restored device is submitted after it.
                _ = try? await answer(within: streamCallBudget) { try await stream.updateConfiguration(configuration) }
            }
        }
    }

    private func setMaxLongSide(_ px: Int?) {
        guard options.videoOut == nil else {
            CaptureEvents.error("unsupported", "a movie keeps one size; set-max-long-side works only without --video-out")
            return
        }
        let size = recordOutputSize(options, points: pointSize, scale: display.scale, maxLongSide: px)
        let stream = self.stream
        // The reported size and the resize marker change only after the stream took the new size.
        Task { @MainActor in
            let configuration = recorder.changeConfiguration { _ in }
            let previous = (configuration.width, configuration.height)
            do {
                try await updateCaptureConfiguration(from: previous, to: (Int(size.width), Int(size.height)), set: { value in
                    _ = self.recorder.changeConfiguration { $0.width = value.0; $0.height = value.1 }
                }, apply: { try await stream.updateConfiguration(configuration) })
                self.maxLongSide = px
                self.recorder.noteResize()
                self.emitSettings()
            } catch {
                CaptureEvents.error("failed", "the stream refused the new size: \(error.localizedDescription)")
            }
        }
    }

    /// Reads one command per stdin line on a background thread; the end of stdin stops the recording.
    func startControlChannel() {
        Thread.detachNewThread { [self] in
            while let line = readLine(strippingNewline: true) {
                guard let parsed = parseCaptureCommand(line) else { continue }
                DispatchQueue.main.async { [self] in
                    switch parsed {
                    case .success(let command):
                        handle(command)
                    case .failure(let error):
                        CaptureEvents.error("invalid-argument", error.message)
                    }
                }
            }
            DispatchQueue.main.async { [self] in
                stopRequested = true
            }
        }
    }

    @available(macOS 14.0, *)
    private func follow(focused: CGDirectDisplayID?) {
        guard !switching else { return }
        let displays = activeDisplays().map { DisplayFrame(id: $0.id, bounds: $0.bounds) }
        let pointer = displayUnder(CGEvent(source: nil)?.location, displays: displays)
        guard let target = followState.next(pointer: pointer, focus: focused) else { return }
        let lost = displayLost || !displayIsActive(display.id)
        if recorder.failure != nil {
            if lost {
                restart(on: target)
            }
            return
        }

        guard !lost, target != display.id else { return }
        if let failedSwitch, failedSwitch.id == target, Date().timeIntervalSince(failedSwitch.at) < 5 {
            return
        }

        switchLive(to: target)
    }

    private func adopt(_ geometry: DisplayGeometry) {
        display = geometry
        pointSize = geometry.bounds.size
        displayLost = false
        if !displaysUsed.contains(geometry.id) {
            displaysUsed.append(geometry.id)
        }
        indicator.update([geometry.bounds])
        onDisplayChange?(geometry)
    }

    private func outputSize(for geometry: DisplayGeometry) -> CGSize? {
        // A movie keeps one size from start to end; the stream letterboxes another display into it.
        options.videoOut == nil
            ? recordOutputSize(options, points: geometry.bounds.size, scale: geometry.scale, maxLongSide: maxLongSide) : nil
    }

    /// How long a live display switch may take: one `streamCallBudget` for the listing (`listedContent`: the first
    /// answer, then 1 s for the windows) and one for the two stream updates. Past it the switch has failed and the
    /// recorder keeps its display.
    static let liveSwitchDeadline: TimeInterval = 2 * streamCallBudget

    @available(macOS 14.0, *)
    private func switchLive(to target: CGDirectDisplayID) {
        let name = recordingDisplayName(target)
        switching = true
        let owner = switchOwner
        let token = owner.begin()
        let geometry = displayGeometry(target)
        let size = outputSize(for: geometry)
        let previousDisplay = display
        let previousSize = outputSize(for: display)
        let excluded = excludedWindowIDs
        let requested = options.selection.excludedWindowIDs
        let stream = self.stream
        let recorder = self.recorder
        // ScreenCaptureKit's calls are XPC and can stall. Past the deadline the switch has failed and is reported, but
        // the stream stays quarantined (`switching` and the frame hold stay): an update already submitted can still
        // apply, so no newer switch may start and no frame may pass until the task below has settled and undone it.
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.liveSwitchDeadline) { [self] in
            guard owner.end(token) else { return }
            let reason = "could not switch the recording to display \(target): screen capture did not finish within \(Int(Self.liveSwitchDeadline)) s"
            recorder.warn(reason)
            CaptureEvents.error("failed", reason)
            failedSwitch = (target, Date())
        }
        Task {
            var sizeChanged = false
            var filterChanged = false
            var restoreFilter: SCContentFilter?
            do {
                // Keep the current display filter if the requested exclusions cannot be resolved.
                let content = try await listedContent(requested)
                guard owner.owns(token) else { throw LiveSwitchExpired() }
                guard let scDisplay = content.displays.first(where: { $0.displayID == target }) else {
                    throw NSError(domain: "ax-tool", code: 2, userInfo: [NSLocalizedDescriptionKey: "display \(target) is not shareable"])
                }
                let overlays = overlayExclusions(in: content, keep: options.keepOverlays)
                let windows = content.windows.filter { excluded.contains($0.windowID) || overlays.contains($0.windowID) }
                let filter = SCContentFilter(display: scDisplay, excludingWindows: windows)
                restoreFilter = content.displays.first(where: { $0.displayID == previousDisplay.id })
                    .map { SCContentFilter(display: $0, excludingWindows: windows) }
                if let size {
                    sizeChanged = true
                    try await stream.updateConfiguration(recorder.setOutputSize(width: Int(size.width), height: Int(size.height), for: target))
                    guard owner.owns(token) else { throw LiveSwitchExpired() }
                }
                // No frame counts while the filter changes, also when both displays give one size: the size alone
                // cannot say which display a frame shows (`displayChanged` ends the hold).
                recorder.holdFrames(for: target)
                try await stream.updateContentFilter(filter)
                filterChanged = true
                guard owner.end(token) else { throw LiveSwitchExpired() }
                recorder.displayChanged(to: target, name: name)
                DispatchQueue.main.async {
                    self.filter = filter
                    self.adopt(geometry)
                    self.switching = false
                }
            } catch {
                // False when the deadline already failed this switch.
                let failsHere = owner.end(token)
                // Undo what this switch changed, unless a newer switch began: that one sets its own size and filter.
                if failsHere || owner.isLatest(token) {
                    /// One undo step, bounded like every stream call; a step that fails or stalls is only warned about.
                    func restore(_ what: String, _ step: @escaping () async throws -> Void) async {
                        do {
                            try await answer(within: streamCallBudget, step)
                        } catch {
                            recorder.warn("could not \(what): \(error.localizedDescription)")
                        }
                    }
                    if filterChanged, let restoreFilter {
                        await restore("put the recording back on display \(previousDisplay.id)") {
                            try await stream.updateContentFilter(restoreFilter)
                        }
                    }
                    if sizeChanged, let previousSize {
                        let configuration = recorder.setOutputSize(width: Int(previousSize.width), height: Int(previousSize.height), for: previousDisplay.id)
                        await restore("restore the recording size") { try await stream.updateConfiguration(configuration) }
                    }
                    recorder.cancelPendingDisplay()
                }
                if failsHere {
                    recorder.warn("could not switch the recording to display \(target): \(error.localizedDescription)")
                    CaptureEvents.error("failed", "could not switch the recording to display \(target): \(error.localizedDescription)")
                }
                // The deadline already reported an expired switch; either way the stream is free only now, after the undo.
                DispatchQueue.main.async {
                    if failsHere {
                        self.failedSwitch = (target, Date())
                    }
                    self.switching = false
                }
            }
        }
    }

    /// A new stream on `target`, after the recorded display went away and took the stream with it.
    private func restart(on target: CGDirectDisplayID) {
        let geometry = displayGeometry(target)
        do {
            // The old stream is gone with its display: a new one that cannot leave the window out ends the recording.
            let requested = options.selection.excludedWindowIDs
            let content = try awaitResult(timeoutSeconds: 10) { try await listedContent(requested) }
            guard let scDisplay = content.displays.first(where: { $0.displayID == target }) else { return }
            indicator.update([geometry.bounds])
            let excluded = excludedWindowIDs.union(overlayExclusions(in: content, keep: options.keepOverlays))
            let filter = SCContentFilter(display: scDisplay, excludingWindows: content.windows.filter { excluded.contains($0.windowID) })
            if let size = outputSize(for: geometry) {
                _ = recorder.setOutputSize(width: Int(size.width), height: Int(size.height), for: target)
            }
            let next = try makeFeed(filter, frameSource)
            try awaitResult { try await next.startCapture() }
            stream = next
            self.filter = filter
            recorder.stream = next
            recorder.clearFailure()
            recorder.displayChanged(to: target, name: recordingDisplayName(target))
            adopt(geometry)
            deadTicks = 0
        } catch {
            let reason = "could not restart the recording on display \(target): \(error.localizedDescription)"
            recorder.warn(reason)
            CaptureEvents.error("failed", reason)
            if error is UnresolvedExclusions {
                // Not a plain lost display: the result names it, so the session pauses with the reason.
                exclusionFailure = reason
            }
            displayRemoved = true
        }
    }
}

/// A live display switch that passed `liveSwitchDeadline`: its deadline already reported it, so it only undoes what it
/// changed on the stream.
private struct LiveSwitchExpired: LocalizedError {
    var errorDescription: String? { "the display switch passed its deadline" }
}

/// Runs one async throwing call to completion from a plain command-line entry point.
/// Blocks the main thread on an async operation, for at most `timeoutSeconds`.
///
/// The wait is a kernel sleep, so it costs nothing while it waits; the point of the deadline is
/// that ScreenCaptureKit's start and stop are XPC calls, and an XPC call that never answers used to
/// hold this process forever. The caller's own grace kill exists too, but a timeout here reports a
/// real error to the user instead of a silent kill.
/// The shareable content once the window server lists `windowIDs` (the recording border's panels, and the windows the
/// movie leaves out). A panel ordered in a moment ago is not listed until its change is committed, and no run loop had
/// turned yet: the filter left it in, and its rounded corners were in every movie (review 2026-11-06: about 30 red
/// pixels in each corner). Commits the panels, then asks again for at most `timeout` seconds; past it, the last answer
/// stands. Each retry has only the time left, and a retry that fails or stalls keeps the last answer too (`pollListing`).
func shareableContent(listing windowIDs: Set<CGWindowID>, timeout: TimeInterval = 1) throws -> SCShareableContent {
    CATransaction.flush()
    let polled = try pollListing(
        timeout: timeout,
        wait: { RunLoop.current.run(until: Date().addingTimeInterval($0)) },
        fetch: { remaining in
            try awaitResult(timeoutSeconds: remaining ?? 30) {
                try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
            }
        },
        isListed: { content in windowIDs.isSubset(of: Set(content.windows.map(\.windowID))) }
    )
    switch polled.end {
    case .listed:
        break
    case .deadline:
        let missing = windowIDs.subtracting(Set(polled.value.windows.map(\.windowID))).sorted().map(String.init).joined(separator: ",")
        FileHandle.standardError.write(Data("ax-tool: windows \(missing) are not listed yet; the movie may show them (the recording border, a window it leaves out)\n".utf8))
    case .retryFailed(let reason):
        FileHandle.standardError.write(Data("ax-tool: listing the windows again failed (\(reason)); the movie may show the recording border or a window it leaves out\n".utf8))
    }
    return polled.value
}

/// The windows of screen dimmers in `content` (`DimmingOverlayRule`), which a display filter leaves out unless the
/// recording keeps them (`--keep-overlays`). Each found window is logged once per filter, so a movie that lost a
/// window someone wanted can be traced.
func overlayExclusions(in content: SCShareableContent, keep: Bool) -> Set<CGWindowID> {
    guard !keep else { return [] }
    let facts = content.windows.map { window in
        let pid = window.owningApplication?.processID
        let policy = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.activationPolicy }
        return OverlayWindowFacts(windowID: window.windowID, ownerBundleID: window.owningApplication?.bundleIdentifier,
                                  layer: window.windowLayer, frame: window.frame,
                                  ownerIsAgent: policy != nil && policy != .regular)
    }
    let found = DimmingOverlayRule.overlayIDs(facts, displays: content.displays.map(\.frame))
    if !found.isEmpty {
        let owners = Set(content.windows.filter { found.contains($0.windowID) }
            .map { $0.owningApplication?.bundleIdentifier ?? "unknown" }).sorted().joined(separator: ",")
        FileHandle.standardError.write(Data("ax-tool: leaving out \(found.count) dimming overlay window(s) of \(owners); --keep-overlays keeps them\n".utf8))
    }
    return found
}

/// Throws when a window the caller asked the movie to leave out still exists but `content` does not list it: a display
/// filter built from `content` could not leave it out, so the movie would show it. Every display filter of a recording
/// (the start, a display switch, a restart) checks this; the recording border's panels stay best effort.
func requireExclusionsListed(_ requested: Set<CGWindowID>, in content: SCShareableContent) throws {
    let unresolved = unlistedExclusions(requested, in: content)
    guard unresolved.isEmpty else { throw UnresolvedExclusions(ids: unresolved) }
}

private func unlistedExclusions(_ requested: Set<CGWindowID>, in content: SCShareableContent) -> [CGWindowID] {
    unresolvedExclusions(requested: requested, listed: Set(content.windows.map(\.windowID)), exists: windowExists)
}

/// The shareable content of a display switch or a restart once it lists every window in `requested`, asking again
/// for at most `timeout` seconds (`awaitExclusionsListed`). Off-screen windows are listed too: a minimized window
/// the movie leaves out must be in the filter when it comes back. Throws `UnresolvedExclusions` past the deadline, and
/// `ListingTimedOut` when the first listing takes longer than `firstAnswer` (inside `liveSwitchDeadline` and the 10 s
/// restart wait, so a listing that stalls ends with a reason instead of holding the recording).
func listedContent(_ requested: Set<CGWindowID>, timeout: TimeInterval = 1, firstAnswer: TimeInterval = streamCallBudget) async throws
    -> SCShareableContent {
    try await awaitExclusionsListed(
        timeout: timeout,
        firstAnswer: firstAnswer,
        sleep: { try await Task.sleep(nanoseconds: UInt64($0 * 1_000_000_000)) },
        fetch: { try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) },
        unresolved: { unlistedExclusions(requested, in: $0) }
    )
}

/// Whether the window server still has the window, on screen or not. `.optionAll` lists off-screen windows too; Apple
/// documents `.optionIncludingWindow` as meaningful only beside an above or below option. A list the window server
/// does not give counts as "exists", so an exclusion check fails closed.
func windowExists(_ id: CGWindowID) -> Bool {
    guard let info = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[CFString: Any]] else { return true }
    return info.contains { ($0[kCGWindowNumber] as? CGWindowID) == id }
}

/// A stream change that a supervisor waits for. The refusal is reported within `budget`, before the stream is put
/// back, because putting it back can stall as long again and the supervisor gives up on a late answer.
@MainActor
func answerStreamChange(within budget: TimeInterval, apply: @escaping () async throws -> Void, done: () -> Void,
                        refused: (Error) -> Void, rollBack: @escaping () async throws -> Void) async {
    do {
        try await answer(within: budget, apply)
        done()
    } catch {
        refused(error)
        _ = try? await answer(within: streamCallBudget, rollBack)
    }
}

func awaitResult<T>(timeoutSeconds: Double = 30, _ operation: @escaping () async throws -> T) throws -> T {
    let done = DispatchSemaphore(value: 0)
    var outcome: Result<T, Error>?
    let task = Task {
        do {
            outcome = .success(try await operation())
        } catch {
            outcome = .failure(error)
        }
        done.signal()
    }
    if done.wait(timeout: .now() + timeoutSeconds) == .timedOut {
        task.cancel()
        throw NSError(
            domain: "ax-tool",
            code: 75,
            userInfo: [NSLocalizedDescriptionKey: "screen capture did not answer within \(Int(timeoutSeconds))s"]
        )
    }
    return try outcome!.get()
}

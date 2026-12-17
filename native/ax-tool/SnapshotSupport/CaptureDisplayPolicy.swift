import CoreGraphics
import Foundation

/// What a screen recording does when the display configuration changes under it.
public enum DisplayChangeAction: Equatable {
    case ignore
    /// `--follow-focus`: record the display that now holds focus.
    case switchToFocus
    /// The recorded display is gone: stop and print every frame kept so far.
    case end
}

/// The decision for one `CGDisplayRegisterReconfigurationCallback` call. Only the removal (or disabling, as when it
/// joins a mirror set) of the display being recorded matters; the `beginConfiguration` pass carries no outcome yet.
public func displayChangeAction(changed: CGDirectDisplayID, flags: CGDisplayChangeSummaryFlags,
                                recorded: CGDirectDisplayID, followFocus: Bool) -> DisplayChangeAction {
    guard changed == recorded, !flags.contains(.beginConfigurationFlag),
          flags.contains(.removeFlag) || flags.contains(.disabledFlag) else {
        return .ignore
    }

    return followFocus ? .switchToFocus : .end
}

/// Why a recording ended before its duration, as `endedEarly` names it.
public enum CaptureEarlyEnd: String {
    /// A restart on another display could not leave out the windows the movie must leave out, so the run ended.
    case exclusionUnresolved = "exclusion-unresolved"
    case displayRemoved = "display-removed"
    case streamError = "stream-error"
    case stopped
}

/// A missing display explains a stream error, so it wins; a stream error wins over a stop request that came after it.
/// An exclusion that ended a restart wins over all of them: it says why the display could not be replaced.
public func captureEarlyEnd(
    cancelled: Bool, displayRemoved: Bool, streamFailed: Bool, exclusionUnresolved: Bool = false
) -> CaptureEarlyEnd? {
    if exclusionUnresolved {
        return .exclusionUnresolved
    }

    if displayRemoved {
        return .displayRemoved
    }

    if streamFailed {
        return .streamError
    }

    return cancelled ? .stopped : nil
}

public struct DisplayFrame: Equatable {
    public let id: CGDirectDisplayID
    public let bounds: CGRect

    public init(id: CGDirectDisplayID, bounds: CGRect) {
        self.id = id
        self.bounds = bounds
    }
}

/// The display `--follow-focus` records: the one holding most of the focused window, else the one under the mouse,
/// else the first display. All rectangles and points are global CoreGraphics coordinates.
public func focusDisplay(window: CGRect?, mouse: CGPoint?, displays: [DisplayFrame]) -> CGDirectDisplayID? {
    if let window, !window.isEmpty {
        let best = displays
            .map { display -> (id: CGDirectDisplayID, area: CGFloat) in
                let overlap = display.bounds.intersection(window)
                return (display.id, overlap.isNull ? 0 : overlap.width * overlap.height)
            }
            .max { $0.area < $1.area }
        if let best, best.area > 0 {
            return best.id
        }
    }

    if let mouse, let under = displays.first(where: { $0.bounds.contains(mouse) }) {
        return under.id
    }

    return displays.first?.id
}

/// `--follow-focus` across moves: the display the pointer is on and the display of the focused window, each read every
/// tick. The one that moved last wins, so the recording jumps to a screen when the pointer goes there or when a window
/// on it takes the focus (⌘Tab, a click), and stays put while neither moves. A new display must still be asked for
/// `holdTicks` ticks after the tick that first asked for it before the take switches, so a pointer that only crosses a display on its way to
/// another one leaves the take where it was.
public struct FollowState: Equatable {
    private enum Mover: Equatable { case pointer, focus }

    public private(set) var pointer: CGDirectDisplayID?
    public private(set) var focus: CGDirectDisplayID?
    public private(set) var chosen: CGDirectDisplayID?
    /// The display the last move asks for while it waits out the hold, and how many ticks passed since it first asked.
    public private(set) var candidate: CGDirectDisplayID?
    private var candidateTicks = 0
    private var mover: Mover?
    /// Ticks a new display must hold after its first ask. 2 is half a second at the recorder's 250 ms tick; 0 switches
    /// at once.
    public let holdTicks: Int

    public init(holdTicks: Int = 2) {
        self.holdTicks = max(0, holdTicks)
    }

    /// The display to record after this tick's reads; the first tick takes the pointer's display, else the focus's.
    public mutating func next(pointer newPointer: CGDirectDisplayID?, focus newFocus: CGDirectDisplayID?) -> CGDirectDisplayID? {
        defer {
            pointer = newPointer
            focus = newFocus
        }

        if chosen == nil {
            chosen = newPointer ?? newFocus
            return chosen
        }
        if let newPointer, newPointer != pointer {
            mover = .pointer
        } else if let newFocus, newFocus != focus {
            mover = .focus
        }

        let wanted = mover == .pointer ? newPointer : mover == .focus ? newFocus : nil
        guard let wanted, wanted != chosen else {
            candidate = nil
            candidateTicks = 0
            return chosen
        }

        if wanted == candidate {
            candidateTicks += 1
        } else {
            candidate = wanted
            candidateTicks = 0
        }
        if candidateTicks >= holdTicks {
            chosen = wanted
            candidate = nil
            candidateTicks = 0
        }
        return chosen
    }
}

/// The display a point is on, or nil when it is on none (global CoreGraphics coordinates).
public func displayUnder(_ point: CGPoint?, displays: [DisplayFrame]) -> CGDirectDisplayID? {
    guard let point else { return nil }
    return displays.first(where: { $0.bounds.contains(point) })?.id
}

/// The rectangle a screen recording's cursor track is relative to, in global points: the recorded display widened to
/// the movie's shape and centred on it. A movie keeps one size from start to end, and the stream letterboxes a display
/// of another shape into it (`preservesAspectRatio`), so the bars belong to the rectangle too and a row's 0...1 lands
/// on the movie pixel that shows the pointer. Without a fixed movie size (`movie` nil: frames take each display's own
/// size) it is the display itself.
public func cursorTrackRect(display: CGRect, movie: CGSize?) -> CGRect {
    guard let movie, movie.width > 0, movie.height > 0, display.width > 0, display.height > 0 else { return display }
    let aspect = movie.width / movie.height
    if display.width / display.height > aspect {
        let height = display.width / aspect
        return CGRect(x: display.minX, y: display.midY - height / 2, width: display.width, height: height)
    }

    let width = display.height * aspect
    return CGRect(x: display.midX - width / 2, y: display.minY, width: width, height: display.height)
}

/// The picture's rectangle in global points, with the visible regions that can receive recorded clicks.
/// The rectangle includes letterboxing; click regions exclude other windows and gaps between selected windows.
public struct CursorTrackGeometry {
    public let rect: CGRect
    public let clickRegions: [CGRect]

    public init(rect: CGRect, clickRegions: [CGRect]) {
        self.rect = rect
        self.clickRegions = clickRegions
    }

    /// Click regions cut to `canvas`, the part of the screen the movie holds. A window that reaches past a display
    /// canvas is clipped out of the picture, so a click there lands on nothing the recording shows.
    public init(rect: CGRect, clickRegions: [CGRect], canvas: CGRect) {
        self.init(rect: rect, clickRegions: clickRegions.map { $0.intersection(canvas) }.filter { !$0.isNull && !$0.isEmpty })
    }

    public func normalized(_ point: CGPoint) -> CGPoint? {
        guard rect.width > 0, rect.height > 0 else { return nil }
        return CGPoint(x: (point.x - rect.minX) / rect.width, y: (point.y - rect.minY) / rect.height)
    }

    public func acceptsClick(at point: CGPoint) -> Bool {
        clickRegions.contains { $0.contains(point) }
    }
}

/// Scales `size` down so its longer side is at most `maxLongSide` pixels, keeping the aspect ratio; `even` rounds both
/// sides down to even numbers, as H.264 needs.
public func capLongSide(_ size: CGSize, maxLongSide: Int?, even: Bool) -> CGSize {
    var width = size.width
    var height = size.height
    if let maxLongSide, maxLongSide > 0, max(width, height) > CGFloat(maxLongSide) {
        let scale = CGFloat(maxLongSide) / max(width, height)
        width = max(2, (width * scale).rounded(.down))
        height = max(2, (height * scale).rounded(.down))
    }

    guard even else { return CGSize(width: width, height: height) }

    return CGSize(width: CGFloat(Int(width) & ~1), height: CGFloat(Int(height) & ~1))
}

/// The recorded size from Standard's size: capped by `--max-long-side` first, then sized by the movie preset, so Small
/// is always half of the capped Standard size. Halving first left Small at Standard's pixels whenever the cap was at
/// most half the source, with half of Standard's bit rate. `h264Movie` false (frames, ProRes) only caps.
public func cappedMovieSize(standard: CGSize, maxLongSide: Int?, h264Movie: Bool, quality: MovieQuality) -> CGSize {
    let capped = capLongSide(standard, maxLongSide: maxLongSide, even: h264Movie)
    return h264Movie ? quality.movieSize(capped) : capped
}

/// `--max-mb` as bytes.
public func maxBytes(megabytes: Double?) -> Int? {
    guard let megabytes, megabytes > 0 else { return nil }

    return Int((megabytes * 1_048_576).rounded())
}

/// Backing pixels per point of a display, 1 when the width is unknown.
public func displayScale(pixelWidth: CGFloat, pointWidth: CGFloat) -> CGFloat {
    guard pixelWidth > 0, pointWidth > 0 else { return 1 }

    return pixelWidth / pointWidth
}

/// One `--control-stdin` command line.
public enum CaptureCommand: Equatable {
    case switchDisplay(CGDirectDisplayID)
    case pause
    case resume
    case stop
    case status
    case mute(CaptureAudioSource)
    case unmute(CaptureAudioSource)
    case setMic(String)
    case setFps(active: Double?, idle: Double?)
    case setThreshold(Double)
    /// nil removes the cap.
    case setMaxLongSide(Int?)
    /// `--until-stop`: close the open piece and go on with the same stream in this folder.
    case rotate(outDir: String)
}

public struct CaptureCommandError: Error, Equatable {
    public let message: String
}

private func number(_ value: Any?) -> Double? {
    guard let raw = value as? NSNumber, CFGetTypeID(raw) != CFBooleanGetTypeID() else { return nil }
    let double = raw.doubleValue
    return double.isFinite ? double : nil
}

/// Parses one command line. A blank line is nil. Ranges match the flags: active fps 0.5–120, idle fps 0.1–5,
/// threshold 0–100, max long side 16–16384 (0 or null removes it).
public func parseCaptureCommand(_ line: String) -> Result<CaptureCommand, CaptureCommandError>? {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    guard let data = trimmed.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = object["cmd"] as? String else {
        return .failure(CaptureCommandError(message: "a command is one JSON object with a \"cmd\" string"))
    }
    func fail(_ message: String) -> Result<CaptureCommand, CaptureCommandError> {
        .failure(CaptureCommandError(message: message))
    }

    switch cmd {
    case "switch":
        guard let id = number(object["displayId"]), id == id.rounded(), id > 0, id <= Double(UInt32.max) else {
            return fail("switch needs a positive integer displayId")
        }
        return .success(.switchDisplay(CGDirectDisplayID(id)))
    case "pause":
        return .success(.pause)
    case "resume":
        return .success(.resume)
    case "stop":
        return .success(.stop)
    case "status":
        return .success(.status)
    case "mute", "unmute":
        guard let raw = object["source"] as? String, let source = CaptureAudioSource(rawValue: raw) else {
            return fail("\(cmd) needs source \"mic\" or \"system\"")
        }
        return .success(cmd == "mute" ? .mute(source) : .unmute(source))
    case "set-mic":
        guard let id = object["deviceId"] as? String, !id.isEmpty else {
            return fail("set-mic needs a deviceId string from `ax-tool audio-devices`")
        }
        return .success(.setMic(id))
    case "set-fps":
        let active = number(object["active"])
        let idle = number(object["idle"])
        guard active != nil || idle != nil else { return fail("set-fps needs active and/or idle") }
        if let active, !(0.5...120).contains(active) { return fail("set-fps active must be between 0.5 and 120") }
        if let idle, !(0.1...5).contains(idle) { return fail("set-fps idle must be between 0.1 and 5") }
        return .success(.setFps(active: active, idle: idle))
    case "set-threshold":
        guard let percent = number(object["percent"]), (0...100).contains(percent) else {
            return fail("set-threshold needs percent between 0 and 100")
        }
        return .success(.setThreshold(percent))
    case "set-max-long-side":
        if object["px"] is NSNull {
            return .success(.setMaxLongSide(nil))
        }
        guard let px = number(object["px"]), px == px.rounded(), px == 0 || (16...16384).contains(px) else {
            return fail("set-max-long-side needs integer px between 16 and 16384, or 0 to remove the cap")
        }
        return .success(.setMaxLongSide(px == 0 ? nil : Int(px)))
    case "rotate":
        guard let out = object["out"] as? String, out.hasPrefix("/") else {
            return fail("rotate needs \"out\", the absolute folder of the next piece")
        }
        return .success(.rotate(outDir: out))
    default:
        return fail("unknown cmd \"\(cmd)\"; use switch, pause, resume, stop, status, mute, unmute, set-mic, set-fps, set-threshold, set-max-long-side or rotate")
    }
}

/// Why `--until-stop` cannot run with these flags, or nil when it can. The run ends only on a `stop` command, so it
/// needs the control channel. A rotate cuts a display recording into folders of frames and sound files, while a movie
/// (`--video-out`) and a cursor track (`--cursor-track`) are one file each for the whole run.
public func untilStopRefusal(controlStdin: Bool, mode: String, movie: Bool, cursorTrack: Bool) -> String? {
    if !controlStdin {
        return "--until-stop needs --control-stdin: the recording ends only on {\"cmd\":\"stop\"}"
    }
    if mode != "screen" {
        return "--until-stop records a display (--mode screen), not \(mode) mode"
    }
    if movie {
        return "--until-stop writes pieces of frames; a movie (--video-out) is one file, so pass only one of them"
    }
    if cursorTrack {
        return "--until-stop writes pieces of frames; a cursor track (--cursor-track) is one file, so pass only one of them"
    }
    return nil
}

/// An audio source `--audio` records.
public enum CaptureAudioSource: String, CaseIterable {
    case system
    case mic
}

/// `--audio system,mic`: one or both, no repeats.
public func parseAudioSources(_ raw: String) -> Result<[CaptureAudioSource], CaptureCommandError> {
    let parts = raw.split(separator: ",", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    var sources: [CaptureAudioSource] = []
    for part in parts {
        guard let source = CaptureAudioSource(rawValue: part) else {
            return .failure(CaptureCommandError(message: "--audio takes system, mic or system,mic"))
        }
        if !sources.contains(source) {
            sources.append(source)
        }
    }
    return .success(sources)
}

/// The timeline of samples accepted by an audio file writer, excluding pauses and dropped buffers.
public struct AudioFileTimeline {
    public private(set) var seconds: Double = 0
    private var spans: [(start: Double, end: Double)] = []
    private var wasMuted = false

    public init() {}

    public mutating func append(sampleCount: Int, sampleRate: Double, muted: Bool) {
        guard sampleCount > 0, sampleRate.isFinite, sampleRate > 0 else { return }
        let end = seconds + Double(sampleCount) / sampleRate
        if muted {
            if wasMuted, !spans.isEmpty {
                spans[spans.count - 1].end = end
            } else {
                spans.append((seconds, end))
            }
        }
        wasMuted = muted
        seconds = end
    }

    public var durationMs: Int { Int((seconds * 1000).rounded()) }
    public var mutedSpans: [[Int]] {
        spans.map { [Int(($0.start * 1000).rounded()), Int(($0.end * 1000).rounded())] }
    }
}

/// The largest absolute sample of float PCM.
public func peakAmplitude(float32 samples: UnsafeBufferPointer<Float>) -> Float {
    var peak: Float = 0
    for sample in samples where sample.isFinite {
        peak = max(peak, abs(sample))
    }
    return peak
}

/// The largest absolute sample of 16-bit PCM, as a fraction of full scale.
public func peakAmplitude(int16 samples: UnsafeBufferPointer<Int16>) -> Float {
    var peak: Int32 = 0
    for sample in samples {
        peak = max(peak, abs(Int32(sample)))
    }
    return Float(peak) / 32768
}

/// A peak in dBFS, rounded to 0.1 dB; nil for digital silence.
public func peakDbfs(_ peak: Float) -> Double? {
    guard peak > 0 else { return nil }

    return (20 * log10(Double(peak)) * 10).rounded() / 10
}

/// Keeps independent capture failures visible while it drops repeats of one failure category.
public func appendCaptureFailure(_ message: String, category: String, to failures: inout [String]) {
    if !failures.contains(where: { $0.hasPrefix(category) }) {
        failures.append(message)
    }
}

/// Sets a shared configuration value for an asynchronous platform update, and restores the old value when the update fails.
@MainActor
public func updateCaptureConfiguration<Value>(from previous: Value, to next: Value,
                                               set: (Value) -> Void, apply: () async throws -> Void) async throws {
    set(next)
    do {
        try await apply()
    } catch {
        set(previous)
        throw error
    }
}

/// The display that holds a recorded area: the one whose bounds contain all of it, with `slack` points for the capture
/// picker's rounding. Nil when the area crosses a display edge or meets none, since a recording records one display.
public func regionDisplay(_ region: CGRect, displays: [DisplayFrame], slack: CGFloat = 1) -> CGDirectDisplayID? {
    displays.first { $0.bounds.insetBy(dx: -slack, dy: -slack).contains(region) }?.id
}

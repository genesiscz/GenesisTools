import SwiftUI

/// Playing, stepping and seeking, and how close the timeline looks.
extension EditorModel {
    /// The player's time, 30 times a second while it plays. Each write of `clock.outUs` runs a SwiftUI update and a
    /// layout of the whole window, so a playing tick writes only when the screen would
    /// show it: the clock's tenth of a second, or the playhead a point further at the timeline's scale. A fitted 37-minute
    /// meeting moves its playhead a point every 1.7 s, so 2 ticks in 3 drew nothing. A pause, a seek and a stopped
    /// player always write the exact time.
    func playbackTick(outUs: Int64, playing: Bool) {
        let scale = pointsPerSecond > 0 ? pointsPerSecond : fittedPointsPerSecond
        if !playing || isPlaying != playing || Self.tickShows(from: clock.outUs, to: outUs, pointsPerSecond: scale) {
            clock.outUs = outUs
        }
        isPlaying = playing
    }

    func followPlayer() {
        let plays = player.rate != 0
        if isPlaying != plays { isPlaying = plays }
    }

    /// True when the clock label (tenths of a second, rounded down) or the playhead (a point at `pointsPerSecond`) moves.
    nonisolated static func tickShows(from old: Int64, to new: Int64, pointsPerSecond: Double) -> Bool {
        if max(0, old) / 100_000 != max(0, new) / 100_000 { return true }
        return abs(Double(new - old)) / 1_000_000 * pointsPerSecond >= 1
    }

    func togglePlay() {
        HubMainBusy.measure("recorder.play.toggle")
        if player.rate != 0 {
            player.pause()
            logPlayback()
        } else {
            if clock.outUs >= durationUs - 20_000 { seek(0) }
            playStart = (Date(), clock.outUs, zoom.framesDrawn)
            player.play()
        }
        isPlaying = player.rate != 0
    }

    /// J, K and L, as in every editor: L plays and each press doubles the speed (up to 4×), K pauses, J plays backwards
    /// when the movie can (each press doubles too) and otherwise steps back a second.
    func shuttle(_ key: Character) {
        switch key {
        case "k":
            if player.rate != 0 { togglePlay() }
        case "l":
            if player.rate <= 0 {
                if player.rate < 0 { player.pause() }
                togglePlay()
            } else {
                player.rate = min(4, player.rate * 2)
            }
        case "j":
            if player.currentItem?.canPlayReverse == true {
                player.rate = player.rate < 0 ? max(-4, player.rate * 2) : -1
            } else {
                player.pause()
                seek(max(0, clock.outUs - 1_000_000))
            }
        default:
            return
        }
        isPlaying = player.rate != 0
    }

    /// How smooth the run that just paused played: the frames the renderer drew against the frames its stretch of
    /// the edit holds at the composition's rate, and how far the playhead ran against the wall clock. A composition
    /// item has no access log, so the counts are the renderer's own. Read with
    /// `rg recorder.editor.playback ~/.genesis-tools/logs/app-perf.log`.
    private func logPlayback() {
        guard let start = playStart else { return }
        playStart = nil
        let wall = Date().timeIntervalSince(start.date)
        let played = Double(clock.outUs - start.outUs) / 1_000_000
        guard wall > 0.2, played > 0 else { return }
        let frame = player.currentItem?.videoComposition?.frameDuration.seconds ?? 0
        let fps = frame > 0 ? 1 / frame : 60
        let drawn = zoom.framesDrawn - start.frames
        let expected = Int((played * fps).rounded())
        let looks = [project.frame != nil ? "frame" : nil, project.cursor?.show != false ? "cursor" : nil,
                     project.captions?.show == true ? "captions" : nil, project.keys?.show == true ? "keys" : nil,
                     (project.redactions?.isEmpty == false) ? "\(project.redactions?.count ?? 0) redactions" : nil].compactMap { $0 }
        HubPerf.log("recorder.editor.playback played \(String(format: "%.1f", played)) s in \(String(format: "%.1f", wall)) s, drew \(drawn) of \(expected) frames (\(String(format: "%.0f", Double(drawn) / max(0.1, wall))) fps), \(project.source.width)×\(project.source.height) source, \(project.zooms.count) zooms, looks: \(looks.isEmpty ? "none" : looks.joined(separator: ", "))")
    }

    func seek(_ outUs: Int64) {
        let clamped = min(max(0, outUs), durationUs)
        clock.outUs = clamped
        // The movie that is being built now begins there.
        if keptUs != nil { keptUs = clamped }
        guard player.currentItem != nil else { return }
        let id = UUID()
        seekID = id
        player.seek(to: EditRenderer.us(clamped), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { if self?.seekID == id { self?.seekID = nil } } }
        }
    }

    func step(frames: Int) {
        player.pause()
        seek(Self.steppedUs(from: clock.outUs, frames: frames, frameUs: frameUs))
    }

    /// The frames a second at a frame of `frameUs` (30 for 33 333 µs).
    nonisolated static func framesPerSecond(frameUs: Int64) -> Int {
        max(1, Int((1_000_000 / Double(max(1, frameUs))).rounded()))
    }

    /// `frames` frames on from `fromUs` on the movie's frame grid (frame n starts at n / fps s, as the composition
    /// draws them): a clock between two frames counts from the frame it shows, so every press shows a new frame.
    nonisolated static func steppedUs(from fromUs: Int64, frames: Int, frameUs: Int64) -> Int64 {
        let fps = Double(framesPerSecond(frameUs: frameUs))
        let position = Double(fromUs) * fps / 1_000_000
        // Within a thousandth of a frame counts as on it: grid times are rounded to whole µs.
        let shown = frames >= 0 ? (position + 0.001).rounded(.down) : (position - 0.001).rounded(.up)
        return Int64(((shown + Double(frames)) * 1_000_000 / fps).rounded())
    }

    /// The timeline's scale times `factor`, from the fitted scale when it is at Fit (0); back below Fit is Fit.
    func zoomTimeline(by factor: Double) {
        let fitted = fittedPointsPerSecond
        let current = pointsPerSecond > 0 ? pointsPerSecond : fitted
        let next = min(400, max(10, current * factor))
        pointsPerSecond = factor < 1 && next <= fitted ? 0 : next
    }
}

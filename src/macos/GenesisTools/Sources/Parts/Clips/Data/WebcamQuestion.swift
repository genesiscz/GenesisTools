import Foundation

/// "Is this the webcam?": the window that a scan found, and the frame as the person has it now.
struct WebcamQuestion: Equatable {
    let clip: String
    let streamer: String
    /// What the scan found; nil when the person asked to point at the webcam.
    let found: ClipsBox?
    /// A second that shows it.
    let atSec: Double
    var box: ClipsBox

    var isMoved: Bool { box != found }
}

extension ClipsBox {
    typealias Corner = HandleCorner

    /// A webcam smaller than this is an icon.
    static let smallest = 0.05
    /// Where the frame starts when nothing was found: most webcams stand in a corner.
    static let usual = ClipsBox(x: 0.72, y: 0, width: 0.28, height: 0.3)

    /// The whole frame moved, never out of the picture.
    func moved(_ right: Double, _ down: Double) -> ClipsBox {
        ClipsBox(x: min(1 - width, max(0, x + right)), y: min(1 - height, max(0, y + down)), width: width, height: height)
    }

    /// One corner pulled; the corner across from it stays.
    func pulled(_ corner: Corner, _ right: Double, _ down: Double) -> ClipsBox {
        pulled(HandleGrip(corner), right, down)
    }

    /// "top right, 26 % wide, 31 % high".
    var words: String {
        let middle = (x + width / 2, y + height / 2)
        let row = middle.1 < 1 / 3 ? "top" : middle.1 > 2 / 3 ? "bottom" : ""
        let column = middle.0 < 1 / 3 ? "left" : middle.0 > 2 / 3 ? "right" : ""
        let place = [row, column].filter { !$0.isEmpty }.joined(separator: " ")
        let percent = { (value: Double) in "\(Int((value * 100).rounded())) %" }
        return "\(place.isEmpty ? "middle" : place), \(percent(width)) wide, \(percent(height)) high"
    }
}

extension ClipsWindowModel {
    /// The frame lies on the source picture; the finished one shows other parts of it.
    var showsWebcam: Bool { webcam != nil && isClip && preview.picture == .source }

    /// Whether the editor offers the question. It never opens by itself over the tools, unless the person wants that.
    var offersWebcam: Bool { webcam?.found != nil && !showsWebcam }

    /// Asks about the window that the scan of this clip found, once. A clip that is out or waits for its post is finished.
    func askForWebcam(_ detail: ClipsDetail) {
        if let stage = around?.card()?.stage, stage == .planned || stage == .out { return }
        guard let found = detail.webcam else {
            // Answered somewhere else. A frame that the person is drawing stays.
            if webcam?.found != nil { leaveWebcam() }
            return
        }
        guard !webcamIsPostponed, webcam?.found != found.box else { return }
        webcam = WebcamQuestion(clip: detail.clip.id, streamer: found.streamer, found: found.box, atSec: (found.fromSec + found.toSec) / 2, box: found.box)
        // A page that a person has opened meanwhile stays in front.
        if ClipsPreferences.askForWebcam.value(defaults), tool == .clip, chosen == nil { showWebcam() }
    }

    /// From the menu: the next click on the source picture is a thing that a circle or an arrow can go with.
    func startPointing() {
        guard isClip, clip.value != nil else { return }
        leaveWebcam()
        askOnStream()
        isPointing = true
    }

    /// The wide source with a question on it stands on the pages of the clip and of its layout. Any other page would hide it.
    private func askOnStream() {
        if tool != .layout {
            // This switch brings the question forward, so toolChanged() must not take it for a person who leaves it.
            (isAskingOnStream, isPointing) = (true, false)
            tool = .clip
            isAskingOnStream = false
            if chosen != nil { letGo() }
        }
        preview.picture = .source
        player.pause()
    }

    func stopPointing() {
        guard isPointing else { return }
        isPointing = false
        preview.picture = .result
    }

    /// `x` and `y` are 0...1 of the source picture.
    func point(x: Double, y: Double) {
        guard isPointing, let id = clipID else { return }
        let second = player.second
        stopPointing()
        Task { await startJob(ClipsAPI.Point.self, .init(clipId: id, x: x, y: y, atSec: second)) }
    }

    /// From the menu: the person points at the webcam, also when no scan found one or a wrong yes was given.
    func pointAtWebcam() {
        guard let detail = clip.value, isClip, let streamer = detail.clip.streamer else { return }
        if webcam == nil {
            webcam = WebcamQuestion(clip: detail.clip.id, streamer: streamer, found: nil, atSec: player.second, box: detail.facts.webcam ?? .usual)
        }
        showWebcam()
    }

    func showWebcam() {
        guard let webcam else { return }
        askOnStream()
        player.seek(webcam.atSec)
    }

    func leaveWebcam() {
        guard webcam != nil else { return }
        webcam = nil
        preview.picture = .result
    }

    /// Another page was asked for, so the wide source and its question step aside. The question comes again with the clip.
    func leaveSource() {
        if webcam != nil { postponeWebcam() }
        isPointing = false
        if preview.picture == .source { preview.picture = .result }
    }

    func postponeWebcam() {
        webcamIsPostponed = true
        leaveWebcam()
    }

    /// The frame as it stands is the webcam, or with nil the window is none.
    func answerWebcam(_ box: ClipsBox?) {
        guard let question = webcam else { return }
        let name = streamerName(question.streamer)
        webcam = nil
        Task {
            do {
                let answer = try await backend.call(ClipsAPI.SetWebcam.self, .init(streamer: question.streamer, box: box, clipId: question.clip))
                // Only now: the result was rendered around the window that is judged here.
                if clipID == question.clip { preview.picture = .result }
                let said = box == nil ? "This window is not taken for the webcam of \(name) again." : "Later clips of \(name) look for the webcam there first."
                // The crop of an accepted layout is part of the edit, and the answer does not reach into it.
                let hasLayout = clip.value?.proposals.contains { $0.effect == "face-over-game" && $0.state == .accepted } == true
                notice = Notice(text: hasLayout && question.isMoved || hasLayout && box == nil ? "\(said) The layout in this clip stays as it is: undo it, or change it in the editor." : said)
                if answer.rescan { look(at: question.clip) }
            } catch {
                if clipID == question.clip {
                    webcam = question
                    showWebcam()
                }
                fail(error, "streamer.webcam.set")
            }
        }
    }
}

extension HandleCorner {
    var isLeft: Bool { !isRight }
    var isTop: Bool { !isBottom }
}

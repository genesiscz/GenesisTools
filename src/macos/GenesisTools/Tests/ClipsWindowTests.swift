import AppKit
import XCTest
@testable import GenesisToolsClips

/// What a person decides in the Clips window, its keys, its timeline and its preview.
@MainActor
final class ClipsWindowTests: ClipsWindowCase {
    /// Only a second that the service calls cut out loses its picture for good; any other failure can be tried again.
    func testOnlyACutOutSecondHasNoPictureForGood() {
        XCTAssertTrue(ClipsFailure(sentence: "This stands in a part that was cut out of the clip, so nothing of it can be seen.").saysCutOut)
        XCTAssertFalse(ClipsFailure(sentence: "Clips did not answer. Try it again.").saysCutOut)
    }

    // MARK: Decisions

    func testAcceptAndUndoAProposal() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        XCTAssertEqual(model.tool, .clip, "a clip opens with nothing chosen")
        model.pick(proposal: "p3")
        _ = ClipsKey.put.run(on: model)
        try await until("the accept") { model.proposals.first { $0.id == "p3" }?.state == .accepted }
        XCTAssertEqual(model.undoTitle, "Undo Add Zoom on the reaction")
        XCTAssertEqual(model.selectedProposal, "p4")
        model.undo()
        try await until("the undo") { model.undoTitle == nil && model.proposals.first { $0.id == "p3" }?.state == .proposed }
    }

    func testADroppedProposalOpensAgainWithUndo() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "the-bridge")
        model.pick(proposal: "p4")
        _ = ClipsKey.remove.run(on: model)
        try await until("the drop") { model.proposals.first { $0.id == "p4" }?.state == .dropped }
        model.undo()
        try await until("the undo") { model.proposals.first { $0.id == "p4" }?.state == .proposed }
        XCTAssertEqual(model.selectedProposal, "p4")
        XCTAssertFalse(backend.calls.contains("clip.undo"), "clip.undo takes back the last accept, not a drop")
    }
    func testAClipWithoutWordsAsksAndNeverStartsByItself() async throws {
        let backend = try fixture()
        let model = try await openWindow(backend, clip: "wrong-message")
        try await until("the question") { model.wordsQuestion != nil }
        XCTAssertEqual(model.wordsQuestion?.seconds, 33)
        XCTAssertEqual(backend.calls.filter { $0 == "clip.transcribe" }.count, 1)
        XCTAssertTrue(model.jobs.allSatisfy { $0.kind != "clip.transcribe" })
    }

    // MARK: The picture of a clip

    func testTheResultFollowsTheSelectedEffectAndTheEditStaysAsItIs() async throws {
        let backend = try fixture()
        backend.result = "/dev/null/result.mp4"
        let model = try await openWindow(backend, clip: "the-bridge")
        try await until("the first result") { model.preview.shown != nil }
        XCTAssertTrue(model.preview.isResult)
        model.pick(proposal: "p3")
        try await until("the effect") { model.preview.shown?.reference == "p3" }
        XCTAssertEqual(model.proposal?.state, .proposed)
        XCTAssertFalse(backend.calls.contains("proposal.set"))
        // A click on a second that the part does not hold brings the whole clip.
        model.preview.reveal(2)
        try await until("the whole clip") { model.preview.shown != nil && model.preview.shown?.reference == nil }
    }

    /// The hook that stood on the picture was in no field, and the page only offered to ask Claude.
    func testTheHookIsAFieldThatWritesOnThePicture() async throws {
        let backend = try fixture()
        backend.result = "/dev/null/result.mp4"
        let model = try await openWindow(backend, clip: "the-bridge")
        XCTAssertFalse(model.proposals.contains { $0.effect == ClipsWindowModel.hookEffect })
        model.openHook()
        XCTAssertEqual(model.tool, .text, "the hook is the first choice of the texts")
        XCTAssertEqual(model.hookWords, "")
        XCTAssertEqual(model.hookIdeas.count, 3)
        model.type(hook: "Nobody saw it")
        XCTAssertEqual(model.hookWords, "Nobody saw it")
        XCTAssertTrue(model.edit.isAhead, "the picture shows it while he types")
        XCTAssertFalse(backend.calls.contains("clip.hook.set"), "and nothing is saved")
        model.saveHook()
        model.saveHook()
        await model.changing?.value
        XCTAssertEqual(backend.calls.count { $0 == "clip.hook.set" }, 1, "a field that closes says it twice")
        XCTAssertEqual(model.clip.value?.hook?.text, "Nobody saw it")
        XCTAssertNil(model.edit.hook)
        XCTAssertEqual(model.undoTitle, "Undo Hook")

        // N goes over the ideas of Claude, and Return takes the one on the picture.
        _ = ClipsKey.next.run(on: model)
        XCTAssertEqual(model.hookWords, model.hookIdeas[0])
        _ = ClipsKey.put.run(on: model)
        await model.changing?.value
        XCTAssertEqual(model.clip.value?.hook?.text, model.hookIdeas[0])

        backend.failures["clip.hook.set"] = ClipsFailure(sentence: "The face fills the picture at the start.")
        model.type(hook: "No room for this one")
        model.saveHook()
        await model.changing?.value
        XCTAssertEqual(model.hookWords, model.hookIdeas[0], "the field says what the clip has")
        XCTAssertEqual(model.notice?.text, "The face fills the picture at the start.")
    }

    func testAPlayedSecondAndASecondOfTheClipFindEachOther() {
        // The clip from 10 s, then a replay of 12 to 14 s at half speed.
        let spans = [ClipsSpan(atSec: 0, fromSec: 10, toSec: 14, speed: 1), ClipsSpan(atSec: 4, fromSec: 12, toSec: 14, speed: 0.5)]
        XCTAssertEqual(ClipsPlayer.sourceSecond(3, in: spans), 13)
        XCTAssertEqual(ClipsPlayer.sourceSecond(6, in: spans), 13)
        XCTAssertEqual(ClipsPlayer.playedSecond(13, in: spans), 3)
        XCTAssertEqual(ClipsPlayer.playedSecond(99, in: spans), 4)
        XCTAssertEqual(ClipsPlayer.sourceSecond(7, in: []), 7)
    }
    // MARK: Keys

    func testEveryKeyOfTheSheetIsUniqueAndReachable() {
        let rows = ClipsKey.groups.flatMap(\.keys)
        XCTAssertEqual(Set(rows.map(\.row.keys)).count, rows.count)
        XCTAssertEqual(Set(rows.map { "\($0)" }), Set(ClipsKey.allCases.map { "\($0)" }))
        XCTAssertEqual(ClipsKey.of(keyCode: 0, characters: "a", modifiers: []), .yes)
        XCTAssertNil(ClipsKey.of(keyCode: 0, characters: "a", modifiers: .command))
        XCTAssertEqual(ClipsKey.of(keyCode: 44, characters: "?", modifiers: .shift), .keys)
    }

    func testTheDigitsWorkOnEveryKeyboard() {
        let keys: [(UInt16, us: String, czech: String, ClipsKey)] = [(18, "1", "+", .clip), (29, "0", "é", .fit)]
        for (code, us, czech, key) in keys {
            XCTAssertEqual(ClipsKey.of(keyCode: code, characters: us, modifiers: []), key)
            XCTAssertEqual(ClipsKey.of(keyCode: code, characters: czech, modifiers: []), key, "the Czech layout types \(czech) there")
            XCTAssertEqual(ClipsKey.of(keyCode: code, characters: us, modifiers: .shift), key, "with ⇧ it types the digit")
        }
        XCTAssertNil(ClipsKey.of(keyCode: 18, characters: "!", modifiers: .shift))
        XCTAssertNil(ClipsKey.of(keyCode: 18, characters: "1", modifiers: .command), "⌘1 belongs to the menu")
        XCTAssertEqual(ClipsKey.of(keyCode: 83, characters: "1", modifiers: .numericPad), .clip)
        XCTAssertEqual(ClipsKey.of(keyCode: 24, characters: "+", modifiers: .shift), .zoomIn)
        XCTAssertEqual(ClipsKey.of(keyCode: 27, characters: "=", modifiers: []), .zoomIn, "the Czech = key")
        XCTAssertEqual(ClipsKey.of(keyCode: 44, characters: "-", modifiers: []), .zoomOut, "the Czech − key")
    }

    // MARK: Timeline

    func testZoomKeepsTheSecondUnderThePointer() {
        var scale = ClipWindow(duration: 32_745, width: 1000)
        let x = scale.x(12_000)
        scale.zoom(by: 7, around: 12_000.0)
        XCTAssertEqual(scale.x(12_000), x, accuracy: 0.01)
        scale.pan(by: -100_000)
        XCTAssertEqual(scale.start, 0)
        scale.setLevel(1, around: 32_745.0)
        XCTAssertEqual(scale.span, ClipWindow.closest, accuracy: 0.001)
        XCTAssertEqual(scale.end, 32_745, accuracy: 0.001)
    }

    func testRulerLabelsNeverTouch() {
        for span in [1.0, 3, 10, 60, 400, 1600] {
            var scale = ClipWindow(duration: 32_745, width: 900)
            scale.zoom(by: span, around: 5000.0)
            let labels = scale.ticks().map { scale.x($0.second) }
            XCTAssertGreaterThan(labels.count, 2)
            for (left, right) in zip(labels, labels.dropFirst()) { XCTAssertGreaterThanOrEqual(right - left, 83) }
        }
    }

    /// What a redraw of a clip with a hundred words and forty effects costs. It prints the time.
    func testRedrawCost() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        var content = try XCTUnwrap(model.content)
        content.words = (0..<100).map { ClipsSpoken(index: $0, line: $0 / 5, fromSec: Double($0) * 0.4, toSec: Double($0) * 0.4 + 0.3, text: "slovo") }
        content.phrases = TimelineWords.phrases(content.words)
        content.bars = (0..<40).map { .init(id: "b\($0)", title: "Zoom", from: Double($0), to: Double($0) + 0.9, state: .accepted, row: $0 % 3) }
        let size = CGSize(width: 1400, height: 420)
        let context = try XCTUnwrap(CGContext(data: nil, width: 2800, height: 840, bitsPerComponent: 8, bytesPerRow: 0,
                                              space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.scaleBy(x: 2, y: 2)
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        defer { NSGraphicsContext.current = nil }
        let painter = TimelinePainter(content: content, scale: ClipWindow(duration: content.duration, width: 1264), layout: TimelineLayout(size: size, content: content))
        var times: [Double] = []
        for _ in 0..<60 {
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            painter.draw(in: context)
            times.append(Double(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start) / 1e6)
        }
        times.sort()
        print("clips timeline redraw: median \(times[30]) ms, p95 \(times[57]) ms of CPU")
        XCTAssertLessThan(times[30], 12)
    }

    /// A draw asks for the width of a word several times, and a playing or hovered clip is drawn again and again. A word
    /// is measured once: the second draw of the same words measures nothing.
    func testADrawMeasuresNoWordASecondTime() {
        let words = (0..<100).map { ClipsSpoken(index: $0, line: $0 / 5, fromSec: Double($0) * 0.4, toSec: Double($0) * 0.4 + 0.3, text: "word\($0)") }
        let phrases = TimelineWords.phrases(words)
        let row = CGRect(x: 0, y: 0, width: 900, height: 26), scale = ClipWindow(duration: 40, width: 900)
        let first = TimelineWords.chips(words, phrases, scale: scale, row: row)
        let before = TimelineWords.measured
        XCTAssertGreaterThan(before, 0)
        XCTAssertEqual(TimelineWords.chips(words, phrases, scale: scale, row: row), first)
        XCTAssertEqual(TimelineWords.measured, before)
    }

    // MARK: Pieces

    func testWhatWasTakenOutHasNoRoomOnTheTimeline() {
        let scale = ClipWindow(duration: 40, width: 300, gaps: [10...16, 20...24])
        XCTAssertEqual(scale.span, 30, accuracy: 0.001)
        XCTAssertEqual(scale.x(10), 100, accuracy: 0.01)
        XCTAssertEqual(scale.x(16), 100, accuracy: 0.01)
        XCTAssertEqual(scale.x(13), 100, accuracy: 0.01, "a second that is out stands at the cut")
        XCTAssertEqual(scale.x(40), 300, accuracy: 0.01)
        for second in [0.0, 5, 9.9, 17, 19.5, 25, 40] { XCTAssertEqual(scale.second(scale.x(second)), second, accuracy: 0.01) }
        XCTAssertFalse(scale.ticks().contains { scale.isOut($0.second) })
        var close = scale
        close.zoom(by: 4, around: 30)
        let before = close.start
        XCTAssertEqual(close.with(gaps: [10...16]).start, before, accuracy: 0.05, "what is on screen stays there")
    }

    func testAnUndoOfACutBringsTheEndBackIntoView() {
        let timeline = TimelineState()
        timeline.scale.width = 900
        timeline.show(duration: 46, gaps: [14...17], played: 3...40)
        let fitted = timeline.scale
        XCTAssertTrue(fitted.holds(3...40))
        timeline.follow(gaps: [10...17], played: 3...40)
        XCTAssertEqual(timeline.scale.span, fitted.span, accuracy: 0.01, "a cut changes no zoom")
        // Close around what the cut left, so the seconds that the undo brings back have no room.
        timeline.fit()
        XCTAssertLessThan(timeline.scale.span, fitted.span)
        timeline.follow(gaps: [14...17], played: 3...40)
        XCTAssertTrue(timeline.scale.holds(3...40), "the end stood outside of the window after the undo")
        timeline.zoom(by: 5, around: 20)
        let close = timeline.scale
        timeline.follow(gaps: [14...17], played: 5...40)
        XCTAssertEqual(timeline.scale, close, "who looks at a part keeps that part")
    }

    func testAClipIsCutAndAPieceGoesOutAndComesBack() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.player.seek(10)
        XCTAssertTrue(ClipsKey.split.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.pieces.count, 2)
        XCTAssertEqual(model.undoTitle, "Undo Cut at 0:10.0")
        XCTAssertNotNil(model.splitRefusal, "there is a cut here already")
        model.player.seek(16)
        model.split()
        await model.changing?.value
        XCTAssertEqual(model.pieces.map(\.fromSec), [0, 10, 16])
        let whole = try XCTUnwrap(model.playedSeconds)

        model.timeline.taken = .piece(model.pieces[1].id)
        XCTAssertTrue(ClipsKey.remove.run(on: model))
        await model.changing?.value
        XCTAssertEqual(try XCTUnwrap(model.playedSeconds), whole - 6, accuracy: 0.01)
        XCTAssertEqual(model.timeline.scale.gaps, [10...16])
        XCTAssertNil(model.timeline.taken)
        XCTAssertEqual(model.player.second, 16, accuracy: 0.2, "the playhead never stands on what is out")
        for (second, shown) in [(5.0, 5.0), (12, 9.9), (15, 16), (20, 20)] {
            model.player.seek(second)
            XCTAssertEqual(model.tileSecond, shown, accuracy: 0.01, "the small pictures show the stage, or the nearest second that is in the clip")
        }
        model.player.seek(16)
        model.undo()
        await model.changing?.value
        XCTAssertEqual(model.pieces.count, 3, "⌘Z brings the piece back")
        model.redo()
        await model.changing?.value

        let join = try XCTUnwrap(model.joins.first)
        model.pull(join, isAfter: false, to: 12)
        await model.changing?.value
        XCTAssertEqual(model.timeline.scale.gaps, [12...16])
        XCTAssertEqual(model.undoTitle, "Undo Bring Back 2.0 s")
        let mine = try XCTUnwrap(model.joins.first), content = try XCTUnwrap(model.content)
        XCTAssertEqual(content.says(mine), "You cut 4.0 s here")
        var detail = try XCTUnwrap(model.clip.value)
        detail.trim?.ownCuts = []
        detail.trim?.effectCuts = [.init(fromSec: 12, toSec: 16, id: detail.proposals[0].id)]
        XCTAssertEqual(TimelineContent(clip: detail, titles: [detail.proposals[0].effect: "Good part"]).says(mine), "Good part took 4.0 s out here")
        detail.trim?.effectCuts = nil
        XCTAssertEqual(TimelineContent(clip: detail, titles: [:]).says(mine), "4.0 s are out here", "nobody is named when nobody knows it")
        model.close(try XCTUnwrap(model.joins.first))
        await model.changing?.value
        XCTAssertEqual(model.pieces.count, 1)
        XCTAssertEqual(try XCTUnwrap(model.playedSeconds), whole, accuracy: 0.01)
    }

    func testAChosenStretchGoesOutWithOneKeyAndTheWholeClipNever() async throws {
        let model = try await openWindow(try fixture(), clip: "the-bridge")
        model.timeline.range = 4...7
        XCTAssertTrue(ClipsKey.remove.run(on: model))
        await model.changing?.value
        XCTAssertEqual(model.timeline.scale.gaps, [4...7])
        XCTAssertNil(model.timeline.range)
        model.timeline.range = 0...model.timeline.scale.duration
        XCTAssertTrue(ClipsKey.remove.run(on: model))
        XCTAssertEqual(model.notice?.text, "That is the whole clip. D drops it.")
    }

    // MARK: Times and pages

    func testTimesAndPages() throws {
        XCTAssertEqual(ClipsTime.clock(3731.9), "1:02:11")
        XCTAssertEqual(ClipsTime.length(32_745), "9 h 5 min")
        XCTAssertEqual(ClipsTime.length(41), "41 s")
        let twitch = try XCTUnwrap(URL(string: "https://www.twitch.tv/videos/1?t=5s"))
        XCTAssertEqual(ClipsPage.at(3731, of: twitch).absoluteString, "https://www.twitch.tv/videos/1?t=1h2m11s")
        let kick = try XCTUnwrap(URL(string: "https://kick.com/video/1"))
        XCTAssertEqual(ClipsPage.at(3731, of: kick), kick)
        XCTAssertTrue(ClipsPage.isWeb(kick))
        for other in ["file:///etc/hosts", "genesis-tools://x", "https:", "x"].compactMap(URL.init) { XCTAssertFalse(ClipsPage.isWeb(other), other.absoluteString) }
    }
}

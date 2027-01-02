import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The page of a recording: what stands over the landscape, what a cut takes, and the way through the night.
@MainActor
final class ClipsRecordingTests: ClipsWindowCase {
    static func spike(_ number: Int, _ from: Double, score: Double, state: String = "new") -> [String: Any] {
        var spike: [String: Any] = ["number": number, "id": "m-\(number)", "fromSec": from, "toSec": from + 40, "score": score, "state": state, "summary": "the chat was fast"]
        spike["reasons"] = ["the chat was fast"]
        for empty in ["chatPercent", "laughed", "clips", "subs"] { spike[empty] = NSNull() }
        return spike
    }

    static func activity(_ spikes: [[String: Any]], lanes: [[String: Any]] = []) -> [String: Any] {
        let vod: [String: Any] = ["id": "rec-1", "url": "https://example.com/videos/1", "site": "twitch", "title": "A long night", "streamer": "alice-live", "durationSec": 18000]
        return ["vod": vod, "stepSec": 100, "lanes": lanes, "clips": [Any](), "spikes": spikes]
    }

    private static func lane(_ id: String, _ values: [Double]) -> [String: Any] {
        ["id": id, "label": id, "unit": "people", "values": values, "missing": NSNull(), "note": NSNull(), "usual": NSNull(), "threshold": NSNull()]
    }

    private func openRecording(_ clips: [[String: Any]], _ spikes: [[String: Any]], at second: Double? = nil, more: [String: Any] = [:]) async throws -> (ShellModel, RecordingModel, FixtureBackend) {
        let chat = (0..<180).map { Double($0 % 9) }
        var answers: [String: Any] = ["recording.activity": Self.activity(spikes, lanes: [Self.lane("chat", chat)]), "recording.candidates": ["candidates": [Any]()]]
        answers.merge(more) { _, new in new }
        let (shell, backend) = try await openShell(clips, more: answers)
        shell.open(recording: "rec-1", at: second)
        let recording = try XCTUnwrap(shell.recording)
        try await until("the recording") { recording.activity.value != nil && (recording.isInFront || shell.chosen != nil) }
        return (shell, recording, backend)
    }

    func testAMomentThatAClipHoldsIsThatClipAndASkippedOneIsGone() async throws {
        let (shell, _, _) = try await openRecording([ClipsShellTests.card("a", at: 610)], [Self.spike(1, 600, score: 9), Self.spike(2, 4000, score: 5), Self.spike(3, 8000, score: 7, state: "dropped")])
        XCTAssertEqual(shell.items.map(\.id), ["a", "m-2"])
        XCTAssertEqual(shell.chosen, "a", "a clip that waits comes before a moment")
    }

    func testACameraThatNobodyConfirmedIsAskedForAgain() async throws {
        let found: [String: Any] = ["x": 0.7, "y": 0.0, "width": 0.3, "height": 0.3]
        let yes: [String: Any] = ["x": 0.0, "y": 0.0, "width": 0.25, "height": 0.25]
        let seen: [String: Any] = ["clipId": "a", "movie": "/invented/a.mp4", "atSec": 3, "box": found]
        let spikes = [Self.spike(1, 600, score: 9)]
        let (_, recording, backend) = try await openRecording([], spikes, more: ["streamer.webcam.get": ["box": NSNull(), "seen": seen] as [String: Any]])
        try await until("the window that the app found") { recording.camera != nil }
        XCTAssertFalse(recording.isCameraSure)
        backend.pages = try pages(["recording.activity": Self.activity(spikes), "recording.candidates": ["candidates": [Any]()], "streamer.webcam.get": ["box": yes]])
        await recording.read()
        XCTAssertTrue(recording.isCameraSure)
        XCTAssertEqual(recording.camera?.width, 0.25)
    }

    func testTheKeysWalkTheNightInItsOrder() async throws {
        let (shell, recording, _) = try await openRecording([ClipsShellTests.card("a", at: 5000)], [Self.spike(1, 600, score: 9), Self.spike(2, 9000, score: 5)])
        XCTAssertTrue(ShellKey.next.run(on: shell))
        XCTAssertEqual(recording.moment, "m-2")
        XCTAssertNil(shell.onStage, "the clip left the stage")
        XCTAssertTrue(ShellKey.previous.run(on: shell))
        XCTAssertEqual(shell.chosen, "a")
        XCTAssertFalse(recording.isInFront)
        ShellKey.previous.run(on: shell)
        XCTAssertEqual(recording.moment, "m-1")
        XCTAssertEqual(recording.range, 600...640)
    }

    func testSkipGoesOnAndUndoBringsTheMomentBack() async throws {
        let (shell, recording, backend) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 9000, score: 5)], more: ["candidate.set": ["candidate": ["id": "m-1", "fromSec": 600, "toSec": 640, "state": "dropped"]]])
        XCTAssertEqual(recording.moment, "m-1", "the strongest one is in front")
        XCTAssertTrue(ShellKey.drop.run(on: shell))
        XCTAssertEqual(shell.items.map(\.id), ["m-2"])
        XCTAssertEqual(recording.moment, "m-2")
        XCTAssertEqual(shell.undoTitle, "Undo Skip")
        shell.undo()
        XCTAssertEqual(shell.items.map(\.id), ["m-1", "m-2"])
        XCTAssertEqual(recording.moment, "m-1")
        try await until("both saves") { backend.calls.filter { $0 == "candidate.set" }.count == 2 }
    }

    static func candidate(_ id: String, _ level: String?, by: String = "person", state: String = "kept") -> [String: Any] {
        var candidate: [String: Any] = ["id": id, "fromSec": 600, "toSec": 640, "state": state]
        if let level { candidate["level"] = ["is": level, "by": by, "say": by == "person" ? "you said \(level)" : "the chat laughed"] }
        return candidate
    }

    /// The service's answer to each level that a key can send.
    private static func levels(_ id: String) -> [String: Any] {
        var answers: [String: Any] = ["by": "level", "<null>": ["candidate": candidate(id, "mid", by: "finder", state: "new")]]
        for name in ["top", "good", "mid", "low"] { answers[name] = ["candidate": candidate(id, name, state: name == "low" ? "dropped" : "kept")] }
        return answers
    }

    func testAKeyGivesALevelAndASecondPressTakesItBack() async throws {
        let (shell, recording, backend) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 9000, score: 5)], more: ["clips.momentLevel": Self.levels("m-1")])
        XCTAssertTrue(shell.rate(.top, goesOn: false))
        XCTAssertEqual(recording.chosen?.level?.level, .top)
        XCTAssertEqual(recording.chosen?.level?.by, .person)
        XCTAssertEqual(recording.moment, "m-1", "a plain key stays")
        XCTAssertEqual(shell.undoTitle, "Undo Rating")
        try await until("the save") { backend.calls.contains("clips.momentLevel") }
        XCTAssertEqual(backend.asked["clips.momentLevel"]?["level"] as? String, "top")
        shell.rate(.top, goesOn: false)
        XCTAssertNil(recording.chosen?.level.flatMap { $0.by == .person ? $0.level : nil })
        try await until("the take back") { backend.asked["clips.momentLevel"]?["level"] is NSNull }
        shell.undo()
        XCTAssertEqual(recording.chosen?.level?.level, .top)
    }

    func testShiftGivesTheLevelAndGoesOnAndUndoComesBack() async throws {
        let (shell, recording, _) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 9000, score: 5)], more: ["clips.momentLevel": Self.levels("m-1")])
        XCTAssertTrue(shell.rate(.low, goesOn: true))
        XCTAssertEqual(recording.moment, "m-2")
        XCTAssertEqual(shell.items.map(\.id), ["m-2"], "a low one is gone from the night")
        shell.undo()
        XCTAssertEqual(recording.moment, "m-1")
        XCTAssertEqual(shell.items.map(\.id), ["m-1", "m-2"])
    }

    func testALevelThatWasNotSavedGoesBack() async throws {
        let (shell, recording, backend) = try await openRecording([], [Self.spike(1, 600, score: 9)], more: ["clips.momentLevel": Self.levels("m-1")])
        backend.failures["clips.momentLevel"] = ClipsFailure(sentence: "The disk is full.")
        shell.rate(.good, goesOn: false)
        try await until("the notice") { shell.work.notice?.isError == true }
        XCTAssertNil(recording.chosen?.level)
    }

    func testTheListShowsWhatIsChosenInItsOrderAndKeepsTheChoice() async throws {
        let candidates = ["candidates": [Self.candidate("m-1", "mid", by: "finder", state: "new"), Self.candidate("m-2", "top"), Self.candidate("m-3", "good", by: "finder", state: "new")]]
        let spikes = [Self.spike(1, 600, score: 9), Self.spike(2, 4000, score: 5), Self.spike(3, 8000, score: 7)]
        let (shell, recording, _) = try await openRecording([], spikes, at: 600, more: ["recording.candidates": candidates])
        XCTAssertEqual(shell.walkRows.map(\.id), ["m-1", "m-2", "m-3"])
        recording.choice.order = .best
        XCTAssertEqual(shell.walkRows.map(\.id), ["m-2", "m-3", "m-1"])
        recording.choice.show = .topGood
        XCTAssertEqual(shell.items.map(\.id), ["m-1", "m-2", "m-3"], "the moment in front stays")
        recording.letGo()
        XCTAssertEqual(shell.items.map(\.id), ["m-2", "m-3"])
        XCTAssertEqual(MomentChoice.read(defaults, recording: "rec-1"), MomentChoice(show: .topGood, order: .best))
        XCTAssertEqual(MomentChoice.read(defaults, recording: "another"), MomentChoice(show: .topGood, order: .best), "the last choice holds for a new one")
    }

    func testEverythingButLowLeavesOutTheSkippedMarks() async throws {
        let candidates = ["candidates": [Self.candidate("m-2", "low", state: "dropped")]]
        let (shell, recording, _) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 4000, score: 5, state: "dropped")], more: ["recording.candidates": candidates])
        XCTAssertEqual(shell.skipped.map(\.id), ["m-2"])
        recording.choice.show = .butLow
        XCTAssertTrue(shell.skipped.isEmpty)
    }

    func testPicturesOfTheList() async throws {
        let candidates = ["candidates": [Self.candidate("m-1", "mid", by: "finder", state: "new"), Self.candidate("m-2", "top")]]
        let (shell, _, _) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 4000, score: 5)], more: ["clips.momentLevel": Self.levels("m-1"), "recording.candidates": candidates])
        try await draw(shell, as: "list")
    }

    static let slur: [String: Any] = ["level": "red", "say": "A word in the song.", "marks": [["atSec": 612, "masked": "n…", "where": "song"]]]
    static let unchecked: [String: Any] = ["level": "unknown", "say": "Nobody checked the words of this song.", "marks": [Any]()]

    func testADangerousMomentCarriesItsMarkAndAnUncheckedSongIsNotRed() async throws {
        var red = Self.candidate("m-1", nil, state: "new"), grey = Self.candidate("m-2", nil, state: "new")
        red["danger"] = Self.slur
        grey["danger"] = Self.unchecked
        let (shell, recording, _) = try await openRecording([], [Self.spike(1, 600, score: 9), Self.spike(2, 4000, score: 5)], at: 600, more: ["recording.candidates": ["candidates": [red, grey]]])
        XCTAssertEqual(recording.chosen?.danger?.isRed, true)
        XCTAssertEqual(recording.activity.value?.spikes.last?.danger?.isRed, false)
        let marks = try JSONDecoder().decode(ClipsDanger.self, from: Data(#"{"level":"red","say":"","marks":[{"atSec":9,"masked":"n…","where":"speech"},{"atSec":9,"masked":"n…","where":"speech","playSec":4},{"atSec":9,"masked":"n…","where":"speech","playSec":null}]}"#.utf8)).marks
        XCTAssertEqual(marks.map(\.playSec), [9, 4, nil])
        XCTAssertEqual(DangerLine.words(try XCTUnwrap(recording.chosen?.danger?.marks.first), more: 1), "Says \"n…\" in the song, and 1 more place")
        try await draw(shell, as: "danger-moment")
        recording.choose(try XCTUnwrap(recording.activity.value?.spikes.last), plays: false)
        try await draw(shell, as: "danger-unchecked")
    }

    func testAWayOutFromTheStageRunsWhenTheClipIsRead() async throws {
        var card = ClipsShellTests.card("wrong-message", at: 610)
        card["danger"] = Self.slur
        let (shell, _, backend) = try await openRecording([card], [])
        XCTAssertEqual(shell.card("wrong-message")?.danger?.isRed, true)
        try await draw(shell, as: "danger-clip")
        shell.wayOut(.hideWord, of: "wrong-message", at: 12)
        try await until("the hidden word") { backend.calls.contains(ClipsAPI.TurnWords.name) }
    }

    func testTheDigitsAreReadByTheirPlace() {
        XCTAssertEqual([18, 19, 20, 21, 23].map { ClipsLevelName.of(keyCode: $0) }, [.top, .good, .mid, .low, nil])
    }

    func testPicturesOfTheLevels() async throws {
        let (shell, recording, _) = try await openRecording([], [Self.spike(1, 600, score: 9)], more: [
            "clips.momentLevel": Self.levels("m-1"),
            "recording.candidates": ["candidates": [Self.candidate("m-1", "mid", by: "finder", state: "new")]],
        ])
        XCTAssertEqual(recording.chosen?.level?.by, .finder)
        try await draw(shell, as: "level-guess")
        shell.rate(.top, goesOn: false)
        try await draw(shell, as: "level-said")
    }

    func testAPartByHandIsCutAsItStands() async throws {
        let (shell, recording, backend) = try await openRecording([], [Self.spike(1, 600, score: 9)], at: 3000)
        XCTAssertTrue(recording.isByHand, "no moment is near that second")
        XCTAssertNil(recording.range)
        shell.mark(3000...3050)
        recording.take()
        recording.trim(start: 3010)
        XCTAssertEqual(recording.range, 3010...3050)
        recording.trim(end: 3005)
        XCTAssertEqual(recording.range, 3010...3012, "a handle never goes over the other one")
        XCTAssertTrue(ShellKey.cut.run(on: shell))
        XCTAssertTrue(recording.isCutting)
        try await until("the cut") { backend.calls.contains("clip.cut") }
    }

    func testAClipOfTheRecordingLeadsBackToIt() async throws {
        let (shell, recording, _) = try await openRecording([ClipsShellTests.card("laugh", at: 610)], [])
        shell.open(clip: "laugh")
        XCTAssertEqual(shell.inner, .clip("laugh"))
        shell.close()
        XCTAssertEqual(shell.inner, .recording("rec-1"))
        XCTAssertTrue(shell.recording === recording)
        shell.close()
        XCTAssertNil(shell.inner)
        XCTAssertNil(shell.recording)
    }

    func testARecordingNobodyLookedAtOffersToFindItsMoments() async throws {
        let (shell, backend) = try await openShell([ClipsShellTests.card("a")])
        backend.failures["recording.activity"] = ClipsFailure(sentence: "Nobody looked", code: -32001)
        shell.open(recording: "rec-9")
        let recording = try XCTUnwrap(shell.recording)
        try await until("the answer") { recording.activity.failure != nil }
        XCTAssertEqual(recording.activity.failure?.code, -32001)
        XCTAssertTrue(shell.items.isEmpty)
    }

    func testNothingOverTheLandscapeCoversAnother() {
        // Thirty moments and four clips in nine hours, most of them close together.
        var items: [(id: String, isClip: Bool, x: CGFloat, weight: Double)] = []
        for index in 0..<34 { items.append((id: "\(index)", isClip: index % 9 == 0, x: CGFloat(index * 37 % 704), weight: Double(index * 7 % 31))) }
        let fields: [CGSize] = [CGSize(width: 704, height: 252), CGSize(width: 480, height: 150), CGSize(width: 1200, height: 330)]
        for field in fields {
            let width = field.width, ground = field.height
            let places = RecordingLayout.places(items, in: width, top: 40, ground: ground)
            XCTAssertEqual(places.count, items.count, "nothing is left out")
            let tiles = places.filter(\.isTile), pluses = places.filter { !$0.crowd.isEmpty }
            XCTAssertEqual(tiles.count + pluses.map(\.crowd.count).reduce(0, +), items.count, "each of the others is behind exactly one plus")
            for (index, one) in pluses.enumerated() {
                for other in pluses.dropFirst(index + 1) { XCTAssertFalse(one.frame.intersects(other.frame), "\(one) covers \(other)") }
            }
            XCTAssertGreaterThan(tiles.count, 3)
            for (index, one) in tiles.enumerated() {
                XCTAssertTrue(one.frame.minX >= 0 && one.frame.maxX <= width && one.frame.minY >= 40, "\(one)")
                XCTAssertTrue(one.foot >= one.frame.minX && one.foot <= one.frame.maxX, "its line comes down under it")
                for other in tiles.dropFirst(index + 1) { XCTAssertFalse(one.frame.intersects(other.frame), "\(one) covers \(other)") }
            }
        }
    }

    func testCountsStayWholeQuartersAndNeverCoverEachOther() {
        let quarters: [Double] = [3, 0, 5, 4, 5, 0, 5, 8, 0, 7, 3, 0, 7, 1, 5, 2, 6, 4, 5, 4, 8]
        let groups = RecordingLine.groups(quarters, step: 900, duration: 18429, bins: 21) { $0.reduce(0, +) }
        XCTAssertEqual(groups.map(\.count), [3, 5, 4, 5, 5, 8, 7, 3, 7, 1, 5, 2, 6, 4, 5, 4, 8])
        let long = RecordingLine.groups(quarters + quarters, step: 900, duration: 36858, bins: 21) { $0.reduce(0, +) }
        XCTAssertEqual(long.map(\.count).reduce(0, +), Int(quarters.reduce(0, +)) * 2, "nothing is lost when two quarters go together")
        let lefts = RecordingLines.places(groups.map { ($0.middle / 18429, $0.count) }, in: 626)
        for (one, next) in zip(lefts, lefts.dropFirst()) { XCTAssertGreaterThanOrEqual(next - one, RecordingLines.chip - 0.01) }
        XCTAssertLessThanOrEqual(try XCTUnwrap(lefts.last) + RecordingLines.chip, 626.01)
    }
}

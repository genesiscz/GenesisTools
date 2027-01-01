import AVFoundation
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The faults of the fourth function check (2026-12-28), each one so that it cannot come back.
@MainActor
final class ClipsCheckFourTests: ClipsWindowCase {
    /// Four seconds of sound: a loud second and three quiet ones.
    private func movie(_ name: String, loudAt second: Int) throws -> String {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("clips-\(name)-\(UUID().uuidString).wav")
        addTeardownBlock { try? FileManager.default.removeItem(at: file) }
        let rate = 8000, format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate * 4)))
        buffer.frameLength = buffer.frameCapacity
        let samples = try XCTUnwrap(buffer.floatChannelData?[0])
        for index in 0..<rate * 4 { samples[index] = Float(sin(Double(index) * 0.3)) * (index / rate == second ? 0.9 : 0.05) }
        try AVAudioFile(forWriting: file, settings: format.settings).write(from: buffer)
        return file.path
    }

    private func loudest(_ hill: [Double]) -> Double { Double(hill.indices.max { hill[$0] < hill[$1] } ?? 0) / Double(max(1, hill.count)) }

    /// B024: the row "Sound" of the second clip had the hill of the first one.
    func testTheSoundOfTheSecondClipIsItsOwn() async throws {
        let first = try movie("first", loudAt: 0), second = try movie("second", loudAt: 3), media = TimelineMedia()
        media.load(first, seconds: 4)
        try await until("the first sound") { media.sound.loaded }
        media.prepareHill()
        XCTAssertLessThan(loudest(media.hill), 0.3)

        media.load(second, seconds: 4)
        media.prepareHill()
        XCTAssertTrue(media.hill.isEmpty, "until its own sound is read there is none")
        try await until("the second sound") { media.sound.loaded }
        media.prepareHill()
        XCTAssertGreaterThan(loudest(media.hill), 0.7)

        // The same movie with more of the recording around it is read again.
        media.load(second, seconds: 8)
        media.prepareHill()
        XCTAssertTrue(media.hill.isEmpty)
        try await until("the longer sound") { media.sound.loaded }
        media.prepareHill()
        XCTAssertFalse(media.hill.isEmpty)
    }

    // MARK: Playing

    private func press(_ code: UInt16, _ characters: String, _ held: NSEvent.ModifierFlags = [], in window: NSWindow, _ shell: ShellModel) throws -> Bool {
        let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: held, timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
        return ShellKeyMonitor.takes(event, in: window, shell: shell)
    }

    /// A030: 5 s with the comma and the full stop, 1 s with ⇧ and an arrow, in every player.
    func testTheSameKeysJumpInEveryPlayer() async throws {
        let (shell, recording, _) = try await openRecording([ClipsShellTests.card("a", at: 9000)], [ClipsRecordingTests.spike(1, 600, score: 9)], at: 600)
        let window = NSWindow(contentRect: .init(x: 0, y: 0, width: 100, height: 100), styleMask: [.titled], backing: .buffered, defer: true)
        XCTAssertEqual(recording.moment, "m-1")
        shell.player.seek(610)
        for (code, characters, held, second) in [(UInt16(124), "\u{F703}", NSEvent.ModifierFlags.shift, 611.0), (123, "\u{F702}", .shift, 610), (47, ".", [], 615), (43, ",", [], 610)] {
            XCTAssertTrue(try press(code, characters, held, in: window, shell))
            XCTAssertEqual(shell.player.second, second, accuracy: 0.01)
            XCTAssertEqual(recording.moment, "m-1", "it stays on the same moment")
        }
        shell.choose("a", plays: false)
        shell.player.seek(10)
        XCTAssertTrue(try press(124, "\u{F703}", .shift, in: window, shell))
        XCTAssertEqual(shell.player.second, 11, accuracy: 0.01)
        XCTAssertEqual(shell.chosen, "a")
        XCTAssertEqual(ClipsKey.of(keyCode: 43, characters: ",", modifiers: []), .back, "and in the editor")
        XCTAssertEqual(ClipsKey.of(keyCode: 47, characters: ".", modifiers: []), .forward)
    }

    /// A031: after L, L nothing said that it plays faster.
    func testTheSpeedStandsBesideTheClock() throws {
        let player = ClipsPlayer(defaults: defaults, silent: true)
        func picture() throws -> Data {
            let renderer = ImageRenderer(content: StageClock(player: player, seconds: 30, width: 300).frame(width: 300, height: 90).environment(\.clipsSkin, .cutouts))
            return try XCTUnwrap(renderer.nsImage?.tiffRepresentation)
        }
        let usual = try picture()
        XCTAssertEqual(usual, try picture())
        player.speed = 2
        XCTAssertNotEqual(usual, try picture())
    }

    // MARK: The post

    private func post(_ backend: FixtureBackend, channels: [ClipsChannel]) -> PublishModel {
        PublishModel(backend: backend, clip: "the-bridge", title: "The bridge", poster: nil, streamer: "alice-live", channels: channels)
    }

    /// B035: the title was kept and the text was not.
    func testATypedTextIsThereAfterANewStart() async throws {
        let backend = try fixture(), window = try await openWindow(backend), channels = try XCTUnwrap(window.overview.value).channels
        let first = post(backend, channels: channels)
        first.load()
        try await until("the sites") { !first.sites.isEmpty }
        for text in ["M", "My", "My own words"] { first.type(text: text) }
        first.add(tag: "bridge")
        try await until("the save") { backend.calls.contains("clip.post.set") }
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(backend.calls.filter { $0 == "clip.post.set" }.count, 1, "a word is one write")

        let second = post(backend, channels: channels)
        second.load()
        try await until("the words") { second.text == "My own words" }
        XCTAssertEqual(second.tags, ["bridge"])

        // The app quits right after a key.
        second.type(text: "My last words")
        XCTAssertTrue(second.hasUnsaved)
        await second.saveWords()
        XCTAssertFalse(second.hasUnsaved)
        let third = post(backend, channels: channels)
        third.load()
        try await until("the last words") { third.text == "My last words" }
        third.resetCaption()
        await third.saveWords()
        XCTAssertNil(third.typed, "the made text is back")
        let fourth = post(backend, channels: channels)
        fourth.load()
        try await until("the sites") { !fourth.sites.isEmpty && fourth.movie != .checking }
        XCTAssertNil(fourth.typed)
    }

    /// A129: a page without an account named a command that does not exist, and no site.
    func testWithoutAnAccountEachSiteStandsThereAndIsOff() async throws {
        let publish = post(try fixture(), channels: [])
        publish.load()
        try await until("the sites") { !publish.sites.isEmpty }
        XCTAssertEqual(Set(publish.sites.map(\.platform)).isSuperset(of: ["tiktok", "instagram"]), true)
        XCTAssertTrue(publish.active.isEmpty)
        XCTAssertFalse(publish.canPost)
        publish.connect("instagram")
        XCTAssertEqual(publish.wantsAccount, "instagram", "the name of the account comes first")
        let window = try await openWindow(try fixture()), all = try XCTUnwrap(window.overview.value).channels
        publish.join(all, as: all[0].id)
        XCTAssertNil(publish.wantsAccount)
        XCTAssertEqual(publish.signIn?.platform, "instagram", "and then the sign-in goes on")
    }

    // MARK: The recording

    private func openRecording(_ clips: [[String: Any]], _ spikes: [[String: Any]], at second: Double? = nil, moment: String? = nil, more: [String: Any] = [:]) async throws -> (ShellModel, RecordingModel, FixtureBackend) {
        var answers: [String: Any] = ["recording.activity": ClipsRecordingTests.activity(spikes), "recording.candidates": ["candidates": [Any]()]]
        answers.merge(more) { _, new in new }
        let (shell, backend) = try await openShell(clips, more: answers)
        shell.open(recording: "rec-1", at: second, moment: moment)
        let recording = try XCTUnwrap(shell.recording)
        try await until("the recording") { recording.activity.value != nil && (recording.isInFront || shell.chosen != nil) }
        return (shell, recording, backend)
    }

    /// A071: the plus of Today led to its second and chose nothing there.
    func testAPlusChoosesTheMomentThatItStandsOn() async throws {
        // Its peak is a minute after its start.
        var long = ClipsRecordingTests.spike(1, 600, score: 5)
        long["toSec"] = 700
        let (_, recording, _) = try await openRecording([], [long, ClipsRecordingTests.spike(2, 690, score: 9)], at: 660, moment: "m-1")
        XCTAssertEqual(recording.moment, "m-1")
        XCTAssertEqual(recording.range, 600...700, "so the clip can be made")

        // The page of the recording is older than the moment.
        let found: [String: Any] = ["id": "m-7", "fromSec": 4000, "toSec": 4030, "state": "new", "score": 3, "reasons": ["he laughs"]]
        let (_, older, _) = try await openRecording([], [long], at: 4010, moment: "m-7", more: ["recording.candidates": ["candidates": [found]]])
        XCTAssertEqual(older.moment, "m-7")
        XCTAssertEqual(older.chosen?.reasons, ["he laughs"])
    }

    /// A085: the clip was made, and the stage still said "Not cut yet".
    func testTheClipThatWasMadeComesOntoTheStage() async throws {
        let made: [String: Any] = ["id": "cut-1", "kind": "clip.cut", "label": "Cutting", "state": "running", "target": ["vodId": "rec-1"]]
        let (shell, recording, _) = try await openRecording([ClipsShellTests.card("new", at: 3000)], [ClipsRecordingTests.spike(1, 9000, score: 9)], at: 9000, more: ["clip.cut": ["job": made]])
        recording.cut()
        try await until("the job") { recording.isCutting && recording.making["m-1"]?.job != nil }
        var done = made
        (done["state"], done["result"]) = ("done", ["clipId": "new"])
        let job = try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: done))
        shell.hear(.job(job))
        try await until("the new clip") { shell.chosen == "new" }
        XCTAssertFalse(recording.isInFront)
    }

    /// Who looks at something else by then stays there.
    func testAClipThatWasMadeTakesNobodyAway() async throws {
        let made: [String: Any] = ["id": "cut-1", "kind": "clip.cut", "label": "Cutting", "state": "running", "target": ["vodId": "rec-1"]]
        let (shell, recording, _) = try await openRecording([ClipsShellTests.card("new", at: 3000)], [ClipsRecordingTests.spike(1, 9000, score: 9), ClipsRecordingTests.spike(2, 12000, score: 3)], at: 9000, more: ["clip.cut": ["job": made]])
        recording.cut()
        try await until("the job") { recording.making["m-1"]?.job != nil }
        shell.step(1)
        XCTAssertEqual(recording.moment, "m-2")
        var done = made
        (done["state"], done["result"]) = ("done", ["clipId": "new"])
        shell.hear(.job(try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: done))))
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(recording.moment, "m-2")
        XCTAssertNil(shell.chosen)
    }

    /// A034: a skip could only be taken back with ⌘Z, and only until the page was left.
    func testASkipStandsOnTheCurveAndCanBeTakenBackLater() async throws {
        let more = ["candidate.set": ["candidate": ["id": "m-1", "fromSec": 600, "toSec": 640, "state": "new"]]]
        let (shell, recording, backend) = try await openRecording([], [ClipsRecordingTests.spike(1, 600, score: 9, state: "dropped"), ClipsRecordingTests.spike(2, 9000, score: 5)], more: more)
        XCTAssertEqual(shell.items.map(\.id), ["m-2"], "the keys pass over it")
        XCTAssertEqual(shell.skipped.map(\.id), ["m-1"])
        let place = try XCTUnwrap(RecordingLayout.places([("m-1", false, 100, shell.skipped[0].weight)], in: 700, top: 40, ground: 250).first)
        XCTAssertFalse(place.isTile, "a small mark and no picture")
        shell.choose(item: shell.skipped[0], plays: false)
        XCTAssertEqual(recording.moment, "m-1")
        XCTAssertTrue(ShellKey.drop.run(on: shell))
        XCTAssertEqual(shell.items.map(\.id), ["m-1", "m-2"])
        XCTAssertTrue(shell.skipped.isEmpty)
        XCTAssertEqual(shell.undoTitle, "Undo Bring Back")
        shell.undo()
        XCTAssertEqual(shell.skipped.map(\.id), ["m-1"])
        try await until("both saves") { backend.calls.filter { $0 == "candidate.set" }.count == 2 }
    }

    /// A035: a person could cut the same part twice.
    func testAPartThatIsAClipSaysSo() async throws {
        let (shell, _, _) = try await openRecording([ClipsShellTests.card("a", at: 3000)], [], at: 5000)
        XCTAssertEqual(shell.clip(in: 3005...3030)?.id, "a")
        XCTAssertNil(shell.clip(in: 3025...3060))
        XCTAssertNil(shell.clip(in: 100...130))
    }

    // MARK: The time of a post

    /// A092: "Today 14:00" was offered and chosen at 14:02.
    func testATimeThatIsPastIsNeverOfferedOrChosen() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let now = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 28, hour: 14, minute: 2)))
        let late = now.addingTimeInterval(-120), later = now.addingTimeInterval(3600)
        XCTAssertFalse(PublishModel.times(now: now, wished: late, calendar: calendar).contains(late))
        XCTAssertTrue(PublishModel.times(now: now, wished: later, calendar: calendar).contains(later))
        let (shell, _) = try await openShell([ClipsShellTests.card("a", stage: "kept")])
        shell.open(text: "a", at: Date.now.addingTimeInterval(-3600))
        let chosen = try XCTUnwrap(shell.text?.time)
        XCTAssertGreaterThan(chosen, .now, "the next usual time stands in for the one that was missed")
        XCTAssertEqual(shell.wishedTime, chosen)
        // The page stands open until the time has come.
        shell.text?.keepAhead(now: chosen.addingTimeInterval(-60))
        XCTAssertNotEqual(shell.text?.time, chosen)
    }

    /// A092: the left said that this Mac sends it, and the right that a person posts it by hand.
    func testBothSidesNameTheSameSender() async throws {
        let backend = try fixture()
        let window = try await openWindow(backend), publish = post(backend, channels: try XCTUnwrap(window.overview.value).channels)
        publish.load()
        try await until("the sites") { publish.sites.count > 1 }
        let tiktok = try XCTUnwrap(publish.sites.firstIndex { $0.platform == "tiktok" }), instagram = try XCTUnwrap(publish.sites.firstIndex { $0.platform == "instagram" })
        func preview(_ platform: String, posts: Bool) async throws -> ClipsPostPreview {
            var raw = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../src/clips/lib/service/__fixtures__/window.json").standardizedFileURL)) as? [String: Any])["postPreviews"] as? [String: [String: Any]]
            raw?[platform]?["waits"] = "mac"
            raw?[platform]?["posts"] = posts
            return try JSONDecoder().decode(ClipsPostPreview.self, from: JSONSerialization.data(withJSONObject: XCTUnwrap(raw?[platform])))
        }
        publish.set(time: Date.now.addingTimeInterval(7200))
        (publish.sites[tiktok].isOn, publish.sites[instagram].isOn) = (true, true)
        publish.sites[tiktok].preview = .loaded(try await preview("tiktok", posts: true))
        publish.sites[instagram].preview = .loaded(try await preview("instagram", posts: false))
        XCTAssertEqual(publish.keepers.count, 2)
        XCTAssertTrue(publish.keepers[0].words.hasPrefix("This Mac sends it at"), publish.keepers[0].words)
        XCTAssertTrue(publish.keepers[1].words.hasSuffix("this Mac reminds you, and you post it on Instagram yourself."), publish.keepers[1].words)
    }

    // MARK: Lists

    /// A024: the card said "It was stopped" while the clip was being made.
    func testACardSaysHowFarItsClipIs() async throws {
        var raw = ClipsShellTests.card("half", ready: false)
        (raw["step"], raw["making"]) = ("Being made, 2 of 5: his face.", ["at": 2, "of": 5, "what": "his face"])
        let (shell, backend) = try await openShell([raw])
        XCTAssertEqual(shell.today.value?.streams.first?.clips.first?.making, .init(at: 2, of: 5, what: "his face"))
        let reads = backend.calls.filter { $0 == "today.get" }.count
        func job(_ step: String, _ share: Double) throws -> ClipsJob {
            try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: ["id": "p", "kind": "prepare", "label": "Clips", "state": "running", "progress": share, "target": ["clipId": "half", "url": step]] as [String: Any]))
        }
        XCTAssertTrue(shell.isNewStep(try job("scan:a", 0.1)))
        XCTAssertFalse(shell.isNewStep(try job("scan:a", 0.2)), "more of the same step changes no card")
        shell.hear(.job(try job("propose:a", 0)))
        try await until("the cards again") { backend.calls.filter { $0 == "today.get" }.count > reads }
    }

    /// B042: nothing in the window showed what was learned.
    func testWhatWasLearnedIsAListAndEachPartCanBeForgotten() async throws {
        let rows = [["key": "effect:a", "kind": "effect", "say": "One", "so": "It does not come any more."], ["key": "camera", "kind": "camera", "say": "Two", "so": NSNull()]] as [[String: Any]]
        let (shell, backend) = try await openShell(more: ["streamer.learned": ["learned": rows], "streamer.forget": ["learned": [rows[1]]]])
        let model = shell.looks.learned
        await model.read("alice-live")
        XCTAssertEqual(model.rows.value?.map(\.key), ["effect:a", "camera"])
        model.forget(try XCTUnwrap(model.rows.value?.first))
        XCTAssertEqual(model.rows.value?.map(\.key), ["camera"], "the row does not wait for the service")
        try await until("the service") { backend.calls.contains("streamer.forget") }
        backend.failures["streamer.forget"] = ClipsFailure(sentence: "The disk is full.")
        model.forget(try XCTUnwrap(model.rows.value?.first))
        try await until("the way back") { model.problem != nil }
        XCTAssertEqual(model.rows.value?.count, 1)
    }

    /// A076: after a search without a hit the stage stayed empty.
    func testShowAllFillsTheStage() async throws {
        let (shell, _) = try await openShell()
        shell.go(.clips)
        try await until("the wall") { shell.clips.value != nil && shell.chosen != nil }
        shell.query = "nothing is called like this"
        XCTAssertNil(shell.chosen)
        shell.query = ""
        XCTAssertNotNil(shell.chosen)
    }

    /// A115: two jobs waited because he had stopped all work, and no page said so.
    func testStoppedWorkIsSaidAndCanGoOn() async throws {
        let (shell, _) = try await openShell()
        shell.choices.snip = .never
        (shell.work.jobs, shell.activity) = ([], .none)
        XCTAssertNil(shell.heldWords)
        XCTAssertFalse(shell.showsWorkLine)
        func job(_ id: String, _ clip: String?) throws -> ClipsJob {
            try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: ["id": id, "kind": "clip.scan", "label": "Looking", "state": "queued", "target": clip.map { ["clipId": $0] } ?? [String: String]()] as [String: Any]))
        }
        shell.work.jobs = [try job("1", "laugh"), try job("2", "shout"), try job("3", "shout")]
        shell.activity = ClipsWork(running: 0, waiting: 3, needsYou: 0, say: "You stopped all work.", share: nil, paused: true)
        XCTAssertEqual(shell.heldWords, "2 clips wait, because you stopped all work.")
        XCTAssertTrue(shell.showsWorkLine)
        shell.work.jobs.append(try job("4", nil))
        XCTAssertEqual(shell.heldWords, "4 things wait, because you stopped all work.")
        shell.activity = ClipsWork(running: 0, waiting: 3, needsYou: 0, say: "3 wait", share: nil, paused: false)
        XCTAssertNil(shell.heldWords, "they only wait for their turn")
        XCTAssertTrue(shell.showsWorkLine)
    }
}

import XCTest
@testable import GenesisToolsClips

/// What the page of a recording says about his words, and that nothing reads them before a person's click.
@MainActor
final class ClipsReaderTests: ClipsWindowCase {
    private static func reading(share: Double? = 0.95, from: String? = "captions", isDone: Bool = false, account: String? = "work", needs: String? = nil, job: [String: Any]? = nil) -> [String: Any] {
        let words: [String: Any] = ["from": from ?? NSNull(), "say": "The words come from the captions.", "workSec": NSNull(), "share": share ?? NSNull()]
        let plan: [String: Any] = ["calls": 9, "inputTokens": 1000, "outputTokens": 100, "isDone": isDone, "say": "Claude reads", "account": account ?? NSNull(), "needs": needs ?? NSNull()]
        return ["words": words, "plan": from == nil ? NSNull() : plan, "job": job ?? NSNull()]
    }

    private static func job(_ state: String, message: String? = nil, kind: String = "recording.read") -> [String: Any] {
        ["id": "read-1", "kind": kind, "label": "Reading the words", "progress": 0.5, "state": state, "message": message ?? NSNull(), "target": ["vodId": "rec-1"], "result": NSNull()]
    }

    private static func story(_ number: Int, _ from: Double, score: Double, state: String = "new") -> [String: Any] {
        let told: [String: Any] = ["quote": "It is a real one", "quoteSec": from + 5, "hook": "A real one", "context": "", "parts": [Any]()]
        return ["id": "m-\(number)", "fromSec": from, "toSec": from + 40, "state": state, "number": number, "score": score, "reasons": ["He finds a sword in his post"], "told": told]
    }

    private func open(_ reading: [String: Any], _ stories: [[String: Any]] = [], more: [String: Any] = [:],
                      refuses: [String: ClipsFailure] = [:]) async throws -> (ShellModel, RecordingModel, FixtureBackend) {
        let spikes = [ClipsRecordingTests.spike(1, 600, score: 9), ClipsRecordingTests.spike(2, 4000, score: 5)]
        let saved: [String: Any] = ["candidate": ["id": "m-1", "fromSec": 600, "toSec": 640, "state": "dropped"]]
        var answers: [String: Any] = ["recording.activity": ClipsRecordingTests.activity(spikes), "recording.candidates": ["candidates": stories], "recording.read": reading, "candidate.set": saved]
        answers.merge(more) { _, new in new }
        let (shell, backend) = try await openShell([], more: answers)
        for (method, failure) in refuses { backend.failures[method] = failure }
        shell.open(recording: "rec-1")
        let recording = try XCTUnwrap(shell.recording)
        try await until("his words") { recording.isInFront && recording.reading.answer != nil }
        return (shell, recording, backend)
    }

    func testThePageSaysWhoReadsAndReadsNothingByItself() async throws {
        let (_, recording, backend) = try await open(Self.reading())
        XCTAssertEqual(recording.reading.state, .offer(account: "work"))
        XCTAssertTrue(StoryStrip.shows(recording))
        XCTAssertEqual(StoryStrip.reach(0.95), "Claude reads 95% of the evening and picks what a stranger understands.")
        XCTAssertEqual(StoryStrip.reach(0.99), "Claude reads the whole evening and picks what a stranger understands.")
        await recording.read()
        XCTAssertEqual(backend.calls.filter { $0 == "recording.read" }.count, 1, "news of the page do not ask again")
        recording.reading.start()
        XCTAssertEqual(recording.reading.state, .reads(nil), "the click answers at once")
        try await until("the call") { backend.calls.filter { $0 == "recording.read" }.count == 2 }
    }

    func testWithoutAnAccountOrWithoutWordsNobodyCanStartIt() async throws {
        let (_, needs, _) = try await open(Self.reading(account: nil, needs: "No Claude account is chosen yet."))
        XCTAssertEqual(needs.reading.state, .needs("No Claude account is chosen yet."))
        let (_, silent, _) = try await open(Self.reading(share: nil, from: nil))
        XCTAssertEqual(silent.reading.state, .nothing)
        XCTAssertFalse(StoryStrip.shows(silent), "a recording without words keeps its page as it was")
    }

    private static func plan(job: [String: Any]? = nil) -> [String: Any] {
        ["status": "confirm", "soundSec": 3600, "workSec": 1740, "say": "This Mac can write it down.", "job": job ?? NSNull()]
    }

    private static func told(_ state: String, message: String? = nil) throws -> ClipsJob {
        try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: job(state, message: message, kind: "recording.transcribe")))
    }

    func testARecordingWithoutWordsOffersThisMacWithItsMinutesAndThePressStartsIt() async throws {
        let running = Self.job("running", message: "Writing part 2 of 6", kind: "recording.transcribe")
        let (_, recording, backend) = try await open(Self.reading(share: nil, from: nil), more: ["recording.transcribe": Self.plan(job: running)])
        try await until("the plan") { recording.reading.state == .unwritten(workSec: 1740) }
        XCTAssertTrue(StoryStrip.shows(recording))
        XCTAssertEqual(StoryStrip.minutes(1740), "29 minutes")
        XCTAssertEqual(StoryStrip.minutes(30), "1 minute")
        XCTAssertNil(backend.asked["recording.transcribe"]?["confirmed"], "looking asks for nothing")

        recording.reading.write()
        XCTAssertEqual(recording.reading.state, .writes(nil), "the press answers at once")
        try await until("the job") { if case .writes(let job?) = recording.reading.state { return job.progress == 0.5 } else { return false } }
        XCTAssertEqual(backend.asked["recording.transcribe"]?["confirmed"] as? Bool, true)
    }

    func testAWritingJobRunsStopsAndFails() async throws {
        let (shell, recording, backend) = try await open(Self.reading(share: nil, from: nil), more: ["recording.transcribe": Self.plan()])
        try await until("the plan") { recording.reading.state == .unwritten(workSec: 1740) }
        shell.hear(.job(try Self.told("running", message: "Writing part 2 of 6")))
        guard case .writes(let job) = recording.reading.state else { return XCTFail("it writes") }
        XCTAssertEqual(job?.message, "Writing part 2 of 6")

        let before = backend.calls.filter { $0 == "recording.transcribe" }.count
        shell.hear(.job(try Self.told("cancelled")))
        try await until("the key again") { recording.reading.state == .unwritten(workSec: 1740) }
        XCTAssertGreaterThan(backend.calls.filter { $0 == "recording.transcribe" }.count, before)

        shell.hear(.job(try Self.told("failed", message: "The sound could not be loaded.")))
        guard case .writeFailed(let failure) = recording.reading.state else { return XCTFail("it says why") }
        XCTAssertEqual(failure.sentence, "The sound could not be loaded.")
    }

    func testAPageOpenedWhileTheMacWritesShowsTheRunningJob() async throws {
        let running = Self.job("running", message: "Writing part 2 of 6", kind: "recording.transcribe")
        let (_, recording, _) = try await open(Self.reading(share: nil, from: nil), more: ["recording.transcribe": Self.plan(), "job.list": ["jobs": [running]]])
        try await until("the job") { if case .writes(.some) = recording.reading.state { return true } else { return false } }
    }

    func testAServiceThatRefusesLeavesAYouTubeVideoWithoutTheKey() async throws {
        let refusal = ClipsFailure(sentence: "A video of YouTube comes with its captions.", code: -32002)
        let (_, recording, backend) = try await open(Self.reading(share: nil, from: nil), more: ["recording.transcribe": Self.plan()], refuses: ["recording.transcribe": refusal])
        try await until("the refusal") { backend.calls.contains("recording.transcribe") }
        await recording.read()
        XCTAssertEqual(recording.reading.state, .nothing)
        XCTAssertFalse(StoryStrip.shows(recording))
    }

    func testWhoWritesAWholeStreamIsShownAndChangedAndARefusalPutsItBack() async throws {
        let backend = try fixture()
        backend.pages = try pages(["who.get": [String: Any](), "words.settings.get": ["wholeStream": "button"], "words.settings.set": ["wholeStream": "by-itself"]])
        let model = WhoModel(backend: backend)
        await model.read()
        XCTAssertEqual(model.wholeStream, "button")
        model.setWholeStream("by-itself")
        XCTAssertEqual(model.wholeStream, "by-itself", "the choice shows at once")
        model.setWholeStream("button")
        XCTAssertEqual(model.wholeStream, "by-itself", "a second change waits for the first")
        try await until("the call") { backend.calls.contains("words.settings.set") && !model.isSavingWholeStream }
        XCTAssertEqual(backend.calls.filter { $0 == "words.settings.set" }.count, 1)
        XCTAssertEqual(backend.asked["words.settings.set"]?["wholeStream"] as? String, "by-itself")

        backend.failures["words.settings.set"] = ClipsFailure(sentence: "Only a person changes this.", code: -32001)
        model.setWholeStream("button")
        try await until("the refusal") { model.problem != nil }
        XCTAssertEqual(model.wholeStream, "by-itself")
    }

    func testAFailedQuestionAboutWritingSaysSoAndAsksAgain() async throws {
        let failure = ClipsFailure(sentence: "Clips did not answer. Try it again.", detail: "the connection closed")
        let (_, recording, backend) = try await open(Self.reading(share: nil, from: nil), more: ["recording.transcribe": Self.plan()], refuses: ["recording.transcribe": failure])
        try await until("the failure") { recording.reading.state == .planFailed(failure) }
        XCTAssertTrue(StoryStrip.shows(recording))

        backend.failures["recording.transcribe"] = nil
        recording.reading.askPlanAgain()
        try await until("the plan") { recording.reading.state == .unwritten(workSec: 1740) }
    }

    func testAServiceThatLearnsAVoiceIsOffUntilHeTurnsItOn() async throws {
        let backend = try fixture()
        let service: [String: Any] = ["provider": "elevenlabs", "title": "ElevenLabs", "site": "elevenlabs.io", "on": false, "why": NSNull()]
        let absent = service.merging(["provider": "other", "title": "Other", "why": "There is no account of it on this Mac."]) { _, new in new }
        let who: [String: Any] = ["rows": [Any](), "spend": ["limitUsd": 0, "usedUsd": 0, "since": NSNull()]]
        backend.pages = try pages([
            "who.get": who.merging(["voiceServices": [service, absent]]) { _, new in new },
            "who.voiceService": who.merging(["voiceServices": [service.merging(["on": true]) { _, new in new }]]) { _, new in new },
        ])
        let model = WhoModel(backend: backend)
        await model.read()
        let offered = try XCTUnwrap(model.who.value?.offeredVoiceServices)
        XCTAssertEqual(offered.map(\.provider), ["elevenlabs"], "a service without an account is not named")
        model.turn(offered[0], on: false)
        model.turn(offered[0], on: true)
        XCTAssertTrue(model.isTurning, "the menu waits for the answer, so a second pick is not lost")
        try await until("the answer") { model.who.value?.voiceServices?.first?.on == true && !model.isTurning }
        XCTAssertEqual(backend.calls.filter { $0 == "who.voiceService" }.count, 1)
        XCTAssertEqual(backend.asked["who.voiceService"]?["on"] as? Bool, true)
        model.turn(try XCTUnwrap(model.who.value?.voiceServices?.first), on: false)
        try await until("the second answer") { !model.isTurning }
        XCTAssertEqual(backend.asked["who.voiceService"]?["on"] as? Bool, false)

        let unread = service.merging(["why": "It is off, because the file with your choice cannot be read: x.json", "unread": true]) { _, new in new }
        backend.pages = try pages(["who.get": who.merging(["voiceServices": [unread, absent]]) { _, new in new }])
        await model.read()
        XCTAssertEqual(model.who.value?.offeredVoiceServices.map(\.provider), ["elevenlabs"], "it does not vanish without a word")
    }

    func testAWholeStreamSettingThatCannotBeReadSaysSo() async throws {
        let backend = try fixture()
        backend.pages = try pages(["who.get": [String: Any](), "words.settings.get": ["wholeStream": "button"]])
        backend.failures["words.settings.get"] = ClipsFailure(sentence: "Clips did not answer. Try it again.")
        let model = WhoModel(backend: backend)
        await model.read()
        XCTAssertNil(model.wholeStream)
        XCTAssertEqual(model.wholeStreamFailure?.sentence, "Clips did not answer. Try it again.")

        backend.failures["words.settings.get"] = nil
        await model.readWholeStream()
        XCTAssertEqual(model.wholeStream, "button")
        XCTAssertNil(model.wholeStreamFailure)
    }

    func testAnOlderReadOfTheSettingNeverUndoesAChange() async throws {
        let inner = try fixture()
        inner.pages = try pages(["who.get": [String: Any](), "words.settings.get": ["wholeStream": "button"], "words.settings.set": ["wholeStream": "by-itself"]])
        let backend = HeldSave(inner)
        let model = WhoModel(backend: backend)
        await model.readWholeStream()
        backend.holds = "words.settings.get"
        let read = Task { await model.readWholeStream() }
        try await until("the read") { backend.release != nil }
        model.setWholeStream("by-itself")
        try await until("the change") { !model.isSavingWholeStream }
        backend.release?.resume()
        await read.value
        XCTAssertEqual(model.wholeStream, "by-itself")
    }

    func testTheReadingEndsWithItsStoriesTheBestFirst() async throws {
        let (shell, recording, backend) = try await open(Self.reading(isDone: true, job: Self.job("running", message: "Reading piece 2 of 9")), [Self.story(1, 600, score: 12), Self.story(2, 4000, score: 20)])
        guard case .reads(let job) = recording.reading.state else { return XCTFail("it reads") }
        XCTAssertEqual(job?.message, "Reading piece 2 of 9")
        XCTAssertEqual(recording.stories.map(\.id), ["m-2", "m-1"])
        shell.open(story: recording.stories[0])
        XCTAssertEqual(recording.moment, "m-2")
        XCTAssertEqual(recording.told?.hook, "A real one")
        let ended = try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: Self.job("failed", message: "GenesisTools may not use your Claude account yet, so nothing was read.")))
        shell.hear(.job(ended))
        guard case .failed(let failure) = recording.reading.state else { return XCTFail("it says why") }
        XCTAssertEqual(failure.sentence, "GenesisTools may not use your Claude account yet, so nothing was read.")
        XCTAssertGreaterThan(backend.calls.count, 0)
    }

    func testASkippedStoryLeavesThePageAndComesBackWithUndo() async throws {
        let (shell, recording, _) = try await open(Self.reading(isDone: true), [Self.story(1, 600, score: 12), Self.story(2, 4000, score: 20)])
        shell.open(story: recording.stories[1])
        XCTAssertTrue(ShellKey.drop.run(on: shell))
        XCTAssertEqual(recording.stories.map(\.id), ["m-2"])
        shell.undo()
        XCTAssertEqual(recording.stories.map(\.id), ["m-2", "m-1"])
    }

    func testALongLookSaysFirstHowLongItTakes() async throws {
        let backend = try fixture()
        backend.pages = nil
        let model = MeasureModel(vod: "rec-1", backend: backend)
        XCTAssertEqual(model.names, ["voice"])
        model.toggle(.game)
        model.toggle(.faces)
        XCTAssertEqual(model.names, ["voice", "faces", "game"], "the same choice is the same call")
        for group in MeasureModel.Group.allCases { model.toggle(group) }
        XCTAssertTrue(model.names.isEmpty)
        XCTAssertNil(model.plan, "nothing to start without a choice")
    }

    func testHisWordsSayWhereAndWhen() {
        func place(_ url: String?, _ how: String?, _ day: String?, at second: Double? = nil) -> String { ClipsStreamerPage.May(say: "", quote: "x", url: url, date: day.map { $0 + "T12:00:00.000Z" }, translation: nil, where: how, atSec: second).place }
        XCTAssertEqual(place("https://www.youtube.com/watch?v=abc", "page", "2026-11-10"), "He wrote it under a video on YouTube, 10 November 2026.")
        XCTAssertEqual(place("https://kick.com/alice/clips/1", "speech", "2026-06-04", at: 9), "He said it at 0:09 of a video on Kick, 4 June 2026.")
        XCTAssertEqual(place("https://example.com/rules", "page", nil), "He wrote it on a page of example.com. Nobody noted the day.")
        XCTAssertEqual(PagePicture.video(URL(string: "https://youtu.be/abc")!), "abc")
        XCTAssertNil(PagePicture.video(URL(string: "https://example.com/watch?v=abc")!))
    }

    func testLooksIsAboutTheClipOnItsStage() async throws {
        var faceless = ClipsShellTests.card("faceless", at: 100), other = ClipsShellTests.card("other", at: 900)
        faceless["cover"] = NSNull()
        other["cover"] = ["person": "/invented/head.png", "head": ["x": 0.3, "y": 0.1, "width": 0.4], "quality": 0.9] as [String: Any]
        let (shell, _) = try await openShell([faceless, other])
        shell.choose("faceless", plays: false)
        XCTAssertEqual(shell.sample?.id, "other", "the tiles borrow a head")
        XCTAssertEqual(shell.looked?.id, "faceless", "and the stage shows the clip whose name stands over it")
    }
}

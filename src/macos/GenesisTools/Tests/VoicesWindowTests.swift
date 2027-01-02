import AVFoundation
@testable import GenesisToolsHost
@testable import GenesisToolsVoices
import GenesisKit
import SwiftUI
import XCTest

/// The Voices window without a microphone, a sound or a service: the source of the recording and the client are fakes.
private extension VoicesState.Way {
    static let fingerprint = Self(rawValue: "fingerprint"), codes = Self(rawValue: "codes"), elevenlabs = Self(rawValue: "elevenlabs")
}

@MainActor
final class VoicesWindowTests: XCTestCase {
    private static let answer = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
        .appendingPathComponent("../../../utils/ai/voices/__fixtures__/window.json").standardizedFileURL

    private var suite = ""
    private var defaults: UserDefaults { UserDefaults(suiteName: suite) ?? .standard }

    override func setUp() { suite = FileManager.default.temporaryDirectory.appendingPathComponent("voices-\(UUID().uuidString)").path }

    private final class Client: VoicesClient {
        var held: VoicesState
        var asked: [LearnRequest] = []
        var calls: [String] = []
        /// What the file of the recording was while the voice was made.
        var file: (bytes: Data, mode: Int)?
        var learned = LearnedVoices(voices: [.init(id: "alice-exact-1a2b3c4d", name: "Alice (exact)")], failed: [])
        var refusal: AreaAnswer.Refusal?
        /// What the person does while the copy is being looked up.
        var whilePlanning: (() -> Void)?
        var stopRefusal: AreaAnswer.Refusal?
        var stopHangs = false
        var stopWaits: CheckedContinuation<Void, Never>?
        var waits: CheckedContinuation<Void, Never>?
        var holds = false
        /// Whose cues were asked for.
        var speakers: [String] = []
        var cuesRefusal: AreaAnswer.Refusal?

        init(_ held: VoicesState) { self.held = held }

        func cues(of voice: VoicesState.Voice) async throws -> [SpeechCue] {
            speakers.append("\(voice.provider) \(voice.model)")
            if let cuesRefusal { throw cuesRefusal }
            return try VoicesWindowTests.cues()
        }

        var askedMeetings: [Bool] = []
        func state(meetings: Bool) async throws -> VoicesState {
            askedMeetings.append(meetings)
            var answer = held
            if !meetings { answer.meetings = nil }
            return answer
        }
        func collectFromMeetings(language: VoicesState.Language) async throws -> CollectedRecording {
            calls.append("collect \(language.rawValue)")
            if let refusal { throw refusal }
            return CollectedRecording(id: "alice-meetings-3d4e5f", pieces: 21, seconds: 164)
        }
        func removeRecording(_ id: String) async throws {
            calls.append("remove recording \(id)")
            held.recordings.removeAll { $0.id == id }
        }
        func learn(_ request: LearnRequest) async throws -> LearnedVoices {
            asked.append(request)
            if let bytes = FileManager.default.contents(atPath: request.recording) {
                file = (bytes, try FileManager.default.attributesOfItem(atPath: request.recording)[.posixPermissions] as? Int ?? 0)
            }
            if holds { await withCheckedContinuation { waits = $0 } }
            if let refusal { throw refusal }
            return learned
        }
        func stop() async throws {
            calls.append("stop")
            if let stopRefusal { throw stopRefusal }
            if stopHangs { await withCheckedContinuation { stopWaits = $0 } }
            refusal = .init(message: "stopped")
            waits?.resume()
        }
        func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample {
            calls.append("sample \(id) \(language.rawValue) \(text ?? "-")")
            throw AreaAnswer.Refusal(message: "The program is not here.")
        }
        func use(_ id: String?, for app: String) async throws { calls.append("use \(id ?? "-") \(app)") }
        func forget(_ id: String) async throws {
            calls.append("forget \(id)")
            held.voices.removeAll { $0.id == id }
        }
        func load(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws {
            calls.append("load \(model.id) \(part.id) \(Int(part.missing?.bytes ?? 0))")
            if holds { await withCheckedContinuation { waits = $0 } }
            if let refusal { throw refusal }
            change(part) { ($0.missing, $0.inUse) = (nil, $0.inUse.map { _ in true }) }
        }
        func remove(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws {
            calls.append("remove \(part.id)")
            change(part) { $0.missing = $0.size }
        }
        func choose(_ part: VoicesState.Model.Part, of model: VoicesState.Model, on: Bool) async throws {
            calls.append("choose \(part.id) \(on)")
            change(part) { $0.inUse = on }
        }
        private func change(_ part: VoicesState.Model.Part, _ with: (inout VoicesState.Model.Part) -> Void) {
            guard let at = held.models[0].parts.firstIndex(where: { $0.id == part.id }) else { return XCTFail("no part \(part.id)") }
            with(&held.models[0].parts[at])
        }
        func set(_ service: VoicesState.Service, on: Bool) async throws { calls.append("\(service.provider) \(on)") }
        /// What is asked before something goes; a yes takes its question away.
        var questions: [SendQuestion] = []
        func sendQuestions(for request: LearnRequest) async throws -> [SendQuestion] { questions }
        func sendQuestions(voice id: String) async throws -> [SendQuestion] { questions }
        func allowSend(_ question: SendQuestion) async throws {
            calls.append("allow \(question.site)")
            questions.removeAll { $0.site == question.site }
        }
        func takeBack(_ send: VoicesState.Send, subject: String, id: String) async throws { calls.append("take back \(send.site) \(id)") }
        var playRefusal: AreaAnswer.Refusal?
        func gpuCopyPlan(_ id: String) async throws -> GpuCopyPlan {
            calls.append("plan \(id)")
            whilePlanning?()
            if let refusal { throw refusal }
            return VoicesWindowTests.plan
        }
        func copyToGpu(_ id: String, name: String, sendsTo: String) async throws -> LearnedVoices.Made {
            calls.append("copy \(id) \(name) \(sendsTo)")
            return .init(id: id, name: name)
        }
        func playRented(_ id: String, wake: Bool, text: String?, language: VoicesState.Language) async throws -> RentedPlay {
            calls.append("play \(id) \(wake)")
            if let playRefusal { throw playRefusal }
            return RentedPlay(path: "/nowhere/sample.wav", note: nil, line: wake ? nil : "The rented GPU sleeps, so Alice (exact) speaks on this Mac.")
        }
        func stopRented() async throws { calls.append("stop rented") }
        func listen(_ hears: VoicesNews) async {}
    }

    static let plan = GpuCopyPlan(
        question: "The copy sends the codes of the voice \"Alice (exact)\" to modal.com with each sentence that is spoken there. Codes can be turned back into sound. Make the copy?",
        site: "modal.com", company: "Modal", name: "modal-alice", wake: .init(sec: 65, usd: 0.19), usedUsd: 3.14, limitUsd: 30)

    private static let asleepWords = "Asleep. Wakes in about 65 s, about $0.19. $3.14 of $30.00 used this month."

    /// The newest voice of the fixture as a copy on a rented GPU.
    private static func makeRented(_ state: inout VoicesState, _ now: String = "asleep", words: String = asleepWords) {
        state.voices[0].rented = .init(company: "Modal", state: now, words: words, wake: now == "not-set-up" ? nil : .init(sec: 65, usd: 0.19),
                                       awakeUntil: nil, standIn: "Alice (exact)")
        state.voices[0].canListen = false
    }

    func testACopyIsAskedFirstAndMadeOnlyByThePress() async throws {
        let (model, client, _) = try await opened { $0.voices[0].canCopy = true }
        let voice = try XCTUnwrap(model.voice)
        await model.askCopy(voice)
        XCTAssertEqual(model.copySheet?.name, "modal-alice")
        XCTAssertEqual(model.copySheet?.plan.money, "A start takes about 65 s, about $0.19. $3.14 of $30.00 used this month.")
        XCTAssertEqual(client.calls, ["plan \(voice.id)"], "nothing is made before the press")
        model.copySheet?.name = "  "
        await model.makeCopy()
        XCTAssertEqual(client.calls.count, 1, "a copy needs a name")
        model.copySheet?.name = "modal-alice"
        await model.makeCopy()
        XCTAssertEqual(client.calls.last, "copy \(voice.id) modal-alice modal.com")
        XCTAssertNil(model.copySheet)

        model.go(.voice(voice.id))
        client.whilePlanning = { XCTAssertEqual(model.asksCopy, voice.id); model.go(.new) }
        await model.askCopy(voice)
        XCTAssertNil(model.copySheet, "a person who went to another page gets no sheet there")
        client.whilePlanning = nil

        model.go(.voice(voice.id))
        client.refusal = .init(message: "Its recording holds lines of work meetings.")
        await model.askCopy(voice)
        XCTAssertNil(model.copySheet, "an error is no reason for a sheet")
        XCTAssertNotNil(model.copyNote?.failure)
        XCTAssertNil(model.asksCopy)
        model.go(.new)
        XCTAssertNil(model.copyNote, "the error stays with its page")
    }

    func testPlayNeverWakesAndAWakeIsItsOwnPress() async throws {
        let (model, client, _) = try await opened { Self.makeRented(&$0) }
        let voice = try XCTUnwrap(model.voice)
        XCTAssertEqual(client.calls, [], "opening and drawing a copy asks nothing")
        XCTAssertNil(client.speakers.first, "a copy has no cues to read")
        await model.read()
        XCTAssertEqual(client.calls, [])
        await model.playRented(voice, wake: false)
        XCTAssertEqual(model.voiceNote?.words, "The rented GPU sleeps, so Alice (exact) speaks on this Mac.")
        await model.playRented(voice, wake: true)
        XCTAssertEqual(client.calls, ["play \(voice.id) false", "play \(voice.id) true"])
        client.playRefusal = .init(message: "The rented GPU did not start: Modal answered 500.")
        await model.playRented(voice, wake: true)
        XCTAssertNotNil(model.voiceNote?.failure)
        XCTAssertNil(model.playingRented)
        await model.stopRented()
        XCTAssertEqual(client.calls.last, "stop rented")
    }

    func testTheWordsOfACopy() throws {
        var held = try state()
        for (now, short, canWake, words) in [
            ("asleep", "asleep", true, "The GPU sleeps, so Play speaks now with Alice (exact) on this Mac."),
            ("starts", "starts", false, "Play speaks with Alice (exact) on this Mac until the GPU is awake."),
            ("awake", "awake", false, "Play speaks with the rented GPU."),
            ("limit", "at its limit", false, "Play speaks with Alice (exact) on this Mac."),
            ("not-set-up", "not set up", false, "Play speaks with Alice (exact) on this Mac."),
        ] {
            Self.makeRented(&held, now)
            let rented = try XCTUnwrap(held.voices[0].rented)
            XCTAssertEqual(rented.shortWords, short)
            XCTAssertEqual(rented.canWake, canWake, now)
            XCTAssertEqual(RentedListen.playWords(rented), words)
            XCTAssertEqual(RentedListen.settingsStep(rented) != nil, ["limit", "not-set-up"].contains(now), "only the settings change this")
        }
        XCTAssertEqual(VoicesState.Rented.Wake(sec: 65, usd: 0.19).words, "about 65 s, about $0.19")
        var moved = held
        Self.makeRented(&moved)
        moved.voices[0].rented?.otherAccount = "Copy the voice again"
        let other = try XCTUnwrap(moved.voices[0].rented)
        XCTAssertFalse(other.canWake)
        XCTAssertEqual(RentedListen.playWords(other), "Copy the voice again. Play speaks with Alice (exact) on this Mac.")
    }

    /// A microphone that gives a tone as fast as the test asks for it.
    private final class Tone: CompanionAudioSource {
        let deviceLabel = "Tone"
        let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
        var give: ((AVAudioPCMBuffer) -> Void)?
        var stops = 0

        func start(onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws -> AVAudioFormat {
            give = onBuffer
            return format
        }

        func stop() {
            stops += 1
            give = nil
        }

        func speak(_ seconds: Double) {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(seconds * 48_000)) else { return XCTFail("no buffer") }
            buffer.frameLength = buffer.frameCapacity
            for channel in 0..<2 { for frame in 0..<Int(buffer.frameLength) { buffer.floatChannelData?[channel][frame] = sin(Float(frame) * 0.03) * 0.5 } }
            give?(buffer)
        }
    }

    /// The answer of the service for a voice of ZONOS3, which own-voice.test.ts compares with its table.
    private static func cues() throws -> [SpeechCue] {
        try JSONDecoder().decode(SpeechCue.Answer.self, from: Data(contentsOf: answer.deletingLastPathComponent().appendingPathComponent("cues.json"))).cues
    }

    private func state() throws -> VoicesState { try JSONDecoder().decode(VoicesState.self, from: Data(contentsOf: Self.answer)) }

    private func opened(cuesRefusal: AreaAnswer.Refusal? = nil, _ change: (inout VoicesState) -> Void = { _ in }) async throws -> (VoicesModel, Client, Tone) {
        var held = try state()
        change(&held)
        let client = Client(held), tone = Tone()
        client.cuesRefusal = cuesRefusal
        let model = VoicesModel(client: client, source: tone, defaults: defaults)
        await model.read()
        return (model, client, tone)
    }

    private func until(_ what: String, _ ready: () -> Bool) async throws {
        for _ in 0..<200 where !ready() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(ready(), what)
    }

    /// The door of the pictures goes the way of the real press, so a picture never shows a question that the window does not ask.
    func testThePictureDoorOpensBothQuestionsBeforeSomethingLeavesThisMac() async throws {
        let model = VoicesModel(client: try FixtureVoicesClient(file: Self.answer), defaults: defaults)
        await model.read()
        model.go(.new)
        await model.openQuestion(.sending)
        XCTAssertEqual(model.sendAsk?.after, .make)
        XCTAssertEqual(model.sendAsk?.questions.first?.title, "Send it to elevenlabs.io?")
        XCTAssertFalse(model.isMaking)

        model.go(.voice(try XCTUnwrap(model.state?.voices.first).id))
        await model.openQuestion(.copying)
        XCTAssertEqual(model.copySheet?.name, "modal-alice")
        XCTAssertEqual(model.copySheet?.plan.site, "modal.com")
    }

    func testTheWindowOpensOnTheNewestVoiceAndWithoutOneOnANewVoice() async throws {
        let (model, _, _) = try await opened()
        XCTAssertEqual(model.place, .voice("alice-exact-1a2b3c4d"))
        let (empty, _, _) = try await opened { $0.voices = [] }
        XCTAssertEqual(empty.place, .new)
        XCTAssertEqual(empty.ways, [.fingerprint], "the first way that works is chosen")
    }

    func testARecordingBecomesAFileThatTheLearnerReadsAndEndsWithTheVoice() async throws {
        let (model, client, tone) = try await opened()
        model.go(.new)
        XCTAssertEqual(model.stillNeeds, "Record your voice, or choose a recording.")
        model.beginRecording(try state().speech)
        XCTAssertEqual(model.stillNeeds, "Stop the recording first.")
        tone.speak(12)
        await model.endRecording()
        XCTAssertEqual(tone.stops, 1, "the microphone is closed")
        XCTAssertEqual(model.take?.seconds ?? 0, 12, accuracy: 0.01)
        XCTAssertEqual(model.stillNeeds, "Give the voice a name.")
        model.name = " Alice "
        XCTAssertEqual(model.stillNeeds, "Say whose voice it is.")
        model.consent = .own
        XCTAssertNil(model.stillNeeds)
        await model.make()

        let asked = try XCTUnwrap(client.asked.first), file = try XCTUnwrap(client.file)
        XCTAssertEqual([asked.name, asked.consent.rawValue], ["Alice", "own-voice"])
        XCTAssertEqual(asked.ways.map(\.id), [.fingerprint])
        XCTAssertEqual(file.mode, 0o600)
        XCTAssertFalse(FileManager.default.fileExists(atPath: asked.recording), "the temporary file goes; the library keeps its own copy")
        XCTAssertEqual([asked.isFromMicrophone, asked.readAloud], [true, false])
        XCTAssertNil(asked.from)
        // 44 bytes of head, then 16 bits for each of the 44,100 samples of a second.
        XCTAssertEqual(Double(file.bytes.count - 44) / 2 / 44_100, 12, accuracy: 0.02)
        let sound = try AVAudioPlayer(data: file.bytes)
        XCTAssertEqual([sound.format.sampleRate, Double(sound.numberOfChannels)], [44_100, 1])
        XCTAssertEqual(model.place, .voice("alice-exact-1a2b3c4d"), "the new voice shows")
        XCTAssertNil(model.take)
        XCTAssertNil(model.consent, "the next voice asks again")
    }

    func testARecordingEndsByItselfAndAShortOneMakesNoVoice() async throws {
        let (model, _, tone) = try await opened()
        model.go(.new)
        model.beginRecording(try state().speech)
        tone.speak(33)
        try await until("the recording ended by itself") { model.take != nil }
        XCTAssertEqual(model.take?.seconds, 30)
        XCTAssertFalse(model.recorder.isRecording)

        model.beginRecording(try state().speech)
        tone.speak(2)
        await model.endRecording()
        XCTAssertEqual(model.stillNeeds, "The recording needs at least 5 seconds of speech.")
    }

    func testAVoiceIsLearnedFromARecordingOfTheLibraryAndAsksAgainWhoseItIs() async throws {
        let (model, client, _) = try await opened()
        let recording = try XCTUnwrap(model.state?.recordings.first)
        model.consent = .own
        model.learn(from: recording)
        XCTAssertEqual(model.place, .new)
        XCTAssertEqual(model.name, "Alice")
        XCTAssertNil(model.consent, "the consent is asked for each learning")
        XCTAssertEqual(model.stillNeeds, "Say whose voice it is.")
        model.consent = .own
        await model.make()
        let asked = try XCTUnwrap(client.asked.first)
        XCTAssertEqual([asked.from, asked.recording], [recording.id, recording.path])
        XCTAssertFalse(asked.isFromMicrophone)
    }

    func testMeetingsAreReadOnlyWhenAskedAndTheirRecordingGoesToAServiceOnlyAfterTheYes() async throws {
        let (model, client, _) = try await opened()
        XCTAssertEqual(client.askedMeetings, [false])
        XCTAssertNil(model.meetings)
        model.go(.new)
        await model.showMeetings()
        XCTAssertEqual(client.askedMeetings.last, true)
        XCTAssertEqual(model.meetings?.own?.name, "Alice Reed")
        XCTAssertEqual(model.meetings?.people.filter { !$0.owner }.compactMap(\.closed), ["Nobody asked this person."])

        model.choose(.elevenlabs, on: true)
        await model.collectFromMeetings()
        XCTAssertNotNil(model.chosen.first { $0.sendsTo != nil }, "a service can be chosen for lines of meetings")

        client.questions = [.init(subject: "recording", id: "alice-meetings-3d4e5f", site: "elevenlabs.io", accountId: "acc_voice",
                                  title: "Send it to elevenlabs.io?", text: "What goes: 164 seconds of sound.",
                                  confirm: "Send it to elevenlabs.io", decline: "Keep it here")]
        (model.name, model.consent) = ("Alice", .own)
        await model.make()
        XCTAssertEqual(model.sendAsk?.questions.first?.site, "elevenlabs.io")
        XCTAssertEqual(client.asked, [], "nothing is made before the yes")
        model.keepItHere()
        XCTAssertNil(model.sendAsk)
        XCTAssertNotNil(model.take, "the recording stays chosen")
        XCTAssertFalse(client.calls.contains("allow elevenlabs.io"))

        await model.make()
        await model.sendIt()
        XCTAssertTrue(client.calls.contains("allow elevenlabs.io"))
        XCTAssertEqual(client.asked.count, 1, "the yes goes on without a second press")
    }

    func testARemovedRecordingLeavesTheNewVoiceToo() async throws {
        let (model, client, _) = try await opened()
        let recording = try XCTUnwrap(model.state?.recordings.first)
        model.learn(from: recording)
        await model.remove(recording)
        XCTAssertNil(model.take)
        XCTAssertEqual(client.calls.last, "remove recording \(recording.id)")
        XCTAssertEqual(model.state?.recordings.count, 1)
    }

    func testTheKeySaysWhatItLoadsAndWhereTheRecordingGoes() async throws {
        let (model, _, _) = try await opened()
        XCTAssertEqual(model.makeTitle, "Make the voice")
        model.choose(.codes, on: true)
        XCTAssertEqual(model.makeTitle, "Load 5.6 GB and make the voice")
        model.choose(.elevenlabs, on: true)
        XCTAssertEqual(model.makeTitle, "Send to elevenlabs.io and make the voice")
    }

    /// Without the service: it is off, as it is at first.
    private static func serviceOff(_ held: inout VoicesState) {
        held.ways.removeAll { $0.id == .elevenlabs }
        held.services = held.services.map { .init(provider: $0.provider, title: $0.title, site: $0.site, on: false, why: nil) }
    }

    private static func everythingHere(_ held: inout VoicesState) {
        for at in held.models[0].parts.indices {
            held.models[0].parts[at].missing = nil
            if held.models[0].parts[at].inUse != nil { held.models[0].parts[at].inUse = true }
        }
    }

    func testThePageNamesWhoLearnsAVoiceAlsoAServiceThatIsOff() async throws {
        let (on, _, _) = try await opened()
        XCTAssertEqual(on.state?.learners.map(\.title), ["ZONOS3-Mini", "ElevenLabs", "ZONOS3-Small"])
        XCTAssertEqual(on.state?.learners.map(\.ways.count), [2, 1, 0])
        let (off, client, _) = try await opened(Self.serviceOff)
        XCTAssertEqual(off.state?.learners.map(\.ways.count), [2, 0, 0])
        XCTAssertEqual(off.state?.learners.map(\.site), [nil, "elevenlabs.io", "zyphra.com"])
        off.go(.new)
        await off.set(try XCTUnwrap(off.state?.learners.last?.service), on: true)
        XCTAssertEqual(client.calls, ["zyphra true"])
        XCTAssertEqual(off.ways, [.fingerprint], "a service that is turned on is not chosen by that")
    }

    func testAServiceIsNeverChosenByItself() async throws {
        let (model, client, _) = try await opened { held in
            held.ways = held.ways.map {
                .init(id: $0.id, title: $0.title, learner: $0.learner, note: $0.note, hint: $0.hint, sendsTo: $0.sendsTo, missing: $0.missing,
                      why: $0.sendsTo == nil ? "The program that learns a voice is not on this Mac yet." : nil)
            }
        }
        XCTAssertEqual(client.held.ways.filter { $0.why == nil }.map(\.id), [.elevenlabs])
        XCTAssertEqual(model.ways, [], "a way that sends the recording away waits for a click")
        model.choose(.elevenlabs, on: true)
        await model.read()
        XCTAssertEqual(model.ways, [.elevenlabs])
    }

    func testARefusalKeepsTheRecordingAndAStopIsNoFailure() async throws {
        let (model, client, tone) = try await opened()
        model.go(.new)
        model.beginRecording(try state().speech)
        tone.speak(12)
        await model.endRecording()
        (model.name, model.consent) = ("Alice", .written)
        client.refusal = .init(message: "The recording holds only 3 s of speech.")
        await model.make()
        XCTAssertEqual(model.newNote?.words, "The voice was not made: the recording holds only 3 s of speech.")
        XCTAssertNotNil(model.newNote?.failure, "a failed action has its details")
        XCTAssertNotNil(model.take)
        XCTAssertNil(model.stillNeeds, "he can try again at once")

        (client.refusal, client.holds) = (nil, true)
        let making = Task { await model.make() }
        try await until("the voice is being made") { client.waits != nil }
        XCTAssertTrue(model.isMaking)
        await model.stopMaking()
        await making.value
        XCTAssertEqual(client.calls, ["stop"])
        XCTAssertEqual(model.newNote, .init(words: "You stopped it. No voice was made."))
        XCTAssertFalse(model.isMaking)
    }

    func testAVoiceSpeaksForAProfileAndTheReadySentenceFollowsTheLanguage() async throws {
        let (model, client, _) = try await opened()
        let voice = try XCTUnwrap(model.voice), profile = try XCTUnwrap(model.state?.profiles.first { $0.app == "grok" })
        await model.use(voice, for: profile, on: true)
        await model.use(voice, for: profile, on: false)
        XCTAssertEqual(client.calls, ["use alice-exact-1a2b3c4d grok", "use - grok"])

        XCTAssertTrue(model.sentence.hasPrefix("Ahoj"))
        model.speak(in: .en)
        XCTAssertTrue(model.sentence.hasPrefix("Hello"))
        model.sentence = "My own words."
        model.speak(in: .sk)
        await model.listen()
        XCTAssertEqual(client.calls.last, "sample alice-exact-1a2b3c4d sk My own words.")
        XCTAssertEqual(model.voiceNote?.words, "The voice did not speak: the program is not here.")

        await model.forget(voice)
        XCTAssertEqual(model.place, .voice("alice-quick-5e6f7a8b"), "the next voice shows")
    }

    func testTheCuesOfAModelAreAskedForOnce() async throws {
        let (model, client, _) = try await opened()
        try await until("the cues") { !model.cues.isEmpty }
        model.go(.voice("alice-quick-5e6f7a8b"))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(client.speakers, ["zonos3 zonos3-mini"])
        XCTAssertEqual(model.cues.prefix(3).map(\.title), ["Pause", "Tight", "Slow"])
    }

    func testCuesThatDidNotLoadSayWhyAndCanBeReadAgain() async throws {
        let (model, client, _) = try await opened(cuesRefusal: .init(message: "The service did not answer."))
        try await until("the reason") { model.cuesFailure != nil }
        XCTAssertTrue(model.cues.isEmpty)
        client.cuesRefusal = nil
        await model.readCuesAgain()
        XCTAssertNil(model.cuesFailure)
        XCTAssertFalse(model.cues.isEmpty)
    }

    func testTheMenusOfTheCuesTakeAsManyLinesAsTheyNeed() {
        let sizes = [80, 70, 90, 60, 160].map { CGSize(width: $0, height: 24) }
        let places = { (width: CGFloat) in CueLines.lines(sizes, right: [4], in: width).map { line in line.places.map { "\($0.index)@\(Int($0.x))" } } }
        XCTAssertEqual(places(600), [["0@0", "1@86", "2@162", "3@258", "4@440"]], "the keys stand at the right end")
        XCTAssertEqual(places(400), [["0@0", "1@86", "2@162", "3@258"], ["4@0"]])
        XCTAssertEqual(places(200), [["0@0", "1@86"], ["2@0", "3@96"], ["4@0"]])
        XCTAssertEqual(places(50), [["0@0"], ["1@0"], ["2@0"], ["3@0"], ["4@0"]], "one that is too wide has a line of its own")
        XCTAssertEqual(places(.infinity), [["0@0", "1@86", "2@162", "3@258", "4@330"]])
    }

    func testACueGoesToTheCursorOrAroundTheChosenWords() throws {
        let cues = try Self.cues(), text = "Ahoj, to jsem já. Uvidíme se zítra.", first = NSRange(location: 0, length: 17)
        let write = { (id: String, chosen: NSRange?) -> String? in cues.first { $0.id == id }?.edit(text, chosen: chosen)?.applied(to: text) }
        XCTAssertEqual(write("pause", NSRange(location: 17, length: 0)), "Ahoj, to jsem já. [pause 0.5s] Uvidíme se zítra.")
        XCTAssertEqual(write("whisper", first), "[whisper] Ahoj, to jsem já. [/whisper] Uvidíme se zítra.")
        XCTAssertEqual(write("whisper", NSRange(location: 17, length: 18)), "Ahoj, to jsem já. [whisper] Uvidíme se zítra.", "the end of the text ends it")
        XCTAssertEqual(write("whisper", NSRange(location: 5, length: 0)), "Ahoj, [whisper] to jsem já. Uvidíme se zítra.")
        XCTAssertEqual(write("pause", NSRange(location: 90, length: 4)), text + " [pause 0.5s] ", "a place behind the text is its end")
        XCTAssertEqual(write("pause", nil), text + " [pause 0.5s] ")
        XCTAssertEqual(write("sad", nil), "[sad] " + text)
        XCTAssertEqual(write("tight", nil), "[tight] " + text)
        for cue in cues { XCTAssertEqual(SpeechCue.plain(cue.edit(text, chosen: first)?.applied(to: text) ?? ""), text, cue.id) }

        let json = Data(#"{"id":"emphasis","group":"Words","title":"Stress","about":"","before":"*","after":"*"}"#.utf8)
        let stress = try JSONDecoder().decode(SpeechCue.self, from: json)
        XCTAssertEqual(stress.edit(text, chosen: NSRange(location: 20, length: 0))?.applied(to: text), "Ahoj, to jsem já. *Uvidíme* se zítra.", "the word at the cursor")
        XCTAssertEqual(write("pause", NSRange(location: 4, length: 0)), "Ahoj [pause 0.5s], to jsem já. Uvidíme se zítra.", "no space before the comma")
        let slow = try XCTUnwrap(cues.first { $0.id == "slow" }), sad = "[sad] " + text, length = (sad as NSString).length
        for (place, why) in [(NSRange(location: length, length: 0), "behind the last word"), (NSRange(location: 0, length: length), "all of it chosen")] {
            XCTAssertEqual(slow.edit(sad, chosen: place)?.applied(to: sad), "[sad] [slow] " + text, why)
        }
        XCTAssertEqual(slow.edit("", chosen: NSRange(location: 0, length: 0))?.applied(to: ""), "[slow] ")

        let excited = try XCTUnwrap(cues.first { $0.id == "excited" }), moved = "[slow] [sad] Ahoj, to jsem já. [/sad] Uvidíme se zítra."
        let swap = { (from: String, chosen: NSRange?) in excited.edit(from, chosen: chosen, among: cues)?.applied(to: from) }
        XCTAssertEqual(swap("[slow] " + sad, nil), "[slow] [excited] " + text, "the new mood instead of the old one")
        XCTAssertEqual(swap(moved, NSRange(location: 0, length: 37)), "[slow] [excited] Ahoj, to jsem já. [/excited] Uvidíme se zítra.", "with its end")
        XCTAssertNil(stress.edit(text, chosen: nil), "nobody stresses a whole text")
        XCTAssertNil(stress.edit("", chosen: NSRange(location: 0, length: 0)))
    }

    func testTheWordsOfATextStandWithoutItsCues() throws {
        struct Pair: Decodable { let text: String, plain: String }
        let file = Self.answer.deletingLastPathComponent().appendingPathComponent("../../cues/__fixtures__/plain.json").standardizedFileURL
        for pair in try JSONDecoder().decode([Pair].self, from: Data(contentsOf: file)) {
            XCTAssertEqual(SpeechCue.plain(pair.text), pair.plain, "the service reads \(pair.text) like this")
        }
        XCTAssertEqual(SpeechCue.opening(of: "[INFO] [sad] Sbohem."), "", "a word in brackets is spoken")
        XCTAssertEqual(SpeechCue.plain("[whisper] Já to *nikdy* neřekl. [pause 0.5s] Fakt."), "Já to nikdy neřekl. Fakt.")
        XCTAssertEqual(SpeechCue.plain("Dva * tři * čtyři."), "Dva * tři * čtyři.")
        XCTAssertEqual(SpeechCue.opening(of: "[slow] [sad] Sbohem. [normal] Ahoj."), "[slow] [sad] ")
        XCTAssertEqual(SpeechCue.opening(of: "Sbohem. [sad]"), "")
        XCTAssertEqual(SpeechCue.between("5 [pause 0.5s] 5") { $0.replacingOccurrences(of: "5", with: "pět") }, "pět [pause 0.5s] pět")
    }

    func testACueInTheFieldCanBeTakenBack() throws {
        let window = NSWindow(contentRect: NSRect(x: -4000, y: -4000, width: 300, height: 100), styleMask: .titled, backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let view = NSTextView(frame: NSRect(x: 0, y: 0, width: 300, height: 100))
        window.contentView = view
        view.allowsUndo = true
        view.string = "Ahoj. Uvidíme se."
        view.setSelectedRange(NSRange(location: 5, length: 0))
        let pause = try XCTUnwrap(Self.cues().first { $0.id == "pause" })
        CueField(view: view).write(pause.edit(view.string, chosen: view.selectedRange()))
        XCTAssertEqual(view.string, "Ahoj. [pause 0.5s] Uvidíme se.")
        XCTAssertEqual(view.selectedRange(), NSRange(location: 18, length: 0), "the cursor stands behind it")
        view.undoManager?.undo()
        XCTAssertEqual(view.string, "Ahoj. Uvidíme se.")
    }

    func testACueWrittenIntoTheFieldOfTheWindowIsTheSentenceThatIsSpoken() async throws {
        let (model, client, _) = try await opened()
        let window = VoicesWindow.makeWindow(model: model, size: VoicesRequest([]).size)
        window.orderInForSnapshot()
        defer { window.orderOut(nil) }
        model.go(.voice("alice-exact-1a2b3c4d"))
        func fields(in view: NSView) -> [NSTextField] { view.subviews.flatMap { [$0 as? NSTextField].compactMap { $0 } + fields(in: $0) } }
        let before = model.sentence
        try await until("the field") { window.contentView.map { fields(in: $0).contains { $0.isEditable && $0.stringValue == before } } == true }
        let field = try XCTUnwrap(window.contentView.flatMap { fields(in: $0).first { $0.isEditable && $0.stringValue == before } })
        XCTAssertNil(CueField.current(with: before, in: window), "no cursor stands in it")
        XCTAssertTrue(window.makeFirstResponder(field))
        let typed = try XCTUnwrap(CueField.current(with: before, in: window)), whisper = try XCTUnwrap(Self.cues().first { $0.id == "whisper" })
        typed.view.setSelectedRange(NSRange(location: 0, length: 0))
        typed.write(whisper.edit(before, chosen: typed.view.selectedRange()))
        try await until("the sentence") { model.sentence == "[whisper] " + before }
        let undo = try XCTUnwrap(typed.view.undoManager)
        undo.undo()
        try await until("the undo in the value, not only in the field") { model.sentence == before }
        undo.redo()
        try await until("the redo") { model.sentence == "[whisper] " + before }
        let pause = try XCTUnwrap(Self.cues().first { $0.id == "pause" })
        typed.write(pause.edit(typed.view.string, chosen: typed.view.selectedRange()))
        try await until("the second cue") { model.sentence.contains("[pause 0.5s]") }
        undo.undo()
        try await until("one step back takes one cue") { model.sentence == "[whisper] " + before }
        await model.listen()
        XCTAssertEqual(client.calls.last?.hasSuffix("[whisper] " + before), true)
    }

    func testTwoVoicesWithOneNameAreTypedByTheirIds() throws {
        var held = try state()
        XCTAssertEqual(held.typedName(of: held.voices[2]), "Bob")
        held.voices.append(.init(id: "bob-2", name: "bob", way: "quick", learner: "ZONOS3-Mini", provider: "zonos3", model: "zonos3-mini", language: "Czech", languageCode: .cs, learnedAt: "", heldAt: nil, canListen: true, problem: nil, canCopy: false))
        XCTAssertEqual(held.typedName(of: held.voices[2]), "bob-held-9c0d1e2f")
        held.voices.append(.init(id: "c-3", name: "bob-2", way: "quick", learner: "ZONOS3-Mini", provider: "zonos3", model: "zonos3-mini", language: "Czech", languageCode: .cs, learnedAt: "", heldAt: nil, canListen: true, problem: nil, canCopy: false))
        XCTAssertEqual(held.typedName(of: held.voices[held.voices.count - 1]), "c-3", "its name is the id of another voice")
    }

    func testTheCommandOfAVoiceIsSafeInAShell() throws {
        var now = try state()
        now.voices = ["Al $(id) \"x\"", "O'Neil", "-Alice", "=cat"].enumerated().map { at, name in
            .init(id: "v-\(at)", name: name, way: "quick", learner: "ZONOS3-Mini", provider: "zonos3", model: "zonos3-mini", language: "English", languageCode: .en, learnedAt: "", heldAt: nil, canListen: true, problem: nil, canCopy: false)
        }
        let commands = now.voices.map { now.command(for: $0) }
        XCTAssertTrue(commands[0].hasPrefix("tools say --voice 'Al $(id) \"x\"' "), commands[0])
        XCTAssertTrue(commands[1].hasPrefix("tools say --voice 'O'\\''Neil' "), commands[1])
        XCTAssertTrue(commands[2].hasPrefix("tools say --voice v-2 "), "a word with a dash in front would be an option")
        XCTAssertTrue(commands[3].hasPrefix("tools say --voice '=cat' "), "zsh reads =cat as a path")
    }

    func testAWindowThatOpensOnAVoiceKnowsItsLanguageAndItsSentence() async throws {
        let model = VoicesModel(client: try Client(state()), source: Tone(), defaults: defaults)
        model.go(.voice("alice-exact-1a2b3c4d"))
        await model.read()
        XCTAssertEqual(model.spokenLanguage, .cs)
        XCTAssertTrue(model.sentence.hasPrefix("Ahoj"))
        model.sentence = "My own words."
        await model.read()
        XCTAssertEqual(model.sentence, "My own words.")
    }

    func testAFileThatIsChosenWhileTheRecordingIsFinishedStays() async throws {
        let (model, _, tone) = try await opened()
        model.go(.new)
        model.beginRecording(try state().speech)
        tone.speak(12)
        let ending = Task { await model.endRecording() }
        try await until("the recording is over") { !model.recorder.isRecording }
        let file = URL(fileURLWithPath: "/tmp/none/talk.wav")
        model.take(file: file)
        await ending.value
        guard case .file(file, _) = model.take else { return XCTFail("the older recording took the place of the file") }
    }

    func testTheAppEndsOnlyWhenTheRecordingIsOffTheDisk() async throws {
        let (model, client, tone) = try await opened()
        model.go(.new)
        model.beginRecording(try state().speech)
        tone.speak(12)
        await model.endRecording()
        (model.name, model.consent) = ("Alice", .own)
        client.holds = true
        let making = Task { await model.make() }
        try await until("the voice is being made") { client.waits != nil }

        client.stopRefusal = .init(message: "The service is busy.")
        let refused = await model.endMaking()
        XCTAssertFalse(refused, "it is still made, so the app stays")
        XCTAssertFalse(model.isStopping)

        (client.stopRefusal, client.stopHangs) = (nil, true)
        let late = await model.endMaking(within: .milliseconds(120))
        XCTAssertFalse(late, "a stop that is not answered in time keeps the app, and the person can quit again")
        client.stopWaits?.resume()
        let ended = await model.endMaking()
        XCTAssertTrue(ended)
        XCTAssertFalse(model.isMaking)
        XCTAssertFalse(FileManager.default.fileExists(atPath: try XCTUnwrap(client.asked.last?.recording)))
        await making.value
    }

    func testTheNextVoiceOfATerminalCanBeStoppedToo() async throws {
        let (model, client, _) = try await opened()
        client.held.learning = .init(name: "Bob", words: "Learning", share: nil)
        await model.read()
        await model.stopMaking()
        XCTAssertTrue(model.isStopping)
        client.held.learning = nil
        await model.read()
        XCTAssertFalse(model.isStopping)
    }

    func testAPartIsLoadedAsHeSawItAndThenChosenAndTakenAway() async throws {
        let (model, client, _) = try await opened()
        model.go(.settings)
        func sound() throws -> VoicesState.Model.Part { try XCTUnwrap(model.state?.models.first?.parts.first { $0.id == "full-sound" }) }
        let owner = try XCTUnwrap(model.state?.models.first)
        XCTAssertEqual(try sound().missing?.size, "2.2 GB")

        client.holds = true
        let loading = Task { await model.load(try sound(), of: owner) }
        try await until("the load runs") { client.waits != nil }
        XCTAssertEqual(model.loading?.part, "full-sound")
        model.go(.new)
        XCTAssertEqual(model.stillNeeds, "Wait until “Speaks with the full-size sound” is loaded.")
        model.go(.settings)
        await model.stopLoading()
        try await loading.value
        XCTAssertEqual(model.voiceNote, .init(words: "You stopped it. Nothing was loaded."))
        XCTAssertNil(model.loading)

        (client.holds, client.refusal) = (false, .init(message: "It is 2.2 GB, and only 1.0 GB are free on this disk."))
        await model.load(try sound(), of: owner)
        XCTAssertEqual(model.voiceNote?.words, "“Speaks with the full-size sound” was not loaded: it is 2.2 GB, and only 1.0 GB are free on this disk.")
        XCTAssertNotNil(model.voiceNote?.failure)
        model.go(.new)
        XCTAssertNil(model.voiceNote, "a sentence about one page does not go with him")

        client.refusal = nil
        await model.load(try sound(), of: owner)
        XCTAssertEqual([try sound().missing == nil, try sound().inUse], [true, true])
        await model.choose(try sound(), of: owner, on: false)
        XCTAssertEqual(try sound().inUse, false)
        await model.remove(try sound(), of: owner)
        let load = "load zonos3-mini full-sound 2199903264"
        XCTAssertEqual(client.calls, [load, "stop", load, load, "choose full-sound false", "remove full-sound"])
    }

    /// A message at the foot of a page once made the content of the window as tall as the page. The list at the left was out of
    /// sight then, and so was the message.
    func testAMessageUnderALongPageLeavesTheWindowAsItIs() async throws {
        func lists(in view: NSView) -> [NSScrollView] { view.subviews.flatMap { [$0 as? NSScrollView].compactMap { $0 } + lists(in: $0) } }
        for place in [VoicesModel.Place.settings, .new] {
            let (model, client, _) = try await opened()
            let window = VoicesWindow.makeWindow(model: model, size: VoicesRequest([]).size)
            window.orderInForSnapshot()
            defer { window.orderOut(nil) }
            model.go(place)
            let content = try XCTUnwrap(window.contentView)
            try await until("the list and the page") { lists(in: content).count >= 2 }
            let size = window.frame.size
            if place == .settings {
                client.refusal = .init(message: "It is 2.2 GB, and only 1.0 GB are free on this disk.")
                let owner = try XCTUnwrap(model.state?.models.first), part = try XCTUnwrap(owner.parts.first { $0.missing != nil })
                await model.load(part, of: owner)
                XCTAssertNotNil(model.voiceNote?.failure)
            } else {
                model.pretend(.failed)
                XCTAssertNotNil(model.newNote?.failure)
            }
            try await Task.sleep(for: .milliseconds(600))
            XCTAssertEqual(window.frame.size, size, "\(place)")
            // A scroll view inside another one moves with its page; the outer ones stand in the window.
            for list in lists(in: content) where list.enclosingScrollView == nil {
                let stands = list.convert(list.bounds, to: content)
                XCTAssertTrue(content.bounds.insetBy(dx: -1, dy: -1).contains(stands), "\(place): \(stands) in \(content.bounds)")
            }
        }
    }

    func testAnAnswerFromBeforeALoadKeepsItsStopButton() async throws {
        let (model, client, _) = try await opened()
        let owner = try XCTUnwrap(model.state?.models.first)
        client.holds = true
        let loading = Task { await model.load(owner.parts[1], of: owner) }
        try await until("the load runs") { client.waits != nil }
        XCTAssertNil(client.held.loading)
        await model.read()
        XCTAssertEqual(model.loading?.part, "full-sound")
        await model.stopLoading()
        await loading.value
        XCTAssertNil(model.loading)
        XCTAssertEqual(client.calls.last, "stop")
    }

    func testALoadNeverKeepsTheAppWhenItIsStopped() async throws {
        let (model, client, _) = try await opened()
        let owner = try XCTUnwrap(model.state?.models.first), part = owner.parts[1]
        client.holds = true
        let loading = Task { await model.load(part, of: owner) }
        try await until("the load runs") { client.waits != nil }
        XCTAssertTrue(model.isLoading, "the process stays for it when the window is closed")
        let ended = await model.endMaking()
        XCTAssertTrue(ended)
        XCTAssertEqual(client.calls.last, "stop")
        await loading.value
        XCTAssertFalse(model.isLoading)
    }

    func testAWindowWithARecordingAsksBeforeItCloses() async throws {
        let (model, _, tone) = try await opened()
        let window = VoicesWindow(model: model)
        XCTAssertFalse(window.losesRecording)
        model.beginRecording(try state().speech)
        XCTAssertTrue(window.losesRecording)
        tone.speak(12)
        await model.endRecording()
        XCTAssertTrue(window.losesRecording)
        model.dropTake()
        XCTAssertFalse(window.losesRecording)
        XCTAssertEqual(window.menu().items.compactMap(\.submenu?.title), ["GenesisTools", "File", "Edit", "Window"])
    }

    func testASentenceOfAMacVoiceNamesItsWords() throws {
        let names = [("Zuzana", "cs.zuzana"), ("Laura", "sk.laura"), ("Laurent", "fr.laurent")]
        XCTAssertEqual(SpeakFileRequest.voice(named: "Zuzana", in: names), "cs.zuzana")
        XCTAssertEqual(SpeakFileRequest.voice(named: "Laura (Slovak (Slovakia))", in: names), "sk.laura", "the name that `say` lists")
        XCTAssertNil(SpeakFileRequest.voice(named: "Alice", in: names))
        XCTAssertNotNil(SpeakFileRequest(["--voice", "Zuzana", "--text", "Ahoj", "--into", "/tmp/a.aiff"]))
        XCTAssertNil(SpeakFileRequest(["--voice", "Zuzana", "--text", "Ahoj"]), "no file")
        XCTAssertNil(SpeakFileRequest(["--voice", "Zuzana", "--text", "Ahoj", "--into", "/tmp/a.aiff", "--loud"]))

        // Ten samples a second at 100: "Ahoj," speaks for 0.5 s, then a pause, then "ty" to the end.
        let samples = [Float](repeating: 0.4, count: 50) + [Float](repeating: 0, count: 50) + [Float](repeating: -0.4, count: 30)
        let words = SpokenSound.words("Ahoj, ty", starts: [(NSRange(location: 6, length: 2), 100), (NSRange(location: 0, length: 5), 0), (NSRange(location: 90, length: 5), 10)], samples: samples, rate: 100)
        XCTAssertEqual(words.map(\.word), ["Ahoj,", "ty"])
        XCTAssertEqual(words.map(\.start), [0, 1])
        XCTAssertEqual(words.map(\.end), [0.55, 1.3], "a word ends with its voice and not with the pause")
    }

    func testTheRequestReadsItsWords() {
        XCTAssertEqual(VoicesRequest(["--voices", "--place", "voice:alice"]).place, .voice("alice"))
        XCTAssertEqual(VoicesRequest(["--voices", "--place", "recordings"]).place, .recordings)
        XCTAssertEqual(VoicesRequest(["--voices", "--place", "settings", "--no-activate"]).activates, false)
        XCTAssertNil(VoicesRequest(["--voices", "--snapshot"]).snapshot)
        XCTAssertEqual(VoicesState.Language.preferred(["de-CZ", "sk-CZ", "en-US"]), .sk)
        XCTAssertEqual(VoicesState.Language.preferred(["de-CZ"]), .en)
    }

    /// Pictures of the window in its states, for VOICES_PICTURES=<folder>. Nothing is on the screen.
    func testPictures() async throws {
        guard let folder = ProcessInfo.processInfo.environment["VOICES_PICTURES"] else { throw XCTSkip("pictures, for VOICES_PICTURES=<folder>") }
        let all: [(String, VoicesModel.Place, VoicesRequest.Show?)] = [
            ("voice", .voice("alice-exact-1a2b3c4d"), nil), ("voice-no-cues", .voice("alice-exact-1a2b3c4d"), nil), ("voice-held", .voice("bob-held-9c0d1e2f"), nil), ("models", .settings, nil), ("models-all", .settings, nil),
            ("models-loading", .settings, .loading), ("new", .new, nil), ("new-service-off", .new, nil), ("recordings", .recordings, nil),
            ("new-recording", .new, .recording), ("new-taken", .new, .taken), ("new-making", .new, .making), ("new-failed", .new, .failed),
        ]
        let rented: [(String, String, String)] = [
            ("copy-asleep", "asleep", Self.asleepWords), ("copy-starts", "starts", "The GPU starts: 20 s of about 65 s"),
            ("copy-awake", "awake", "Awake until 22:41. $3.33 of $30.00 used this month."),
            ("copy-limit", "limit", "At its limit. $29.90 of $30.00 used this month."), ("copy-not-set-up", "not-set-up", "Not set up."),
        ]
        for (name, now, words) in rented {
            for look in ["dark", "light"] {
                let (model, _, _) = try await opened { Self.makeRented(&$0, now, words: words) }
                let window = VoicesWindow.makeWindow(model: model, size: VoicesRequest([]).size)
                window.appearance = NSAppearance(named: look == "light" ? .aqua : .darkAqua)
                window.orderInForSnapshot()
                if now == "starts" { model.pretend(waking: .init(name: "alice-exact-1a2b3c4d", words: words, share: 0.3)) }
                try await Task.sleep(for: .milliseconds(700))
                try await save(window, "\(name)-\(look)", in: folder)
            }
        }
        for look in ["dark", "light"] {
            let (model, _, _) = try await opened { $0.voices[0].canCopy = true }
            let window = VoicesWindow.makeWindow(model: model, size: NSSize(width: 860, height: 900))
            window.appearance = NSAppearance(named: look == "light" ? .aqua : .darkAqua)
            window.orderInForSnapshot()
            try await Task.sleep(for: .milliseconds(700))
            try await save(window, "voice-can-copy-\(look)", in: folder)

            await model.askCopy(try XCTUnwrap(model.voice))
            let sheet = try XCTUnwrap(model.copySheet)
            model.copySheet = nil
            let host = NSHostingView(rootView: GpuCopySheet(model: model, sheet: sheet).background(Color(nsColor: .windowBackgroundColor)))
            host.frame = CGRect(origin: .zero, size: host.fittingSize)
            let alone = NSWindow(contentRect: host.frame, styleMask: [.titled], backing: .buffered, defer: false)
            alone.isReleasedWhenClosed = false
            alone.appearance = window.appearance
            alone.contentView = host
            alone.orderInForSnapshot()
            try await Task.sleep(for: .milliseconds(500))
            try await save(alone, "copy-sheet-\(look)", in: folder)
        }
        for (name, place, show) in all {
            for (look, size) in [("dark", VoicesRequest([]).size), ("light", VoicesWindow.minimumSize)] {
                let isTall = name == "new-service-off" || name.hasPrefix("models-")
                let refusal = name == "voice-no-cues" ? AreaAnswer.Refusal(message: "The service did not answer.") : nil
                let (model, _, _) = try await opened(cuesRefusal: refusal) { if name == "new-service-off" { Self.serviceOff(&$0) } else if name == "models-all" { Self.everythingHere(&$0) } }
                let window = VoicesWindow.makeWindow(model: model, size: isTall ? NSSize(width: 860, height: 1180) : size)
                window.appearance = NSAppearance(named: look == "light" ? .aqua : .darkAqua)
                window.orderInForSnapshot()
                model.language = .cs
                model.go(place)
                model.pretend(show)
                try await Task.sleep(for: .milliseconds(700))
                try await save(window, "\(name)-\(look)", in: folder)
            }
        }
    }

    private func save(_ window: NSWindow, _ name: String, in folder: String) async throws {
        let captured = await WindowSnapshot.capture(window)
        let capture = try XCTUnwrap(captured)
        try XCTUnwrap(capture.image.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name).png"))
        window.orderOut(nil)
    }
}

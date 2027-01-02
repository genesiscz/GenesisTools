import AVFoundation
@testable import GenesisKit
import Speech
import SwiftUI
import XCTest

/// No microphone, no speech grant and no screen: sound is generated, and recognition is a fake that is told what it heard.
@MainActor
final class WakeFakeSource: CompanionAudioSource {
    private(set) var starts = 0
    private(set) var running = false
    private var deliver: ((AVAudioPCMBuffer) -> Void)?
    var deviceLabel: String { "fake" }
    var fails = false
    var configurationChanged: (@MainActor () -> Void)?

    func start(onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws -> AVAudioFormat {
        if fails { throw CompanionSpeechError.recognizerUnavailable }
        starts += 1
        running = true
        deliver = onBuffer
        return WakeSound.format
    }

    func stop() {
        running = false
        deliver = nil
    }

    /// Feeds buffers while the microphone is open, as a tap would.
    func play(_ buffers: [AVAudioPCMBuffer]) {
        for buffer in buffers { deliver?(buffer) }
    }
}

final class WakeFakeRecognition: WakeRecognition, @unchecked Sendable {
    private(set) var frames = 0
    private(set) var ended = false
    private(set) var cancelled = false
    var heard: (@MainActor (String, [WakeSegment]) -> Void)?
    var over: (@MainActor (Bool) -> Void)?

    @MainActor
    func hear(_ text: String, _ words: [WakeSegment] = []) { heard?(text, words) }

    @MainActor
    func finish(failed: Bool = false) { over?(failed) }

    func append(_ buffer: AVAudioPCMBuffer) { frames += Int(buffer.frameLength) }
    func end() { ended = true }
    func cancel() { cancelled = true }
}

@MainActor
final class WakeFakeRecognizer: WakeRecognizing {
    var onDevice = ["en-US"]
    var fails = false
    private(set) var sessions: [WakeFakeRecognition] = []

    func supportsOnDevice(_ localeIdentifier: String) -> Bool { onDevice.contains(localeIdentifier) }

    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String, [WakeSegment]) -> Void,
               ended: @escaping @MainActor (Bool) -> Void) throws -> WakeRecognition {
        if fails { throw CompanionSpeechError.recognizerUnavailable }
        let session = WakeFakeRecognition()
        session.heard = heard
        session.over = ended
        sessions.append(session)
        return session
    }
}

@MainActor
final class WakeFakeSystem: WakeSystem {
    var conditions = WakeConditions() {
        didSet { if started { onChange?() } }
    }

    var onChange: (() -> Void)?
    private(set) var started = false

    func start() { started = true }
    func stop() { started = false }
}

/// A clock and a pause that a test moves by hand.
@MainActor
final class WakeFakeClock {
    var now: TimeInterval = 0
    private(set) var pauses: [TimeInterval] = []
    private var pending: (@MainActor () -> Void)?

    func later(_ seconds: TimeInterval, _ work: @escaping @MainActor () -> Void) -> () -> Void {
        pauses.append(seconds)
        pending = work
        return { [weak self] in MainActor.assumeIsolated { self?.pending = nil } }
    }

    var isWaiting: Bool { pending != nil }

    func pass() {
        let work = pending
        pending = nil
        work?()
    }
}

/// The words of "hey genesis call" with times, in seconds of the sound fed.
func wakeWords(end: Double, duration: Double = 0.4) -> [WakeSegment] {
    [WakeSegment(text: "Hey", start: end - 2 * duration, duration: duration),
     WakeSegment(text: "Genesis,", start: end - duration, duration: duration),
     WakeSegment(text: "call", start: end, duration: duration)]
}

enum WakeSound {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1)!
    static let frames = 4_800

    /// A 220 Hz tone of the given RMS, in tap-sized buffers of 0.1 s. Level 0 is digital silence.
    static func tone(rms: Float, seconds: Double) -> [AVAudioPCMBuffer] {
        let amplitude = rms * Float(2).squareRoot()
        return (0..<Int((seconds * 10).rounded())).map { index in
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
            buffer.frameLength = AVAudioFrameCount(frames)
            let data = buffer.floatChannelData![0]
            for i in 0..<frames {
                data[i] = amplitude * sin(Float(index * frames + i) * 2 * .pi * 220 / 48_000)
            }
            return buffer
        }
    }

    static func write(_ buffers: [AVAudioPCMBuffer], to url: URL) throws {
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        for buffer in buffers { try file.write(from: buffer) }
    }

    static func silence(_ seconds: Double) -> [AVAudioPCMBuffer] { tone(rms: 0.001, seconds: seconds) }
    static func speech(_ seconds: Double) -> [AVAudioPCMBuffer] { tone(rms: 0.08, seconds: seconds) }
}

final class WakeSoundGateTests: XCTestCase {
    private func run(_ gate: inout WakeSoundGate, _ buffers: [AVAudioPCMBuffer]) -> [WakeSoundGate.Change] {
        buffers.map { gate.process(rms: WakeAudioPipe.rms($0), seconds: Double($0.frameLength) / 48_000) }
            .filter { $0 != .none }
    }

    func testSilenceNeverOpens() {
        var gate = WakeSoundGate()
        XCTAssertEqual(run(&gate, WakeSound.silence(30)), [])
        XCTAssertFalse(gate.isOpen)
    }

    func testADoorSlamDoesNotOpen() {
        var gate = WakeSoundGate()
        let slam = WakeSound.tone(rms: 0.5, seconds: 0.1)
        XCTAssertEqual(run(&gate, WakeSound.silence(2) + slam + WakeSound.silence(3)), [])
    }

    func testSpeechOpensHoldsThroughAPauseAndCloses() {
        var gate = WakeSoundGate()
        let changes = run(&gate, WakeSound.silence(2) + WakeSound.speech(0.6) + WakeSound.silence(0.5)
            + WakeSound.speech(0.6) + WakeSound.silence(3))
        XCTAssertEqual(changes, [.opened, .closed])
    }

    /// A fan or a crowd at a level that would be speech in a quiet room: the floor takes it in.
    func testALoudRoomStaysClosedAndSpeechAboveItStillOpens() {
        var gate = WakeSoundGate()
        let room = WakeSound.tone(rms: 0.05, seconds: 20)
        XCTAssertEqual(run(&gate, room), [])
        XCTAssertEqual(run(&gate, WakeSound.tone(rms: 0.25, seconds: 0.5)), [.opened])
        XCTAssertEqual(run(&gate, WakeSound.tone(rms: 0.05, seconds: 3)), [.closed])
    }

    func testANoiseThatStaysEndsAnOpenGate() {
        var gate = WakeSoundGate()
        let changes = run(&gate, WakeSound.silence(2) + WakeSound.tone(rms: 0.05, seconds: 60))
        XCTAssertEqual(changes, [.opened, .closed])
    }
}

final class WakePhraseTests: XCTestCase {
    /// The sentences of `src/utils/ai/stt/stt.test.ts` and of `tools jev wake test`.
    func testTheSentencesOfTheTypeScriptMatcher() {
        XCTAssertEqual(WakePhrase.remainder(after: "hey jev", in: "Hey Jev, press seven"), "press seven")
        XCTAssertEqual(WakePhrase.remainder(after: "jev", in: "please jev go back"), "go back")
        XCTAssertNil(WakePhrase.remainder(after: "hey jev", in: "nothing here"))
        XCTAssertEqual(WakePhrase.remainder(after: "hey jeff", in: "hey jeff, go back"), "go back")
        XCTAssertNil(WakePhrase.remainder(after: "hey jev", in: "the jev report is late"))
        XCTAssertEqual(WakePhrase.remainder(after: "ok genesis", in: "ok genesis close the tab"), "close the tab")
        XCTAssertNil(WakePhrase.remainder(after: "hey jev", in: "press seven"))
    }

    func testAPhraseInsideASentenceAndNearMisses() {
        XCTAssertEqual(WakePhrase.remainder(after: "hey genesis", in: "so I said Hey, Genesis. open it"), "open it")
        XCTAssertEqual(WakePhrase.remainder(after: "hey genesis", in: "hey genesis"), "")
        for miss in ["hey genesys", "they genesis", "hey genesisX", "genesis hey", "hey the genesis"] {
            XCTAssertNil(WakePhrase.remainder(after: "hey genesis", in: miss), miss)
        }
    }

    func testStripKeepsTheTextsOwnCapitalsAndPunctuation() {
        XCTAssertEqual(WakePhrase.strip("hey genesis", from: "Hey Genesis, Call Anna at 5 p.m."), "Call Anna at 5 p.m.")
        XCTAssertEqual(WakePhrase.strip("hey genesis", from: "Hey genesis"), "")
        XCTAssertEqual(WakePhrase.strip("hey genesis", from: "Call Anna."), "Call Anna.")
    }
}

final class WakePipeTests: XCTestCase {
    /// Buffers whose samples are their own position, so a cut shows which moment it starts at.
    private func counted(_ seconds: Double) -> [AVAudioPCMBuffer] {
        var position = 0
        return WakeSound.speech(seconds).map { buffer in
            for i in 0..<Int(buffer.frameLength) {
                buffer.floatChannelData![0][i] = Float(position) / 1_000_000
                position += 1
            }
            return buffer
        }
    }

    func testTheHandOverStartsAtTheAskedSample() {
        let pipe = WakeAudioPipe()
        for buffer in counted(2) { pipe.process(buffer) }
        let held = pipe.close(from: 50_000)
        XCTAssertEqual(held.first?.floatChannelData![0][0], Float(50_000) / 1_000_000)
        XCTAssertEqual(held.reduce(0) { $0 + Int($1.frameLength) }, 96_000 - 50_000)
    }

    func testWithoutAPositionNothingIsHandedOverAndTheRingIsGone() {
        let pipe = WakeAudioPipe()
        for buffer in WakeSound.speech(2) { pipe.process(buffer) }
        XCTAssertTrue(pipe.close().isEmpty)
        XCTAssertTrue(pipe.close(from: 0).isEmpty, "close keeps no sound")
    }

    func testTheEndOfThePhraseIsReadFromUsableTimesOnly() {
        func end(_ words: [WakeSegment], fed: Double = 3) -> Double? {
            WakePhrase.end(of: "hey genesis", in: words, fed: fed)
        }
        XCTAssertEqual(end(wakeWords(end: 1.5)) ?? 0, 1.5, accuracy: 1e-9)
        let zeros = wakeWords(end: 1.5).map { WakeSegment(text: $0.text, start: 0, duration: 0) }
        XCTAssertNil(end(zeros), "a partial result carries no time")
        XCTAssertNil(end(wakeWords(end: 1.5), fed: 20), "a time far behind the sound counts from another start")
        XCTAssertNil(end(wakeWords(end: 5)), "a time after the sound fed is no time")
        XCTAssertNil(end([WakeSegment(text: "hey genesis call", start: 0.2, duration: 1.5)]),
                     "one time for the phrase and the next word says nothing about the phrase")
        XCTAssertNil(end([]))
    }

    func testATurnsTextLosesThePhraseAtItsStartAndNothingElse() {
        func strip(_ text: String) -> String { WakePhrase.strip("hey genesis", from: text) }
        XCTAssertEqual(strip("Hey Genesys, call Anna."), "call Anna.")
        XCTAssertEqual(strip("Write hey genesis on the box."), "Write hey genesis on the box.")
        XCTAssertEqual(strip("Hey Genesis, write hey genesis on the box."), "write hey genesis on the box.")
        XCTAssertEqual(strip("Genesis, call Anna."), "call Anna.")
        XCTAssertEqual(strip("Genesys call Anna."), "call Anna.")
        XCTAssertEqual(strip("The genesis of it."), "The genesis of it.")
        XCTAssertEqual(strip("Call Anna."), "Call Anna.")
        XCTAssertEqual(WakePhrase.strip("ok my genesis", from: "My genesis, call Anna."), "call Anna.")
        XCTAssertEqual(WakePhrase.strip("genesis", from: "Genesis, call Anna."), "call Anna.")
        XCTAssertEqual(WakePhrase.strip("note", from: "Vote for this proposal."), "Vote for this proposal.")
    }
}

@MainActor
final class WakeListenerTests: XCTestCase {
    private let source = WakeFakeSource()
    private let recognizer = WakeFakeRecognizer()
    private let system = WakeFakeSystem()
    private var permitted = true
    private var chimes = 0
    private var microphoneOpenAtTurn: Bool?
    private var turns: [[AVAudioPCMBuffer]] = []
    private let clock = WakeFakeClock()

    private func listener(_ change: (inout WakeSettings) -> Void = { _ in }) -> WakeListener {
        let listener = WakeListener(source: source, recognizer: recognizer, system: system,
                                    permitted: { self.permitted }, chime: { self.chimes += 1 },
                                    later: clock.later, now: { self.clock.now })
        listener.heard = { audio, _ in
            self.turns.append(audio)
            self.microphoneOpenAtTurn = self.source.running
        }
        var settings = WakeSettings()
        settings.enabled = true
        change(&settings)
        listener.apply(settings)
        return listener
    }

    private func frames(_ audio: [AVAudioPCMBuffer]) -> Int { audio.reduce(0) { $0 + Int($1.frameLength) } }

    func testOnlyTheSoundAfterThePhraseIsHandedOver() {
        let listener = listener()
        source.play(WakeSound.silence(8) + WakeSound.speech(1.5))
        let session = recognizer.sessions[0]
        session.hear("hey genesis call", wakeWords(end: 1.2))
        XCTAssertEqual(Double(frames(turns[0])), Double(session.frames) - 1.2 * 48_000, accuracy: 1)
        XCTAssertNotNil(listener.phraseEndSecond)
    }

    /// A partial result has no times: the listener ends the audio and waits for the last one, which has them.
    func testAHitWithoutTimesWaitsForTheLastResultAndCutsThere() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1.5))
        let session = recognizer.sessions[0]
        let fed = session.frames
        session.hear("hey genesis")
        XCTAssertTrue(session.ended)
        XCTAssertEqual(turns.count, 0)
        XCTAssertEqual(listener.status.state, .heard)
        XCTAssertEqual(chimes, 1)
        source.play(WakeSound.speech(0.5))
        XCTAssertEqual(session.frames, fed, "nothing more is fed")
        XCTAssertEqual(recognizer.sessions.count, 1)
        session.hear("hey genesis call", wakeWords(end: 1.2))
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(chimes, 1)
        XCTAssertEqual(Double(frames(turns[0])), Double(fed) - 1.2 * 48_000 + 24_000, accuracy: 1)
        XCTAssertNotNil(listener.phraseEndSecond)
    }

    func testWithoutUsableTimesOnlyTheSoundFromTheHitOnLeaves() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1.5))
        recognizer.sessions[0].hear("hey genesis")
        source.play(WakeSound.speech(0.5))
        recognizer.sessions[0].finish()
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(frames(turns[0]), 24_000, "the half second since the hit, nothing from before it")
        XCTAssertNil(listener.phraseEndSecond)
    }

    func testALastResultThatNeverComesStillStartsTheTurn() {
        let listener = listener()
        defer { listener.stop() }
        source.play(WakeSound.silence(1) + WakeSound.speech(1.5))
        recognizer.sessions[0].hear("hey genesis")
        XCTAssertEqual(clock.pauses, [WakeListener.finalWait])
        clock.pass()
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(frames(turns[0]), 0)
    }

    func testARecognitionThatDoesNotStartRestsAndTriesAgainWithAGrowingPause() {
        let listener = listener()
        recognizer.fails = true
        for _ in 0..<3 {
            source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
            XCTAssertEqual(listener.status, WakeStatus(.resting, reason: WakeRest.recognitionFailed.sentence))
            XCTAssertFalse(source.running)
            system.conditions.onBattery = false
            XCTAssertFalse(source.running, "another event does not cut the pause short")
            clock.pass()
            XCTAssertTrue(source.running)
        }
        XCTAssertEqual(clock.pauses, [1, 2, 4])
        recognizer.fails = false
        source.play(WakeSound.silence(3) + WakeSound.speech(0.5))
        recognizer.sessions[0].hear("good morning")
        recognizer.sessions[0].finish()
        recognizer.fails = true
        source.play(WakeSound.silence(3) + WakeSound.speech(0.5))
        XCTAssertEqual(clock.pauses.last, 1, "a recognition that came to its end ends the row")
    }

    func testWordsBeforeEachFailureDoNotHoldOffThePause() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
        for _ in 0..<4 {
            recognizer.sessions.last?.hear("and then")
            recognizer.sessions.last?.finish(failed: true)
        }
        XCTAssertEqual(listener.status, WakeStatus(.resting, reason: WakeRest.recognitionFailed.sentence))
        XCTAssertEqual(recognizer.sessions.count, 4)
        XCTAssertEqual(listener.recognitionsFailed, 4)
    }

    func testARecognitionThatWorkedForAWhileAndThenFailsIsNoReasonToRest() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
        for _ in 0..<6 {
            recognizer.sessions.last?.hear("and then we went home")
            source.play(WakeSound.speech(10))
            recognizer.sessions.last?.finish(failed: true)
        }
        XCTAssertEqual(listener.status.state, .listening)
        XCTAssertTrue(clock.pauses.isEmpty)
    }

    func testARecognitionThatFailsAfterItsStartRestsTooAndSaysWhy() {
        let listener = listener()
        for round in 1...3 {
            source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
            for _ in 0..<4 { recognizer.sessions.last?.finish(failed: true) }
            XCTAssertEqual(listener.status, WakeStatus(.resting, reason: WakeRest.recognitionFailed.sentence))
            XCTAssertFalse(source.running)
            XCTAssertEqual(recognizer.sessions.count, round * 4)
            clock.pass()
            XCTAssertTrue(source.running)
        }
        XCTAssertEqual(clock.pauses, [1, 2, 4])
    }

    func testOneFailedRecognitionAndSoundWithNoWordsAreNoReasonToRest() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
        for failed in [true, true, true, false, true, true, true] {
            recognizer.sessions.last?.finish(failed: failed)
            source.play(WakeSound.silence(3) + WakeSound.speech(0.5))
        }
        XCTAssertEqual(listener.status.state, .listening)
        XCTAssertTrue(clock.pauses.isEmpty)
    }

    func testAMicrophoneThatDoesNotOpenIsTriedAgainLater() {
        source.fails = true
        let listener = listener()
        XCTAssertEqual(listener.status.reason, WakeRest.microphoneFailed.sentence)
        clock.pass()
        XCTAssertEqual(clock.pauses, [1, 2])
        source.fails = false
        clock.pass()
        XCTAssertEqual(listener.status.state, .listening)
        XCTAssertFalse(clock.isWaiting)
    }

    func testAChangedAudioEngineOpensTheMicrophoneAgain() {
        let listener = listener()
        source.configurationChanged?()
        XCTAssertFalse(source.running)
        XCTAssertEqual(listener.status.reason, WakeRest.microphoneChanged.sentence)
        clock.pass()
        XCTAssertEqual(source.starts, 2)
        XCTAssertEqual(listener.status.state, .listening)
        source.configurationChanged?()
        clock.pass()
        XCTAssertEqual(clock.pauses, [1, 2], "an engine that changes at once is tried less often")
        clock.now = 60
        source.configurationChanged?()
        XCTAssertEqual(clock.pauses.last, 1)
    }

    func testOffOpensNothingAndTurningItOffClosesAtOnce() {
        let listener = listener { $0.enabled = false }
        XCTAssertEqual(listener.status, .off)
        XCTAssertEqual(source.starts, 0)
        XCTAssertFalse(system.started, "off watches nothing")
        var settings = WakeSettings()
        settings.enabled = true
        listener.apply(settings)
        XCTAssertTrue(source.running)
        source.play(WakeSound.silence(1) + WakeSound.speech(0.5))
        XCTAssertEqual(recognizer.sessions.count, 1)
        settings.enabled = false
        listener.apply(settings)
        XCTAssertFalse(source.running)
        XCTAssertTrue(recognizer.sessions[0].cancelled)
        XCTAssertFalse(system.started)
        XCTAssertEqual(listener.status, .off)
    }

    func testSilenceCostsNoRecognition() {
        let listener = listener()
        source.play(WakeSound.silence(60))
        XCTAssertEqual(recognizer.sessions.count, 0)
        XCTAssertEqual(listener.status.state, .listening)
    }

    func testEveryRestClosesTheMicrophoneSaysWhyAndEnds() {
        let listener = listener()
        let cases: [(WakeRest, (inout WakeConditions) -> Void)] = [
            (.locked, { $0.locked = true }),
            (.asleep, { $0.asleep = true }),
            (.call, { $0.otherAppUsesMicrophone = true }),
            (.microphoneUseUnknown, { $0.otherAppUsesMicrophone = nil }),
            (.battery, { $0.onBattery = true }),
        ]
        for (rest, change) in cases {
            change(&system.conditions)
            XCTAssertEqual(listener.status, WakeStatus(.resting, reason: rest.sentence))
            XCTAssertFalse(source.running, rest.sentence)
            system.conditions = WakeConditions()
            XCTAssertEqual(listener.status.state, .listening, "starts again by itself after: \(rest.sentence)")
            XCTAssertTrue(source.running)
        }
        listener.setDictation(off: nil, turnRunning: true)
        XCTAssertEqual(listener.status.reason, WakeRest.turn.sentence)
        XCTAssertFalse(source.running)
        listener.setDictation(off: "Voice Notes is recording.", turnRunning: false)
        XCTAssertEqual(listener.status.reason, "Voice Notes is recording.")
        listener.setDictation(off: nil, turnRunning: false)
        XCTAssertTrue(source.running)
    }

    func testBatteryCountsOnlyWhenTheSettingSaysSo() {
        system.conditions.onBattery = true
        let listener = listener { $0.restOnBattery = false }
        XCTAssertEqual(listener.status.state, .listening)
    }

    func testMissingGrantsAndAMicrophoneThatDoesNotOpen() {
        permitted = false
        let listener = listener()
        XCTAssertEqual(listener.status.reason, WakeRest.permission.sentence)
        XCTAssertEqual(source.starts, 0)
        permitted = true
        source.fails = true
        listener.apply(listener.settings)
        XCTAssertEqual(listener.status.reason, WakeRest.microphoneFailed.sentence)
        XCTAssertFalse(listener.microphoneOpen)
    }

    func testALanguageWithoutAnOnDeviceModelNeverOpensTheMicrophone() {
        let listener = listener { $0.localeIdentifier = "cs-CZ" }
        XCTAssertEqual(listener.status.reason, WakeRest.language("cs-CZ").sentence)
        XCTAssertTrue(listener.status.reason?.hasPrefix("Czech (Czechia) has no") == true)
        XCTAssertEqual(source.starts, 0)
        XCTAssertEqual(recognizer.sessions.count, 0)
    }

    func testAnotherInputDeviceReopensTheMicrophone() {
        let listener = listener()
        system.conditions.inputDevice = 7
        XCTAssertEqual(source.starts, 2)
        XCTAssertEqual(listener.status.state, .listening)
    }

    /// A recorded sentence, played through gate and ring into the recognizer.
    func testASentenceStartsOneTurnAndOnlyOne() {
        let listener = listener()
        source.play(WakeSound.silence(8) + WakeSound.speech(1.5))
        let session = recognizer.sessions[0]
        XCTAssertGreaterThan(session.frames, Int(1.5 * 48_000), "the recognizer also got the lead before the gate opened")
        session.hear("hey")
        session.hear("hey genesis")
        session.hear("hey genesis open the notes")
        session.finish()
        session.finish()
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(chimes, 1)
        XCTAssertEqual(microphoneOpenAtTurn, false, "the microphone is closed before the turn opens its own")
        XCTAssertEqual(listener.status.state, .listening, "no turn ran here, so it listens again")
        let held = turns[0].reduce(0) { $0 + Int($1.frameLength) }
        XCTAssertLessThanOrEqual(held, Int((WakeAudioPipe.ringSeconds + 0.2) * 48_000), "never more than the ring")
    }

    func testOtherWordsAndAClosedGateStartNothing() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        recognizer.sessions[0].hear("they genesis report is late")
        source.play(WakeSound.silence(2))
        XCTAssertTrue(recognizer.sessions[0].ended)
        XCTAssertEqual(turns.count, 0)
        // The last result comes after the gate closed and still counts.
        recognizer.sessions[0].hear("hey genesis")
        recognizer.sessions[0].finish()
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(listener.status.state, .listening)
    }

    func testATaskThatEndsByItselfIsRestartedAFewTimesOnly() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        for index in 0..<6 where index < recognizer.sessions.count { recognizer.sessions[index].finish() }
        XCTAssertEqual(recognizer.sessions.count, 4)
        XCTAssertEqual(listener.recognitionsBegun, 4)
    }

    func testLongSpeechKeepsBeingHeard() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        for index in 0..<8 {
            recognizer.sessions[index].hear("and then we went home")
            recognizer.sessions[index].finish()
        }
        XCTAssertEqual(listener.recognitionsBegun, 9, "a talk of many minutes is no reason to stop listening")
        recognizer.sessions[8].hear("hey genesis")
        recognizer.sessions[8].finish()
        XCTAssertEqual(turns.count, 1)
    }
}

/// The door the listener uses is dictation's own.
@MainActor
final class WakeTurnTests: XCTestCase {
    private var directory: URL!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("wake-\(UUID().uuidString)")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    /// A dictation owner on a folder of its own: no hotkey, no pill, no recognizer.
    private func dictation() -> FlowSession {
        let session = FlowSession(store: FlowStore(directory: directory.appendingPathComponent("flow"), writesEnabled: true))
        session.configuration = FlowFocusConfiguration(directory: directory)
        session.preRollEffect = { _ in }
        session.hotkeyBindingEffect = {}
        session.pillEffect = { _ in }
        session.accessibilityTrustEffect = { true }
        session.recognitionStartEffect = {}
        session.start()
        session.setLabEnabled(true)
        return session
    }

    func testAHeardPhraseStartsTheDictationTurnAndTypesWithoutThePhrase() async throws {
        let source = WakeFakeSource()
        let recognizer = WakeFakeRecognizer()
        let system = WakeFakeSystem()
        let session = dictation()
        var starts = 0
        session.recognitionStartEffect = { starts += 1 }
        var typed: [String] = []
        session.injectEffect = { typed.append($0); return .injected }
        var settings = WakeSettings()
        settings.enabled = true
        session.attachWake(settings: settings, listener: WakeListener(
            source: source, recognizer: recognizer, system: system, permitted: { true }, chime: {}))
        XCTAssertEqual(session.wakeStatus.state, .listening)

        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        recognizer.sessions[0].hear("hey genesis call Anna")
        recognizer.sessions[0].hear("hey genesis call Anna")
        XCTAssertEqual(starts, 0, "the times of the words are still to come")
        recognizer.sessions[0].finish()
        XCTAssertEqual(starts, 1)
        XCTAssertEqual(session.phase, .listening)
        XCTAssertEqual(session.wakeStatus.state, .heard)
        XCTAssertFalse(source.running)
        XCTAssertTrue(session.takeTurnPreRoll().isEmpty, "no time for the phrase, so no held sound")

        await session.completeTurn(raw: "Hey Genesis, call Anna.")
        XCTAssertEqual(typed, ["call Anna."])
        XCTAssertEqual(session.phase, .idle)
        XCTAssertEqual(session.wakeStatus.state, .listening)
        session.stop()
        XCTAssertFalse(source.running)
        XCTAssertEqual(session.wakeStatus, .off)
    }

    func testTheSoundAfterThePhraseGoesAheadOfTheTurnOnce() {
        let session = dictation()
        session.beginWakeTurn(audio: WakeSound.speech(1), phrase: "hey genesis")
        XCTAssertEqual(session.takeTurnPreRoll().count, 10)
        XCTAssertTrue(session.takeTurnPreRoll().isEmpty)
        session.stop()
    }

    func testATurnThatMayUseTheServerGetsNeitherTheWakeSoundNorThePreRoll() {
        let session = dictation()
        session.config.forceServerRecognition = true
        session.preRoll.record(WakeSound.speech(0.1)[0])
        session.beginWakeTurn(audio: WakeSound.speech(1), phrase: "hey genesis")
        XCTAssertEqual(session.phase, .listening)
        XCTAssertTrue(session.takeTurnPreRoll().isEmpty)
        session.stop()
    }

    /// The phrase at the start of a turn's text appears nowhere: not in the history, the pill or the shared state.
    func testThePhraseAtTheStartReachesNeitherTheTextNorThePillNorTheSharedState() async {
        let session = dictation()
        var typed: [String] = []
        session.injectEffect = { typed.append($0); return .injected }
        session.beginWakeTurn(audio: [], phrase: "hey genesis")
        XCTAssertEqual(session.recognizer.contextualStrings, ["hey genesis"])
        session.recognizer.recordRecognizedForTesting("Hey Genesys, call")
        XCTAssertEqual(session.recognizer.partialText, "call")
        XCTAssertEqual(session.liveSnapshot.partialText, "call")
        await session.completeTurn(raw: "Hey Genesys, call Anna about hey genesis.")
        XCTAssertEqual(typed, ["call Anna about hey genesis."])
        XCTAssertEqual(session.history.first?.rawText, "call Anna about hey genesis.")
        session.beginTurn(captureCurrentTarget: false)
        XCTAssertTrue(session.recognizer.contextualStrings.isEmpty, "a turn of the key has no hint and no cut")
        session.recognizer.recordRecognizedForTesting("hey genesis stays")
        XCTAssertEqual(session.recognizer.partialText, "hey genesis stays")
        session.stop()
    }

    func testACancelledWakeTurnLeavesNoCutForTheNextTurn() async {
        let session = dictation()
        var typed: [String] = []
        session.injectEffect = { typed.append($0); return .injected }
        session.beginWakeTurn(audio: [], phrase: "hey genesis")
        session.cancelTurn()
        session.beginTurn(captureCurrentTarget: false)
        await session.completeTurn(raw: "Write hey genesis on the box.")
        XCTAssertEqual(typed, ["Write hey genesis on the box."])
        session.stop()
    }

    private func attached(_ session: FlowSession, source: WakeFakeSource, silence: Int = 2) -> WakeSettings {
        var settings = WakeSettings()
        settings.enabled = true
        settings.silenceSeconds = silence
        session.attachWake(settings: settings, listener: WakeListener(
            source: source, recognizer: WakeFakeRecognizer(), system: WakeFakeSystem(), permitted: { true },
            chime: {}))
        return settings
    }

    func testVoiceNotesClosesTheWakeMicrophone() {
        let session = dictation()
        let source = WakeFakeSource()
        _ = attached(session, source: source)
        XCTAssertTrue(source.running)
        session.setExternalAudioHeld(true)
        XCTAssertFalse(source.running)
        XCTAssertEqual(session.wakeStatus.reason, "Voice Notes is recording.")
        session.setExternalAudioHeld(false)
        XCTAssertTrue(source.running)
        session.stop()
    }

    func testTheWakeMicrophoneStaysClosedWhileATurnTranscribes() {
        let session = dictation()
        let source = WakeFakeSource()
        _ = attached(session, source: source)
        session.beginTurn(captureCurrentTarget: false)
        session.endTurn()
        XCTAssertEqual(session.phase, .transcribing)
        XCTAssertFalse(source.running)
        session.stop()
    }

    func testSilenceEndsATurnTheWakeWordStarted() async throws {
        let session = dictation()
        _ = attached(session, source: WakeFakeSource(), silence: 1)
        session.beginWakeTurn(audio: [], phrase: "hey genesis")
        session.recognizer.recordRecognizedForTesting("call Anna")
        for _ in 0..<40 where session.phase == .listening { try await Task.sleep(for: .milliseconds(100)) }
        XCTAssertNotEqual(session.phase, .listening)
        session.stop()
    }

    func testDictationThatIsOffKeepsTheMicrophoneClosedFromTheStart() {
        let session = dictation()
        session.config.enabled = false
        let source = WakeFakeSource()
        var settings = WakeSettings()
        settings.enabled = true
        session.attachWake(settings: settings, listener: WakeListener(
            source: source, recognizer: WakeFakeRecognizer(), system: WakeFakeSystem(), permitted: { true },
            chime: {}))
        XCTAssertEqual(source.starts, 0)
        XCTAssertEqual(session.wakeStatus.state, .resting)
        session.config.enabled = true
        XCTAssertEqual(source.starts, 1)
        session.stop()
    }

    func testTheSwitchInSettingsReachesTheListener() {
        let name = "wake-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let session = dictation()
        let source = WakeFakeSource()
        session.attachWake(settings: WakeSettings(), listener: WakeListener(
            source: source, recognizer: WakeFakeRecognizer(), system: WakeFakeSystem(), permitted: { true },
            chime: {}))
        let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
        model.wakeSession = session
        model.preferences.wakeWord.enabled = true
        XCTAssertTrue(source.running)
        model.preferences.wakeWord.enabled = false
        XCTAssertFalse(source.running)
        session.stop()
    }

    func testTheSettingsCardLooksAgainWhenItAppears() throws {
        let name = "wake-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        let session = dictation()
        var permitted = false
        let listener = WakeListener(source: WakeFakeSource(), recognizer: WakeFakeRecognizer(),
                                    system: WakeFakeSystem(), permitted: { permitted }, chime: {})
        var settings = WakeSettings()
        settings.enabled = true
        session.attachWake(settings: settings, listener: listener)
        let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
        model.preferences.wakeWord = settings
        model.wakeSession = session
        permitted = true
        let picture = directory.appendingPathComponent("card.png")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try HostedShot.write(ClickyWakeSection(model: model), size: CGSize(width: 600, height: 500), to: picture)
        XCTAssertEqual(listener.status.state, .listening)
        session.stop()
    }

    func testTheOwnerOfDictationAttachesTheListener() async throws {
        let runtime = FlowFocusRuntime(dataRoot: directory, hostID: "test.wake-owner", liveServices: false,
                                       presentsWindows: false)
        runtime.makeWakeListener = {
            WakeListener(source: WakeFakeSource(), recognizer: WakeFakeRecognizer(), system: WakeFakeSystem(),
                         permitted: { true }, chime: {})
        }
        await runtime.start()
        XCTAssertTrue(runtime.role.isOwner)
        XCTAssertNotNil(runtime.flow.wakeListener)
        await runtime.stop()
        XCTAssertNil(runtime.flow.wakeListener)
    }

    func testTheSilenceThatEndsAWakeTurn() {
        XCTAssertFalse(WakeTurnEnd.isDue(hasWords: false, sinceChange: 5, sinceStart: 5, silence: 2))
        XCTAssertTrue(WakeTurnEnd.isDue(hasWords: false, sinceChange: 6, sinceStart: 6, silence: 2))
        XCTAssertFalse(WakeTurnEnd.isDue(hasWords: true, sinceChange: 1.5, sinceStart: 8, silence: 2))
        XCTAssertTrue(WakeTurnEnd.isDue(hasWords: true, sinceChange: 2, sinceStart: 8, silence: 2))
        XCTAssertTrue(WakeTurnEnd.isDue(hasWords: true, sinceChange: 0, sinceStart: 60, silence: 2))
    }
}

@MainActor
final class WakePrivacyTests: XCTestCase {
    func testTheRequestIsOnDeviceAndNoWakeSourceTurnsThatOff() throws {
        XCTAssertTrue(AppleWakeRecognizer.request(phrase: "hey genesis").requiresOnDeviceRecognition)
        let folder = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("Sources/GenesisKit/Flow/Wake")
        let sources = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
        XCTAssertGreaterThan(sources.count, 5)
        let text = try sources.map { try String(contentsOf: $0, encoding: .utf8) }.joined()
        XCTAssertEqual(text.components(separatedBy: "requiresOnDeviceRecognition = ").count - 1,
                       text.components(separatedBy: "requiresOnDeviceRecognition = true").count - 1)
        // No way out of the process and none onto the disk.
        for banned in ["URLSession", "AVAudioFile", "FileHandle", ".write(", "forceServer:", "Process()"] {
            XCTAssertFalse(text.contains(banned), banned)
        }
    }

    func testOnlyTheListenersProcessAndSiriAreNoCall() {
        func other(_ bundle: String?, pid: pid_t = 5, recording: Bool = true) -> Bool {
            MicrophoneUseWatch.anotherProcessRecords([.init(pid: pid, bundleId: bundle, recording: recording)], ownPid: 1)
        }
        XCTAssertTrue(other("com.example.call"))
        XCTAssertTrue(other(nil))
        XCTAssertFalse(other("com.example.call", recording: false))
        XCTAssertFalse(other("com.example.call", pid: 1))
        // A meeting recording or `--mic` of this app is another process and counts.
        XCTAssertTrue(other("com.genesiscz.genesistools"))
        XCTAssertFalse(other("com.apple.CoreSpeech"))
    }

    func testPreferencesKeepTheWakeSettingsAndOldOnesStayOff() throws {
        var saved = ClickyPreferences()
        saved.wakeWord.enabled = true
        saved.wakeWord.phrase = "ok genesis"
        let back = try JSONDecoder().decode(ClickyPreferences.self, from: JSONEncoder().encode(saved))
        XCTAssertEqual(back.wakeWord, saved.wakeWord)
        let old = try JSONDecoder().decode(ClickyPreferences.self, from: Data("{\"volume\":0.5}".utf8))
        XCTAssertEqual(old.wakeWord, WakeSettings())
        XCTAssertFalse(old.wakeWord.enabled)
    }
}

@MainActor
final class WakeSystemTests: XCTestCase {
    func testTheStateOfTheMacBecomesReasonsToRest() {
        func read(_ reason: ActivityPauseReason) -> WakeConditions {
            MacWakeSystem.conditions([reason], otherAppUsesMicrophone: false, inputDevice: 3)
        }
        XCTAssertTrue(read(.screenLocked).locked)
        XCTAssertTrue(read(.sessionInactive).locked)
        XCTAssertTrue(read(.screenSaver).screenSaver)
        XCTAssertTrue(read(.screensAsleep).asleep)
        XCTAssertTrue(read(.systemSleep).asleep)
        XCTAssertTrue(read(.onBattery).onBattery)
        XCTAssertEqual(read(.user), WakeConditions(inputDevice: 3))
    }

    func testAScreenSaverRestsTheListener() {
        let source = WakeFakeSource()
        let system = WakeFakeSystem()
        let listener = WakeListener(source: source, recognizer: WakeFakeRecognizer(), system: system,
                                    permitted: { true }, chime: {})
        var settings = WakeSettings()
        settings.enabled = true
        listener.apply(settings)
        system.conditions.screenSaver = true
        XCTAssertEqual(listener.status.reason, WakeRest.screenSaver.sentence)
        XCTAssertFalse(source.running)
        listener.stop()
    }

    func testComingBackToTheAppLooksAgain() {
        let center = NotificationCenter()
        let system = MacWakeSystem(center: center)
        var changes = 0
        system.start()
        system.onChange = { changes += 1 }
        center.post(name: NSApplication.didBecomeActiveNotification, object: nil)
        XCTAssertEqual(changes, 1)
        system.stop()
    }

    /// An engine that is never started opens no microphone.
    func testTheMicrophoneSourceReportsAChangeOfItsEngine() {
        let source = CompanionMicSource()
        let engine = AVAudioEngine()
        var changes = 0
        source.configurationChanged = { changes += 1 }
        source.engine = engine
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: engine)
        XCTAssertEqual(changes, 1)
        source.stop()
        NotificationCenter.default.post(name: .AVAudioEngineConfigurationChange, object: engine)
        XCTAssertEqual(changes, 1, "a closed microphone reports nothing")
    }
}

/// Stands for `SFSpeechRecognizer`, and counts the tasks a listener asks it for.
private final class WakeFakeEngine: WakeSpeechEngine {
    var isAvailable = true
    var supportsOnDeviceRecognition = true
    private(set) var tasks = 0

    func recognitionTask(with request: SFSpeechRecognitionRequest,
                         resultHandler: @escaping (SFSpeechRecognitionResult?, Error?) -> Void) -> SFSpeechRecognitionTask {
        tasks += 1
        return SFSpeechRecognitionTask()
    }
}

@MainActor
final class WakeRecognizerTests: XCTestCase {
    func testSoundWithNoWordsIsNoFailure() {
        let error = { (domain: String, code: Int) in NSError(domain: domain, code: code) }
        XCTAssertFalse(AppleWakeRecognizer.isFailure(error("kAFAssistantErrorDomain", 1110)))
        XCTAssertFalse(AppleWakeRecognizer.isFailure(error("kLSRErrorDomain", 301)))
        XCTAssertTrue(AppleWakeRecognizer.isFailure(error("kAFAssistantErrorDomain", 1101)))
        XCTAssertTrue(AppleWakeRecognizer.isFailure(error("kLSRErrorDomain", 102)))
    }

    func testALanguageWithoutAModelOrAnUnavailableRecognizerIsRefused() {
        let engine = WakeFakeEngine()
        let recognizer = AppleWakeRecognizer(engine: { _ in engine })
        XCTAssertTrue(recognizer.supportsOnDevice("cs-CZ"))
        for (available, onDevice) in [(true, false), (false, true)] {
            engine.isAvailable = available
            engine.supportsOnDeviceRecognition = onDevice
            XCTAssertThrowsError(try recognizer.begin(localeIdentifier: "cs-CZ", phrase: "hey genesis",
                                                      heard: { _, _ in }, ended: { _ in }))
        }
        XCTAssertEqual(engine.tasks, 0)
    }

    func testTheRequestOfAWakeTurnExpectsThePhrase() {
        let request = CompanionSpeechRecognizer.streamingRequest(onDevice: true, contextualStrings: ["hey genesis"])
        XCTAssertEqual(request.contextualStrings, ["hey genesis"])
        XCTAssertTrue(request.requiresOnDeviceRecognition)
    }

    func testTheCardNamesApplesServerOnlyWhenDictationIsSetToIt() {
        XCTAssertTrue(WakeSettingsCard.detail(usesServer: true).contains("Apple's server"))
        XCTAssertFalse(WakeSettingsCard.detail(usesServer: false).contains("Apple's server"))
        XCTAssertTrue(WakeSettingsCard.detail(usesServer: false).contains("stand in its history"))
    }
}

/// The diagnostic face, and the one test with Apple's recognizer.
@MainActor
final class WakeFileProbeTests: XCTestCase {
    func testTheArguments() {
        XCTAssertEqual(WakeFileProbe.parse(["a.aiff"]), .init(path: "a.aiff"))
        XCTAssertEqual(WakeFileProbe.parse(["--language", "en-GB", "a.aiff", "--phrase", "ok genesis"]),
                       .init(path: "a.aiff", phrase: "ok genesis", locale: "en-GB"))
        for wrong in [[], ["--phrase", "x"], ["a", "b"], ["a", "--phrase"], ["a", "--phrase", "!"], ["a", "--loud"],
                      ["a", "--phrase", "--language"]] {
            XCTAssertNil(WakeFileProbe.parse(wrong), "\(wrong)")
        }
    }

    func testWithoutTheGrantItSaysSoAndReadsNothing() async {
        let recognizer = WakeFakeRecognizer()
        var lines: [String] = []
        let code = await WakeFileProbe.run(["/nonexistent.aiff"], authorized: { false }, recognizer: recognizer,
                                           print: { lines.append($0) })
        XCTAssertEqual(code, 1)
        XCTAssertEqual(lines.count, 1)
        XCTAssertTrue(lines[0].contains("not allowed"))
        XCTAssertTrue(recognizer.sessions.isEmpty)
    }

    /// Each recognition of this one breaks, so the file says nothing about its words.
    func testARecognitionThatFailedIsNotReportedAsAPhraseThatIsNotThere() async throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("wake-\(UUID().uuidString).wav")
        defer { try? FileManager.default.removeItem(at: file) }
        try WakeSound.write(WakeSound.silence(0.3) + WakeSound.speech(0.5), to: file)
        let recognizer = WakeFakeRecognizer()
        recognizer.fails = true
        var lines: [String] = []
        let code = await WakeFileProbe.run([file.path], authorized: { true }, recognizer: recognizer,
                                           print: { lines.append($0) })
        XCTAssertEqual(code, 1)
        XCTAssertTrue(lines.joined().contains("recognizer failed"), lines.joined())
    }

    func testTheLineCarriesEveryFieldAndNoWords() throws {
        let line = String(decoding: try JSONEncoder().encode(WakeFileProbe.Report()), as: UTF8.self)
        for key in ["heard", "phraseEndSecond", "handedOverSeconds", "timesUsable", "processorSeconds", "fileSeconds"] {
            XCTAssertTrue(line.contains("\"\(key)\""), key)
        }
    }

    /// A sentence made by `say` into a file (nothing plays), through gate, ring and Apple's recognizer.
    func testARecordedSentenceIsHeard() async throws {
        guard SFSpeechRecognizer.authorizationStatus() == .authorized else {
            throw XCTSkip("Speech Recognition is not allowed for the test process, and the test never asks")
        }
        guard AppleWakeRecognizer().supportsOnDevice("en-US") else {
            throw XCTSkip("en-US has no on-device speech model on this Mac")
        }
        // A pause inside one recognition, one that the gate may end, and a long talk before it: the words' times must
        // count from the first sound of their own recognition each time.
        for before in ["The code is four two. [[slnc 600]]", "The code is four two. [[slnc 2500]]",
                       "We talked about the garden and about the new fence. [[slnc 1200]] It is green. [[slnc 1200]]"] {
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("wake-\(UUID().uuidString).aiff")
            defer { try? FileManager.default.removeItem(at: file) }
            let say = Process()
            say.executableURL = URL(fileURLWithPath: "/usr/bin/say")
            say.arguments = ["-v", "Samantha", "-o", file.path, before + " Hey Genesis, call Anna."]
            try say.run()
            say.waitUntilExit()
            XCTAssertEqual(say.terminationStatus, 0)
            let report = try await WakeFileProbe.report(.init(path: file.path), recognizer: AppleWakeRecognizer())
            // Numbers only, no words.
            print("wake file: \(String(decoding: try JSONEncoder().encode(report), as: UTF8.self))")
            XCTAssertTrue(report.heard)
            XCTAssertTrue(report.timesUsable, "the last result carries the times")
            // "Call Anna" takes about a second, so an earlier end would hand over sound from before the phrase.
            XCTAssertGreaterThan(report.phraseEndSecond ?? 0, report.fileSeconds - 1.5)
            XCTAssertLessThan(report.phraseEndSecond ?? 0, report.fileSeconds - 0.4)
        }
    }
}

/// What the gate and the ring cost, fed as fast as they can take it. It prints; the share is a number, not a gate.
final class WakeCostTests: XCTestCase {
    private func processorSeconds() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        func seconds(_ time: timeval) -> Double { Double(time.tv_sec) + Double(time.tv_usec) / 1_000_000 }
        return seconds(usage.ru_utime) + seconds(usage.ru_stime)
    }

    private final class Sink: WakeRecognition, @unchecked Sendable {
        var buffers = 0
        func append(_ buffer: AVAudioPCMBuffer) { buffers += 1 }
        func end() {}
        func cancel() {}
    }

    private func cost(_ name: String, second: [AVAudioPCMBuffer], minutes: Int) -> Double {
        let pipe = WakeAudioPipe()
        let sink = Sink()
        pipe.gateChanged = { open in if open { _ = pipe.attach(sink) } }
        let before = processorSeconds()
        for _ in 0..<(minutes * 60) {
            autoreleasepool { for buffer in second { pipe.process(buffer) } }
        }
        let perMinute = (processorSeconds() - before) / Double(minutes)
        print(String(format: "wake cost %@: %.4f s of processor per minute of sound (%.3f%% of one core), %d buffers recognized",
                     name, perMinute, perMinute / 60 * 100, sink.buffers))
        return perMinute
    }

    func testTenMinutesOfSilenceAndOfSpeech() {
        let silence = cost("silence", second: WakeSound.silence(1), minutes: 10)
        // Words with a short gap, as speech has them.
        let speech = cost("speech", second: WakeSound.speech(0.7) + WakeSound.silence(0.3), minutes: 10)
        XCTAssertLessThan(silence, 60 * 0.02, "under 2% of one core in silence")
        XCTAssertGreaterThan(speech, 0)
    }
}

@MainActor
final class WakeSettingsPictureTests: XCTestCase {
    func testTheCardAsPictures() throws {
        guard let folder = ProcessInfo.processInfo.environment["WAKE_SHOTS"] else {
            throw XCTSkip("set WAKE_SHOTS to a folder to draw the card")
        }
        let cases: [(String, Bool, WakeStatus?, String)] = [
            ("off", false, .off, "en-US"),
            ("listening", true, WakeStatus(.listening), "en-US"),
            ("resting", true, WakeStatus(.resting, reason: WakeRest.call.sentence), "en-US"),
            ("language", true, WakeStatus(.resting, reason: WakeRest.language("cs-CZ").sentence), "cs-CZ"),
        ]
        for (name, enabled, status, locale) in cases {
            var settings = WakeSettings()
            settings.enabled = enabled
            settings.localeIdentifier = locale
            let card = WakeSettingsCard(settings: .constant(settings), status: status,
                                        languages: ["de-DE", "en-GB", "en-US"], listed: 63, play: {})
                .padding(20)
                .background(Color(red: 0.08, green: 0.08, blue: 0.1))
                .environment(\.colorScheme, .dark)
                // Opaque surfaces: a glass card draws nothing into a cached bitmap.
                .environment(\.nativeSettingsTheme, .graphite)
                .environment(\.nativeSettingsReduceTransparency, true)
            try HostedShot.write(card, size: CGSize(width: 680, height: 560),
                                 to: URL(fileURLWithPath: folder).appendingPathComponent("wake-\(name).png"))
        }
    }
}

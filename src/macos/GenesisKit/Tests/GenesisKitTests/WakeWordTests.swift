import AVFoundation
@testable import GenesisKit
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
    var heard: (@MainActor (String) -> Void)?
    var over: (@MainActor () -> Void)?

    func append(_ buffer: AVAudioPCMBuffer) { frames += Int(buffer.frameLength) }
    func end() { ended = true }
    func cancel() { cancelled = true }
}

@MainActor
final class WakeFakeRecognizer: WakeRecognizing {
    var onDevice = ["en-US"]
    private(set) var sessions: [WakeFakeRecognition] = []

    func supportsOnDevice(_ localeIdentifier: String) -> Bool { onDevice.contains(localeIdentifier) }

    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String) -> Void,
               ended: @escaping @MainActor () -> Void) throws -> WakeRecognition {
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
        XCTAssertEqual(WakePhrase.strip("hey genesis", from: "um hey genesis"), "")
        XCTAssertEqual(WakePhrase.strip("hey genesis", from: "Call Anna."), "Call Anna.")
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

    private func listener(_ change: (inout WakeSettings) -> Void = { _ in }) -> WakeListener {
        let listener = WakeListener(source: source, recognizer: recognizer, system: system,
                                    permitted: { self.permitted }, chime: { self.chimes += 1 })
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
        session.heard?("hey")
        session.heard?("hey genesis")
        session.heard?("hey genesis open the notes")
        session.over?()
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
        recognizer.sessions[0].heard?("they genesis report is late")
        source.play(WakeSound.silence(2))
        XCTAssertTrue(recognizer.sessions[0].ended)
        XCTAssertEqual(turns.count, 0)
        // The last result comes after the gate closed and still counts.
        recognizer.sessions[0].heard?("hey genesis")
        XCTAssertEqual(turns.count, 1)
        XCTAssertEqual(listener.status.state, .listening)
    }

    func testATaskThatEndsByItselfIsRestartedAFewTimesOnly() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        for index in 0..<6 where index < recognizer.sessions.count { recognizer.sessions[index].over?() }
        XCTAssertEqual(recognizer.sessions.count, 4)
        XCTAssertEqual(listener.recognitionsBegun, 4)
    }

    func testLongSpeechKeepsBeingHeard() {
        let listener = listener()
        source.play(WakeSound.silence(1) + WakeSound.speech(1))
        for index in 0..<8 {
            recognizer.sessions[index].heard?("and then we went home")
            recognizer.sessions[index].over?()
        }
        XCTAssertEqual(listener.recognitionsBegun, 9, "a talk of many minutes is no reason to stop listening")
        recognizer.sessions[8].heard?("hey genesis")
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
        recognizer.sessions[0].heard?("hey genesis call Anna")
        recognizer.sessions[0].heard?("hey genesis call Anna")
        XCTAssertEqual(starts, 1)
        XCTAssertEqual(session.phase, .listening)
        XCTAssertEqual(session.wakeStatus.state, .heard)
        XCTAssertFalse(source.running)
        XCTAssertFalse(session.takeTurnPreRoll().isEmpty, "the words of the same breath go ahead of the turn")
        XCTAssertTrue(session.takeTurnPreRoll().isEmpty)

        await session.completeTurn(raw: "Hey Genesis, call Anna.")
        XCTAssertEqual(typed, ["call Anna."])
        XCTAssertEqual(session.phase, .idle)
        XCTAssertEqual(session.wakeStatus.state, .listening)
        session.stop()
        XCTAssertFalse(source.running)
        XCTAssertEqual(session.wakeStatus, .off)
    }

    func testATurnThatMayUseTheServerGetsNoSoundFromTheWakeWord() {
        let session = dictation()
        session.config.forceServerRecognition = true
        session.beginWakeTurn(audio: WakeSound.speech(1), phrase: "hey genesis")
        XCTAssertEqual(session.phase, .listening)
        XCTAssertNil(session.wakeHandoff)
        session.stop()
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

    func testOurOwnFacesAndSiriAreNoCall() {
        func other(_ bundle: String?, pid: pid_t = 5, recording: Bool = true) -> Bool {
            MicrophoneUseWatch.anotherAppRecords([.init(pid: pid, bundleId: bundle, recording: recording)],
                                                 ownPid: 1, ownBundle: "dev.example.host")
        }
        XCTAssertTrue(other("com.example.call"))
        XCTAssertTrue(other(nil))
        XCTAssertFalse(other("com.example.call", recording: false))
        XCTAssertFalse(other("com.example.call", pid: 1))
        XCTAssertFalse(other("dev.example.host"))
        XCTAssertFalse(other("com.genesiscz.genesistools"))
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

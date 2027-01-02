import AVFoundation
import Foundation

/// Listens for the phrase and says what it does. It is the only owner of its audio engine: every reason to rest closes
/// the microphone, and it opens again by itself when the last reason ends. Nothing it hears is written or logged.
@MainActor
final class WakeListener {
    private(set) var status = WakeStatus.off {
        didSet {
            guard status != oldValue else { return }
            // The state only; `reason` is our own sentence.
            FlowFocusLog.flow.info("wake \(self.status.state.rawValue) \(self.status.reason ?? "")")
            statusChanged?(status)
        }
    }

    var statusChanged: ((WakeStatus) -> Void)?
    /// The phrase was heard. The microphone is closed; the audio is the held sound after the phrase, and none when the
    /// recognizer gave no time for it.
    var heard: ((_ audio: [AVAudioPCMBuffer], _ phrase: String) -> Void)?
    /// The second, counted from the opening of the microphone, at which the last heard phrase ended. Nil: no usable time.
    private(set) var phraseEndSecond: Double?
    private(set) var settings = WakeSettings()
    /// How often a recognition began, for the cost and for the tests.
    private(set) var recognitionsBegun = 0
    /// How often one failed, at its start or later. A file that was read with failures says nothing about its words.
    private(set) var recognitionsFailed = 0

    private let source: CompanionAudioSource
    private let recognizer: WakeRecognizing
    private let system: WakeSystem
    private let permitted: () -> Bool
    private let chime: () -> Void
    private let later: Scheduler
    private let now: () -> TimeInterval
    /// Why it waits before it tries again, and how often it has failed in a row.
    private var held: WakeRest?
    private var failures = 0
    private var cancelRetry: (() -> Void)?
    private var openedAt: TimeInterval = 0
    /// Where the sound of the running recognition starts in the pipe.
    private var recognitionStart = 0
    /// A heard phrase that waits for the recognizer's last result: only that one carries the words' times.
    private var pending: (position: Int, fed: Double)?
    private var cancelWait: (() -> Void)?
    static let finalWait: TimeInterval = 1
    private var dictationOff: String?
    private var turnRunning = false
    private var startedTurn = false
    private var pipe: WakeAudioPipe?
    private var recognition: WakeRecognition?
    private var inputDevice: UInt32 = 0
    /// Bumps with each recognition and each close; a late callback of an older one changes nothing.
    private var generation = 0
    private var emptyEnds = 0
    /// Recognitions in a row that failed before they had worked.
    private var failedEnds = 0
    private static let tries = 3
    /// The running recognition gave words. After this much sound too it works, also when it then fails: words alone say
    /// little, because a recognizer that gives some and breaks each time would never rest.
    private var gaveWords = false
    private static let workedSeconds: Double = 10
    private var supported: (locale: String, value: Bool)?

    /// Runs `work` once after the given seconds; the returned closure cancels it.
    typealias Scheduler = (TimeInterval, @escaping @MainActor () -> Void) -> () -> Void
    static let longestPause: TimeInterval = 60

    init(source: CompanionAudioSource, recognizer: WakeRecognizing, system: WakeSystem,
         permitted: @escaping () -> Bool, chime: @escaping () -> Void,
         later: @escaping Scheduler = WakeListener.after,
         now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.source = source
        self.recognizer = recognizer
        self.system = system
        self.permitted = permitted
        self.chime = chime
        self.later = later
        self.now = now
        system.onChange = { [weak self] in self?.reconcile() }
        source.configurationChanged = { [weak self] in self?.engineChanged() }
    }

    static func after(_ seconds: TimeInterval, _ work: @escaping @MainActor () -> Void) -> () -> Void {
        let task = Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled else { return }
            work()
        }
        return { task.cancel() }
    }

    var microphoneOpen: Bool { pipe != nil }

    func apply(_ next: WakeSettings) {
        let changed = next.phrase != settings.phrase || next.localeIdentifier != settings.localeIdentifier
        settings = next
        if changed { close() }
        supported = nil
        forgetFailures()
        reconcile()
    }

    func setDictation(off reason: String?, turnRunning running: Bool) {
        dictationOff = reason
        turnRunning = running
        if !running { startedTurn = false }
        reconcile()
    }

    /// Ends for good: the microphone and every observer.
    func stop() {
        close()
        forgetFailures()
        system.stop()
        status = .off
    }

    private func rest(_ conditions: WakeConditions) -> WakeRest? {
        if !permitted() { return .permission }
        if supported?.locale != settings.localeIdentifier {
            supported = (settings.localeIdentifier, recognizer.supportsOnDevice(settings.localeIdentifier))
        }
        if supported?.value != true { return .language(settings.localeIdentifier) }
        if let dictationOff { return .dictation(dictationOff) }
        if turnRunning { return .turn }
        if conditions.locked { return .locked }
        if conditions.screenSaver { return .screenSaver }
        if conditions.asleep { return .asleep }
        switch conditions.otherAppUsesMicrophone {
        case .some(true): return .call
        case .none: return .microphoneUseUnknown
        case .some(false): break
        }
        if settings.restOnBattery, conditions.onBattery { return .battery }
        return held
    }

    private func reconcile() {
        guard settings.enabled else {
            close()
            system.stop()
            status = .off
            return
        }
        system.start()
        let conditions = system.conditions
        if turnRunning, startedTurn {
            status = WakeStatus(.heard)
            return
        }
        if let rest = rest(conditions) {
            close()
            status = WakeStatus(.resting, reason: rest.sentence)
            return
        }
        if pipe != nil, conditions.inputDevice != inputDevice { close() }
        if pending != nil, pipe != nil {
            status = WakeStatus(.heard)
            return
        }
        inputDevice = conditions.inputDevice
        if pipe == nil, !open() {
            fail(.microphoneFailed)
            return
        }
        status = WakeStatus(.listening)
    }

    /// Closes the microphone and tries again after a pause that doubles with each failure.
    private func fail(_ rest: WakeRest) {
        close()
        cancelRetry?()
        failures += 1
        held = rest
        status = WakeStatus(.resting, reason: rest.sentence)
        let pause = min(Self.longestPause, pow(2, Double(min(failures, 10) - 1)))
        cancelRetry = later(pause) { [weak self] in
            self?.held = nil
            self?.reconcile()
        }
    }

    private func forgetFailures() {
        cancelRetry?()
        cancelRetry = nil
        held = nil
        failures = 0
    }

    /// macOS stops an engine whose device or format changed, and it stays stopped.
    private func engineChanged() {
        guard pipe != nil else { return }
        // A microphone that stayed open a while ends the row of failures; one that changes at once does not.
        if now() - openedAt > 10 { failures = 0 }
        fail(.microphoneChanged)
    }

    private func open() -> Bool {
        let pipe = WakeAudioPipe()
        pipe.gateChanged = { [weak self, weak pipe] isOpen in
            Self.onMain {
                guard let self, let pipe, self.pipe === pipe else { return }
                self.gateChanged(isOpen)
            }
        }
        self.pipe = pipe
        do {
            _ = try source.start { buffer in pipe.process(buffer) }
        } catch {
            FlowFocusLog.flow.error("wake: the microphone did not open: \(error.localizedDescription)")
            self.pipe = nil
            return false
        }
        openedAt = now()
        return true
    }

    /// Closes the microphone at once and returns the held sound from `position` on, none without one.
    @discardableResult
    private func close(from position: Int? = nil) -> [AVAudioPCMBuffer] {
        generation &+= 1
        recognition?.cancel()
        recognition = nil
        pending = nil
        cancelWait?()
        cancelWait = nil
        guard let pipe else { return [] }
        source.stop()
        self.pipe = nil
        return pipe.close(from: position)
    }

    private func gateChanged(_ isOpen: Bool) {
        // A closed gate keeps the recognition: its last result may still hold the phrase.
        guard isOpen, pending == nil else { return }
        emptyEnds = 0
        recognize()
    }

    private func recognize() {
        guard let pipe else { return }
        generation &+= 1
        let current = generation
        recognition?.cancel()
        recognition = nil
        gaveWords = false
        do {
            let next = try recognizer.begin(
                localeIdentifier: settings.localeIdentifier, phrase: settings.phrase,
                heard: { [weak self] text, words in self?.received(text, words: words, generation: current) },
                ended: { [weak self] failed in self?.ended(failed: failed, generation: current) })
            recognitionsBegun += 1
            if let start = pipe.attach(next) {
                recognitionStart = start
                recognition = next
            } else {
                next.cancel()
            }
        } catch {
            FlowFocusLog.flow.error("wake: recognition did not start: \(error.localizedDescription)")
            recognitionsFailed += 1
            fail(.recognitionFailed)
        }
    }

    private func received(_ text: String, words: [WakeSegment], generation current: Int) {
        guard current == generation, let pipe else { return }
        // Somebody speaks: the tries are for sound that is no speech.
        if !WakePhrase.normalize(text).isEmpty {
            emptyEnds = 0
            gaveWords = true
        }
        guard WakePhrase.remainder(after: settings.phrase, in: text) != nil else { return }
        let fed = pending?.fed ?? pipe.seconds(since: recognitionStart)
        if let end = WakePhrase.end(of: settings.phrase, in: words, fed: fed) {
            if pending == nil { announce() }
            hand(over: recognitionStart + Int((end * pipe.sampleRate).rounded(.up)), timed: true)
        } else if pending == nil {
            // A partial result carries no times. The last one does, and it comes at once when the audio ends.
            pending = (recognitionStart + Int((fed * pipe.sampleRate).rounded()), fed)
            announce()
            pipe.finish()?.end()
            cancelWait = later(Self.finalWait) { [weak self] in
                guard let self, let position = self.pending?.position else { return }
                self.hand(over: position, timed: false)
            }
        }
    }

    private func announce() {
        status = WakeStatus(.heard)
        if settings.sound { chime() }
    }

    /// Closes the microphone and starts the turn with the held sound from `position` on.
    private func hand(over position: Int, timed: Bool) {
        guard let pipe else { return }
        let rate = pipe.sampleRate
        phraseEndSecond = timed && rate > 0 ? Double(position) / rate : nil
        startedTurn = true
        let audio = close(from: position)
        heard?(audio, settings.phrase)
        // The turn did not start (busy, refused): listen again.
        if !turnRunning {
            startedTurn = false
            reconcile()
        }
    }

    private func ended(failed: Bool, generation current: Int) {
        guard current == generation, let pipe else { return }
        // No usable time came: the sound from the hit on, never from before it.
        if let pending { return hand(over: pending.position, timed: false) }
        recognition = nil
        if failed { recognitionsFailed += 1 }
        let worked = !failed || (gaveWords && pipe.seconds(since: recognitionStart) >= Self.workedSeconds)
        failedEnds = worked ? 0 : failedEnds + 1
        if worked { failures = 0 }
        // One failure can be an unclear voice. A row of them is a recognizer that does not work.
        if failedEnds > Self.tries {
            failedEnds = 0
            return fail(.recognitionFailed)
        }
        pipe.detach()
        // Apple ends a task after about a minute and on a pause of its own. Sound that is no speech ends it empty again
        // and again, so one opening of the gate gets a few tries.
        emptyEnds += 1
        if pipe.isOpen, emptyEnds <= Self.tries { recognize() }
    }

    /// The audio thread's news on the main actor; a test that feeds on the main thread gets it at once.
    private nonisolated static func onMain(_ work: @escaping @MainActor () -> Void) {
        if Thread.isMainThread {
            MainActor.assumeIsolated(work)
        } else {
            DispatchQueue.main.async { MainActor.assumeIsolated(work) }
        }
    }
}

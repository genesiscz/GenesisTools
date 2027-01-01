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
    /// The phrase was heard. The microphone is closed; the audio is what the ring held.
    var heard: ((_ audio: [AVAudioPCMBuffer], _ phrase: String) -> Void)?
    private(set) var settings = WakeSettings()
    /// How often a recognition began, for the cost and for the tests.
    private(set) var recognitionsBegun = 0

    private let source: CompanionAudioSource
    private let recognizer: WakeRecognizing
    private let system: WakeSystem
    private let permitted: () -> Bool
    private let chime: () -> Void
    private var dictationOff: String?
    private var turnRunning = false
    private var startedTurn = false
    private var pipe: WakeAudioPipe?
    private var recognition: WakeRecognition?
    private var inputDevice: UInt32 = 0
    /// Bumps with each recognition and each close; a late callback of an older one changes nothing.
    private var generation = 0
    private var emptyEnds = 0
    private var supported: (locale: String, value: Bool)?

    init(source: CompanionAudioSource, recognizer: WakeRecognizing, system: WakeSystem,
         permitted: @escaping () -> Bool, chime: @escaping () -> Void) {
        self.source = source
        self.recognizer = recognizer
        self.system = system
        self.permitted = permitted
        self.chime = chime
        system.onChange = { [weak self] in self?.reconcile() }
    }

    var microphoneOpen: Bool { pipe != nil }

    func apply(_ next: WakeSettings) {
        let changed = next.phrase != settings.phrase || next.localeIdentifier != settings.localeIdentifier
        settings = next
        if changed { close() }
        supported = nil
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
        if conditions.asleep { return .asleep }
        switch conditions.otherAppUsesMicrophone {
        case .some(true): return .call
        case .none: return .microphoneUseUnknown
        case .some(false): break
        }
        if settings.restOnBattery, conditions.onBattery { return .battery }
        return nil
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
        inputDevice = conditions.inputDevice
        if pipe == nil, !open() {
            status = WakeStatus(.resting, reason: WakeRest.microphoneFailed.sentence)
            return
        }
        status = WakeStatus(.listening)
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
        return true
    }

    /// Closes the microphone at once and returns what the ring held.
    @discardableResult
    private func close() -> [AVAudioPCMBuffer] {
        generation &+= 1
        recognition?.cancel()
        recognition = nil
        guard let pipe else { return [] }
        source.stop()
        self.pipe = nil
        return pipe.close()
    }

    private func gateChanged(_ isOpen: Bool) {
        // A closed gate keeps the recognition: its last result may still hold the phrase.
        guard isOpen else { return }
        emptyEnds = 0
        recognize()
    }

    private func recognize() {
        guard let pipe else { return }
        generation &+= 1
        let current = generation
        recognition?.cancel()
        recognition = nil
        do {
            let next = try recognizer.begin(
                localeIdentifier: settings.localeIdentifier, phrase: settings.phrase,
                heard: { [weak self] text in self?.received(text, generation: current) },
                ended: { [weak self] in self?.ended(generation: current) })
            recognitionsBegun += 1
            if pipe.attach(next) {
                recognition = next
            } else {
                next.cancel()
            }
        } catch {
            FlowFocusLog.flow.error("wake: recognition did not start: \(error.localizedDescription)")
        }
    }

    private func received(_ text: String, generation current: Int) {
        guard current == generation, pipe != nil else { return }
        // Somebody speaks: the tries are for sound that is no speech.
        if !WakePhrase.normalize(text).isEmpty { emptyEnds = 0 }
        guard WakePhrase.remainder(after: settings.phrase, in: text) != nil else { return }
        startedTurn = true
        let audio = close()
        status = WakeStatus(.heard)
        if settings.sound { chime() }
        heard?(audio, settings.phrase)
        // The turn did not start (busy, refused): listen again.
        if !turnRunning {
            startedTurn = false
            reconcile()
        }
    }

    private func ended(generation current: Int) {
        guard current == generation, let pipe else { return }
        recognition = nil
        pipe.detach()
        // Apple ends a task after about a minute and on a pause of its own. Sound that is no speech ends it empty again
        // and again, so one opening of the gate gets a few tries.
        emptyEnds += 1
        if pipe.isOpen, emptyEnds <= 3 { recognize() }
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

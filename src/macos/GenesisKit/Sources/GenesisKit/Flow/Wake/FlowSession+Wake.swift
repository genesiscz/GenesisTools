import AppKit
import AVFoundation
import Combine

/// When a turn that the wake word started ends: no key is let go, so silence ends it.
enum WakeTurnEnd {
    static let maxSeconds: Double = 60

    static func isDue(hasWords: Bool, sinceChange: Double, sinceStart: Double, silence: Double) -> Bool {
        if sinceStart >= maxSeconds { return true }
        // Before the first word there is more patience: a person takes a breath after the chime.
        if !hasWords { return sinceStart >= max(6, silence * 3) }
        return sinceChange >= silence
    }
}

/// The wake word's place in dictation. It runs in the process that owns the dictation key, and a heard phrase starts
/// the turn that key starts. It can send nothing.
@MainActor
extension FlowSession {
    /// The owner of dictation only: a client and a preview never open this microphone.
    func attachWake(settings: WakeSettings = .stored(), listener: WakeListener? = nil) {
        guard wakeListener == nil else { return }
        let source = CompanionMicSource()
        source.avoidBluetooth = recognizer.avoidBluetoothMic
        let listener = listener ?? WakeListener(
            source: source, recognizer: AppleWakeRecognizer(), system: MacWakeSystem(),
            permitted: { CompanionSpeechRecognizer.micAuthorized() && CompanionSpeechRecognizer.speechAuthorized() },
            chime: { WakeChime.play() })
        wakeListener = listener
        listener.statusChanged = { [weak self] status in self?.wakeStatus = status }
        listener.heard = { [weak self] audio, phrase in self?.beginWakeTurn(audio: audio, phrase: phrase) }
        // Before the settings, which open the microphone: dictation that is off keeps it closed from the start.
        updateWake()
        listener.apply(settings)
        wakeStatus = listener.status
        // A publisher sends before the value is stored, so each one brings its new value along.
        wakeSubscription = $phase.combineLatest($config, $labEnabled).sink { [weak self] phase, config, lab in
            self?.updateWake(phase: phase, enabled: config.enabled, labEnabled: lab)
        }
    }

    func detachWake() {
        wakeSubscription = nil
        wakeEnd?.cancel()
        wakeEnd = nil
        wakeListener?.stop()
        wakeListener = nil
        wakeStatus = .off
    }

    /// A change in Settings, sent to the process that listens.
    public func reloadWake(_ settings: WakeSettings) {
        if forward("flow.wake.reload", settings) { return }
        wakeListener?.apply(settings)
    }

    func updateWake(phase: FlowPhase? = nil, enabled: Bool? = nil, labEnabled: Bool? = nil) {
        guard let wakeListener else { return }
        let phase = phase ?? self.phase
        let off = Self.offReason(labEnabled: labEnabled ?? self.labEnabled, enabled: enabled ?? config.enabled)
            ?? (externalAudioHeld ? "Voice Notes is recording." : nil)
        wakeListener.setDictation(off: off, turnRunning: phase != .idle && phase != .error)
    }

    func beginWakeTurn(audio: [AVAudioPCMBuffer], phrase: String) {
        guard phase == .idle || phase == .error else { return }
        // A turn that may go to Apple's server gets none of what the wake word heard: it starts and listens. Empty, not
        // nil: the pre-roll holds sound from before the phrase.
        wakeHandoff = config.forceServerRecognition ? [] : audio
        wakePhrase = phrase
        // The door of the dictation key.
        beginTurn()
        guard phase == .listening else {
            wakeHandoff = nil
            wakePhrase = nil
            return
        }
        endWakeTurnOnSilence()
    }

    /// The audio that goes ahead of the turn's own: the wake word's when it started the turn, else the pre-roll.
    func takeTurnPreRoll() -> [AVAudioPCMBuffer] {
        guard let audio = wakeHandoff else { return preRoll.drain() }
        wakeHandoff = nil
        _ = preRoll.drain()
        return audio
    }

    private func endWakeTurnOnSilence() {
        wakeEnd?.cancel()
        let turn = turnNumber
        let silence = Double(wakeListener?.settings.silenceSeconds ?? WakeSettings().silenceSeconds)
        wakeEnd = Task { @MainActor [weak self] in
            let started = Date()
            var changed = started
            var last = ""
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled, let self, self.turnNumber == turn, self.phase == .listening else { return }
                let words = self.recognizer.partialText
                let now = Date()
                if words != last {
                    last = words
                    changed = now
                }
                if WakeTurnEnd.isDue(hasWords: !words.isEmpty, sinceChange: now.timeIntervalSince(changed),
                                     sinceStart: now.timeIntervalSince(started), silence: silence) {
                    self.endTurn()
                    return
                }
            }
        }
    }
}

/// The short sound of a heard phrase.
@MainActor
enum WakeChime {
    static func play() {
        NSSound(named: "Glass")?.play()
    }
}

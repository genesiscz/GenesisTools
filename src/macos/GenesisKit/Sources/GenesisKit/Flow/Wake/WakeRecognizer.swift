import AVFoundation
import Speech

/// One utterance in recognition. `append` is called on the audio thread.
protocol WakeRecognition: AnyObject, Sendable {
    func append(_ buffer: AVAudioPCMBuffer)
    /// No more audio; a last result may still come.
    func end()
    func cancel()
}

/// Speech recognition for the listener, behind a protocol so a test can play a sentence into it.
@MainActor
protocol WakeRecognizing {
    func supportsOnDevice(_ localeIdentifier: String) -> Bool
    /// `heard` gets the whole text of the utterance so far; `ended` comes once, after the last one.
    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String) -> Void,
               ended: @escaping @MainActor () -> Void) throws -> WakeRecognition
}

/// Apple's recognizer, on this Mac only. There is no path to the server: a language without a model is refused.
struct AppleWakeRecognizer: WakeRecognizing {
    func supportsOnDevice(_ localeIdentifier: String) -> Bool {
        SFSpeechRecognizer(locale: Locale(identifier: localeIdentifier))?.supportsOnDeviceRecognition ?? false
    }

    /// Every language with an on-device model here, and how many macOS lists. Slow (one recognizer each): call it off
    /// the main thread.
    nonisolated static func onDeviceLanguages() -> (identifiers: [String], listed: Int) {
        let all = SFSpeechRecognizer.supportedLocales()
        let local = all.filter { SFSpeechRecognizer(locale: $0)?.supportsOnDeviceRecognition ?? false }
        return (local.map { $0.identifier(.bcp47) }.sorted(), all.count)
    }

    static func request(phrase: String) -> SFSpeechAudioBufferRecognitionRequest {
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.contextualStrings = [phrase]
        return request
    }

    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String) -> Void,
               ended: @escaping @MainActor () -> Void) throws -> WakeRecognition {
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: localeIdentifier)),
              recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
            throw CompanionSpeechError.onDeviceUnavailable(localeIdentifier)
        }
        let request = Self.request(phrase: phrase)
        let task = recognizer.recognitionTask(with: request) { result, error in
            let text = result?.bestTranscription.formattedString
            let over = error != nil || (result?.isFinal ?? false)
            Task { @MainActor in
                if let text { heard(text) }
                if over { ended() }
            }
        }
        return Recognition(recognizer: recognizer, request: request, task: task)
    }

    private final class Recognition: WakeRecognition, @unchecked Sendable {
        private let recognizer: SFSpeechRecognizer
        private let request: SFSpeechAudioBufferRecognitionRequest
        private let task: SFSpeechRecognitionTask

        init(recognizer: SFSpeechRecognizer, request: SFSpeechAudioBufferRecognitionRequest, task: SFSpeechRecognitionTask) {
            self.recognizer = recognizer
            self.request = request
            self.task = task
        }

        func append(_ buffer: AVAudioPCMBuffer) { request.append(buffer) }
        func end() { request.endAudio() }
        func cancel() { task.cancel() }
    }
}

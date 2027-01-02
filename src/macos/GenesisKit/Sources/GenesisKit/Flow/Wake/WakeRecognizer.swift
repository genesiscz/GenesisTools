import AVFoundation
import Speech

/// One recognized word with its place in the sound the recognition was fed, in seconds. A partial result carries zeros.
struct WakeSegment: Equatable, Sendable {
    var text: String
    var start: Double
    var duration: Double
}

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
    /// `heard` gets the whole text of the utterance so far and its words; `ended` comes once, after the last one, and
    /// says if the recognition failed.
    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String, [WakeSegment]) -> Void,
               ended: @escaping @MainActor (Bool) -> Void) throws -> WakeRecognition
}

/// What the listener asks of `SFSpeechRecognizer`, so a test can stand in for a language without a model.
protocol WakeSpeechEngine: AnyObject {
    var isAvailable: Bool { get }
    var supportsOnDeviceRecognition: Bool { get }
    func recognitionTask(with request: SFSpeechRecognitionRequest,
                         resultHandler: @escaping (SFSpeechRecognitionResult?, Error?) -> Void) -> SFSpeechRecognitionTask
}

extension SFSpeechRecognizer: WakeSpeechEngine {}

/// Apple's recognizer, on this Mac only. There is no path to the server: a language without a model is refused.
struct AppleWakeRecognizer: WakeRecognizing {
    var engine: (String) -> WakeSpeechEngine? = { SFSpeechRecognizer(locale: Locale(identifier: $0)) }

    func supportsOnDevice(_ localeIdentifier: String) -> Bool {
        engine(localeIdentifier)?.supportsOnDeviceRecognition ?? false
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

    /// Sound with no words in it, and a request that was cancelled, are ordinary ends. Apple lists the numbers at
    /// `SFSpeechRecognitionTask.error`.
    nonisolated static func isFailure(_ error: Error) -> Bool {
        let error = error as NSError
        switch (error.domain, error.code) {
        case ("kAFAssistantErrorDomain", 1110), ("kAFAssistantErrorDomain", 216), ("kLSRErrorDomain", 301): return false
        default: return true
        }
    }

    func begin(localeIdentifier: String, phrase: String, heard: @escaping @MainActor (String, [WakeSegment]) -> Void,
               ended: @escaping @MainActor (Bool) -> Void) throws -> WakeRecognition {
        guard let recognizer = engine(localeIdentifier),
              recognizer.isAvailable, recognizer.supportsOnDeviceRecognition else {
            throw CompanionSpeechError.onDeviceUnavailable(localeIdentifier)
        }
        let request = Self.request(phrase: phrase)
        let task = recognizer.recognitionTask(with: request) { result, error in
            let text = result?.bestTranscription.formattedString
            let words = result?.bestTranscription.segments.map {
                WakeSegment(text: $0.substring, start: $0.timestamp, duration: $0.duration)
            } ?? []
            let over = error != nil || (result?.isFinal ?? false)
            let failed = error.map(Self.isFailure) ?? false
            if failed, let error = error as NSError? {
                FlowFocusLog.flow.error("wake: a recognition failed: \(error.domain) \(error.code)")
            }
            Task { @MainActor in
                if let text { heard(text, words) }
                if over { ended(failed) }
            }
        }
        return Recognition(recognizer: recognizer, request: request, task: task)
    }

    private final class Recognition: WakeRecognition, @unchecked Sendable {
        private let recognizer: WakeSpeechEngine
        private let request: SFSpeechAudioBufferRecognitionRequest
        private let task: SFSpeechRecognitionTask

        init(recognizer: WakeSpeechEngine, request: SFSpeechAudioBufferRecognitionRequest, task: SFSpeechRecognitionTask) {
            self.recognizer = recognizer
            self.request = request
            self.task = task
        }

        func append(_ buffer: AVAudioPCMBuffer) { request.append(buffer) }
        func end() { request.endAudio() }
        func cancel() { task.cancel() }
    }
}

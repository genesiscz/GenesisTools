import AVFoundation
import Foundation
import SnapshotSupport
import Speech

/// Speech to words on this Mac: 16-bit mono sound on stdin, JSON lines on stdout.
///
///     {"kind":"ready"}                            the models are loaded
///     {"kind":"start"}                            somebody speaks
///     {"kind":"partial","text":…,"language":…}    the words so far; they may still change
///     {"kind":"pause","text":…,"language":…}      a short silence; a quick guess at the sentence
///     {"kind":"final","text":…,"language":…}      a longer silence; the whole sentence
///
/// Two ears hear the same sound. A recognizer gives its last word at once when it is told that the sentence is over,
/// but it then understands the rest of the sentence badly. So the quick ear is told at the first short silence, and
/// the careful one only at the end. Each ear has one recognizer for each language, and the one that is most sure of
/// its words is reported.
///
/// No sound and no word leaves this Mac. The microphone is not opened here: the caller sends the sound.
@available(macOS 26, *)
private actor Listener {
    private let careful: Ear
    private let quick: Ear
    private let sound: AVAudioFormat
    private let converter: AVAudioConverter?
    private let format: AVAudioFormat
    private var gate: SpeechGate
    /// The sentences that can still get words, the newest last.
    private var sentences: [HeardSentence]
    private var replies = RepliesInOrder<[String: Any]>()
    private let languages: [String]
    private var last: String?
    private var ending: Task<Void, Error>?

    init(languages: [String], rate: Double, pause: Double, end: Double) async throws {
        careful = try await Ear(languages)
        quick = try await Ear(languages)
        guard let sound = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
              let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: careful.modules.map(\.module), considering: sound) else {
            throw ObservedTreeError("These languages have no common sound format")
        }
        self.sound = sound
        self.format = format
        converter = sound == format ? nil : AVAudioConverter(from: sound, to: format)
        gate = SpeechGate(pause: pause, end: end)
        self.languages = languages
        // Words before the first sentence have a place too.
        sentences = [HeardSentence(from: 0, languages: languages)]
        for ear in [careful, quick] { try await ear.open(format) }
    }

    func read() {
        for ear in [careful, quick] {
            ear.read { [weak self] in await self?.take(ear, $0, $1) }
        }
    }

    /// `result`: nil when the recognizer has no more results.
    private func take(_ ear: Ear, _ language: String, _ result: Ear.Result?) {
        guard let result else {
            ear.progress.note(language, finalizedThrough: .infinity)
            return
        }
        // After the words are in place, so that a wait for this time finds them.
        defer { ear.progress.note(language, finalizedThrough: result.finalized) }
        let (start, end) = (result.range.start.seconds, result.range.end.seconds)
        guard let sentence = sentenceHeard(from: start, to: end, among: sentences) else { return }
        let words = String(result.text.characters)
        if ear === careful {
            sentence.careful[language]?.hear(words, from: start, to: end, confidence: sureness(result.text), final: result.final)
        } else {
            sentence.quick[language]?.hear(words, from: start, to: end, confidence: sureness(result.text), final: result.final)
        }
        guard ear === careful, sentence === sentences.last,
              let best = understood(sentence.careful, prefer: languages, last: last),
              let shown = sentence.careful[best]?.text, shown != sentence.shown else { return }
        sentence.shown = shown
        tell("partial", sentence.careful, of: sentence)
    }

    func hear(_ data: Data) {
        let frames = data.count / 2
        guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: sound, frameCapacity: AVAudioFrameCount(frames)),
              let samples = buffer.int16ChannelData?[0] else { return }
        buffer.frameLength = AVAudioFrameCount(frames)
        data.withUnsafeBytes { raw in
            UnsafeMutableRawPointer(samples).copyMemory(from: raw.baseAddress!, byteCount: frames * 2)
        }
        if let input = converted(buffer) {
            careful.feed.yield(AnalyzerInput(buffer: input))
            quick.feed.yield(AnalyzerInput(buffer: input))
        }
        for heard in gate.hear(UnsafeBufferPointer(start: samples, count: frames), rate: sound.sampleRate) {
            // The time of the step, not of the sound that came in since: that can hold the next words already.
            let time = heard.end
            switch heard.edge {
            case .began: begin(heard.start - 0.3)
            case .paused:
                guard let sentence = sentences.last else { continue }
                then { try await $0.guess(sentence, through: time) }
            case .ended:
                guard let sentence = sentences.last else { continue }
                sentence.end = time
                then { try await $0.finish(sentence, through: time) }
            }
        }
    }

    private func converted(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let converter else { return buffer }
        let room = AVAudioFrameCount(Double(buffer.frameLength) * format.sampleRate / sound.sampleRate) + 32
        guard let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: room) else { return nil }
        var used = false
        converter.convert(to: output, error: nil) { _, status in
            status.pointee = used ? .noDataNow : .haveData
            defer { used = true }
            return used ? nil : buffer
        }
        return output
    }

    private func begin(_ time: Double) {
        // One that never ended holds only noise. Two ended ones stay for the results that come late.
        let before = sentences.last
        let next = HeardSentence((before?.number ?? -1) + 1, from: time, languages: languages)
        sentences = sentences.filter { $0.end < .infinity }.suffix(2) + [next]
        if let before, before.end == .infinity { send(nil, of: before, last: true) }
        send(["kind": "start"], of: next)
    }

    /// A recognizer gives its last word only while more sound comes, so this must not hold the sound back.
    private func then(_ step: @escaping @Sendable (Listener) async throws -> Void) {
        ending = Task { [ending] in
            try await ending?.value
            try await step(self)
        }
    }

    private func guess(_ sentence: HeardSentence, through time: Double) async throws {
        try await quick.finalize(through: time)
        try await comeIn(quick, through: time)
        sentence.pauses += 1
        tell("pause", sentence.quick, of: sentence)
    }

    private func finish(_ sentence: HeardSentence, through time: Double) async throws {
        try await careful.finalize(through: time)
        try await comeIn(careful, through: time)
        report(sentence)
    }

    /// The results come on their own tasks, after the recognizer says that it is done. A recognizer that stalls must
    /// not hold the reply back for ever.
    private func comeIn(_ ear: Ear, through time: Double) async throws {
        let deadline = ContinuousClock.now + .milliseconds(250)
        while !ear.progress.covers(time, languages: languages), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    private func report(_ sentence: HeardSentence) {
        // With one silence, and that at the end, the quick ear heard the whole sentence too.
        let heard = sentence.careful.merging(sentence.pauses == 1 ? sentence.quick : [:]) { surer($0, $1) }
        last = tell("final", heard, of: sentence, last: true) ?? last
    }

    @discardableResult
    private func tell(_ kind: String, _ heard: [String: HeardWords], of sentence: HeardSentence, last isLast: Bool = false) -> String? {
        guard let best = understood(heard, prefer: languages, last: last), let words = heard[best] else {
            send(nil, of: sentence, last: isLast)
            return nil
        }
        var reply: [String: Any] = ["kind": kind, "text": words.text, "language": best]
        reply["confidence"] = words.confidence
        let others = languages.compactMap { $0 == best ? nil : heard[$0]?.text }.filter { !$0.isEmpty }
        if !others.isEmpty { reply["others"] = others }
        if speechVerbose {
            reply["heard"] = heard.mapValues { ["text": $0.text, "confidence": $0.confidence ?? -1] as [String: Any] }
        }
        send(reply, of: sentence, last: isLast)
        return best
    }

    private func send(_ reply: [String: Any]?, of sentence: HeardSentence, last: Bool = false) {
        replies.add(reply, of: sentence.number, last: last).forEach(speechReply)
    }

    /// No more sound comes.
    func end() async throws {
        for ear in [careful, quick] {
            try await ear.close()
            try await comeIn(ear, through: .infinity)
        }
        try await ending?.value
        if gate.speaking, let sentence = sentences.last { report(sentence) }
    }
}

/// How sure the recognizer is of a text, over its letters. The Czech one does not tell.
@available(macOS 26, *)
private func sureness(_ text: AttributedString) -> Double? {
    var sum = 0.0, letters = 0.0
    for run in text.runs {
        guard let confidence = run.transcriptionConfidence else { continue }
        let count = Double(text[run.range].characters.count)
        sum += confidence * count
        letters += count
    }
    return letters > 0 ? sum / letters : nil
}

/// One recognizer for each language, all on the same sound. Belongs to the listener, which is the only one to use it.
@available(macOS 26, *)
private final class Ear: @unchecked Sendable {
    struct Result {
        let text: AttributedString
        let range: CMTimeRange
        let final: Bool
        /// The results up to this time of the sound do not change any more.
        let finalized: Double
    }

    let modules: [(language: String, module: any SpeechModule)]
    let feed: AsyncStream<AnalyzerInput>.Continuation
    var progress = ResultProgress()
    private let sound: AsyncStream<AnalyzerInput>
    private let analyzer: SpeechAnalyzer

    init(_ languages: [String]) async throws {
        var modules: [(String, any SpeechModule)] = []
        for language in languages {
            modules.append((language, try await Self.module(language)))
        }
        self.modules = modules
        analyzer = SpeechAnalyzer(modules: modules.map(\.1), options: .init(priority: .userInitiated, modelRetention: .processLifetime))
        (sound, feed) = AsyncStream<AnalyzerInput>.makeStream()
    }

    /// The fast recognizer where Apple has it for the language, else the one of the keyboard dictation.
    private static func module(_ language: String) async throws -> any SpeechModule {
        let locale = Locale(identifier: language)
        let same = { (other: Locale) in other.identifier(.bcp47) == locale.identifier(.bcp47) }
        let module: any SpeechModule
        if await SpeechTranscriber.supportedLocales.contains(where: same) {
            module = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [.volatileResults, .fastResults],
                                       attributeOptions: [.transcriptionConfidence])
        } else if await DictationTranscriber.supportedLocales.contains(where: same) {
            module = DictationTranscriber(locale: locale, contentHints: [.shortForm], transcriptionOptions: [],
                                          reportingOptions: [.volatileResults, .frequentFinalization],
                                          attributeOptions: [.transcriptionConfidence])
        } else {
            throw ObservedTreeError("macOS has no speech recognition on this Mac for \(language)")
        }
        // A model that is on this Mac counts as missing until the process has asked for its language.
        _ = try await AssetInventory.reserve(locale: locale)
        guard await AssetInventory.status(forModules: [module]) == .installed else {
            throw ObservedTreeError("The speech model for \(language) is not on this Mac. Turn on Dictation for this "
                + "language in System Settings, Keyboard, and wait for the download.")
        }
        return module
    }

    func open(_ format: AVAudioFormat) async throws {
        try await analyzer.prepareToAnalyze(in: format)
        try await analyzer.start(inputSequence: sound)
    }

    /// `take` gets each result of a language, and nil after the last one.
    func read(_ take: @escaping (String, Result?) async -> Void) {
        for (language, module) in modules {
            Task {
                do {
                    if let fast = module as? SpeechTranscriber {
                        for try await result in fast.results {
                            await take(language, Result(text: result.text, range: result.range, final: result.isFinal,
                                                        finalized: result.resultsFinalizationTime.seconds))
                        }
                    } else if let slow = module as? DictationTranscriber {
                        for try await result in slow.results {
                            await take(language, Result(text: result.text, range: result.range, final: result.isFinal,
                                                        finalized: result.resultsFinalizationTime.seconds))
                        }
                    }
                    await take(language, nil)
                } catch {
                    speechReply(["kind": "error", "error": error.localizedDescription])
                    exit(1)
                }
            }
        }
    }

    /// Makes the words up to `time` final.
    func finalize(through time: Double) async throws {
        try await analyzer.finalize(through: CMTime(seconds: time, preferredTimescale: 48_000))
    }

    func close() async throws {
        feed.finish()
        try await analyzer.finalizeAndFinishThroughEndOfInput()
    }
}

private let speechVerbose = args.contains("--verbose")

private func speechReply(_ reply: [String: Any]) {
    jsonOutput(reply)
    fflush(stdout)
}

func cmdLiveSpeech() -> Never {
    guard #available(macOS 26, *) else { errorExit("Speech recognition on this Mac needs macOS 26") }
    let languages = (argValue("--languages") ?? "en-US").split(separator: ",").map(String.init)
    let rate = argValue("--rate").flatMap(Double.init) ?? 16_000
    // Measured with 40 spoken commands: 115 saves 15 ms, and the first words are lost more often.
    let pause = (argValue("--pause-ms").flatMap(Double.init) ?? 130) / 1000
    let end = (argValue("--end-ms").flatMap(Double.init) ?? 450) / 1000
    guard (1...3).contains(languages.count), (8000...48_000).contains(rate), pause >= 0.1, end >= pause, end <= 3 else {
        errorExit("live-speech takes 1 to 3 --languages, a --rate of 8000 to 48000, a --pause-ms of at least 100, and an "
            + "--end-ms from there to 3000")
    }
    Task {
        do {
            let listener = try await Listener(languages: languages, rate: rate, pause: pause, end: end)
            await listener.read()
            speechReply(["kind": "ready"])
            for await data in soundInput() { await listener.hear(data) }
            try await listener.end()
            exit(0)
        } catch {
            speechReply(["kind": "error", "error": error.localizedDescription])
            exit(1)
        }
    }
    dispatchMain()
}

private func soundInput() -> AsyncStream<Data> {
    AsyncStream { stream in
        Thread.detachNewThread {
            var odd = Data()
            while true {
                let data = odd + FileHandle.standardInput.availableData
                if data.count == odd.count { break }
                let whole = data.count & ~1
                stream.yield(data.prefix(whole))
                odd = Data(data.dropFirst(whole))
            }
            stream.finish()
        }
    }
}

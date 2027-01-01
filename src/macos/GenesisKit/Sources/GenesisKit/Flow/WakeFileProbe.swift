import AVFoundation
import Foundation
import Speech

/// `GenesisTools --wake-file`: a recorded file through the listener's gate, ring and recognizer, as the microphone would
/// play it. It answers with numbers only, never with a word that was heard, and it never asks for a grant.
public enum WakeFileProbe {
    struct Options: Equatable {
        var path: String
        var phrase = WakeSettings.defaultPhrase
        var locale = WakeSettings().localeIdentifier
    }

    struct Report: Codable, Equatable {
        var heard = false
        var phraseEndSecond: Double?
        var handedOverSeconds: Double = 0
        var timesUsable = false
        /// Of this process; the recognizer's own service is not in it.
        var processorSeconds: Double = 0
        var fileSeconds: Double = 0

        func encode(to encoder: Encoder) throws {
            var values = encoder.container(keyedBy: CodingKeys.self)
            try values.encode(heard, forKey: .heard)
            // Written as null too, so a reader sees every field.
            try values.encode(phraseEndSecond, forKey: .phraseEndSecond)
            try values.encode(handedOverSeconds, forKey: .handedOverSeconds)
            try values.encode(timesUsable, forKey: .timesUsable)
            try values.encode(processorSeconds, forKey: .processorSeconds)
            try values.encode(fileSeconds, forKey: .fileSeconds)
        }
    }

    struct RecognitionFailed: Error { let times: Int }

    static let usage = "usage: GenesisTools --wake-file <audio file> [--phrase <words>] [--language <id>]"

    static func parse(_ arguments: [String]) -> Options? {
        var rest = arguments[...]
        var path: String?
        var phrase: String?
        var locale: String?
        while let next = rest.popFirst() {
            switch next {
            case "--phrase":
                guard let value = rest.popFirst(), !value.hasPrefix("-"), !WakePhrase.normalize(value).isEmpty
                else { return nil }
                phrase = value
            case "--language":
                guard let value = rest.popFirst(), !value.hasPrefix("-") else { return nil }
                locale = value
            default:
                guard path == nil, !next.hasPrefix("-") else { return nil }
                path = next
            }
        }
        guard let path else { return nil }
        var options = Options(path: path)
        if let phrase { options.phrase = phrase }
        if let locale { options.locale = locale }
        return options
    }

    /// The exit code of the face: 0 with one JSON line, 1 with why nothing ran, 64 for a wrong call.
    @MainActor
    public static func run(_ arguments: [String]) async -> Int32 {
        await run(arguments, authorized: { SFSpeechRecognizer.authorizationStatus() == .authorized },
                  recognizer: AppleWakeRecognizer(), print: { Swift.print($0) })
    }

    @MainActor
    static func run(_ arguments: [String], authorized: () -> Bool, recognizer: WakeRecognizing,
                    print: (String) -> Void) async -> Int32 {
        func refuse(_ reason: String, _ code: Int32) -> Int32 {
            print(line(["error": reason]))
            return code
        }
        guard let options = parse(arguments) else { return refuse(usage, 64) }
        guard authorized() else {
            return refuse("Speech Recognition is not allowed for this app. Nothing was asked and nothing was read.", 1)
        }
        guard recognizer.supportsOnDevice(options.locale) else {
            return refuse("\(WakeRest.languageName(options.locale)) has no on-device speech model on this Mac.", 1)
        }
        do {
            print(line(try await report(options, recognizer: recognizer)))
            return 0
        } catch let error as RecognitionFailed {
            return refuse("The speech recognizer failed \(error.times) times, so this says nothing about the phrase.", 1)
        } catch {
            return refuse("The file could not be read: \(error.localizedDescription)", 1)
        }
    }

    private static func line(_ value: some Encodable) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let data = try? encoder.encode(value) else { return "{}" }
        return String(decoding: data, as: UTF8.self)
    }

    @MainActor
    static func report(_ options: Options, recognizer: WakeRecognizing) async throws -> Report {
        let source = try WakeFileSource(url: URL(fileURLWithPath: options.path))
        let before = processorSeconds()
        let listener = WakeListener(source: source, recognizer: recognizer, system: WakeIdleSystem(),
                                    permitted: { true }, chime: {})
        var report = Report()
        report.fileSeconds = source.seconds
        listener.heard = { [weak listener] audio, _ in
            report.heard = true
            report.phraseEndSecond = listener?.phraseEndSecond
            report.timesUsable = report.phraseEndSecond != nil
            report.handedOverSeconds = audio.reduce(0) { $0 + Double($1.frameLength) / $1.format.sampleRate }
            // As a turn would: the listener stays closed.
            listener?.setDictation(off: nil, turnRunning: true)
        }
        var settings = WakeSettings()
        settings.enabled = true
        settings.restOnBattery = false
        settings.phrase = options.phrase
        settings.localeIdentifier = options.locale
        listener.apply(settings)
        // The file in its own time, then up to a few seconds for a last result.
        var waited = 0.0
        while !report.heard, waited < source.playSeconds + 4 {
            try await Task.sleep(for: .milliseconds(100))
            waited += 0.1
        }
        listener.stop()
        // A phrase that was heard is heard. None after a failure is no answer.
        if !report.heard, listener.recognitionsFailed > 0 { throw RecognitionFailed(times: listener.recognitionsFailed) }
        report.processorSeconds = processorSeconds() - before
        return report
    }

    private static func processorSeconds() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        func seconds(_ time: timeval) -> Double { Double(time.tv_sec) + Double(time.tv_usec) / 1_000_000 }
        return seconds(usage.ru_utime) + seconds(usage.ru_stime)
    }
}

/// A file as a microphone: tap-sized buffers at the speed of the sound, then silence so the gate closes.
@MainActor
final class WakeFileSource: CompanionAudioSource {
    static let tailSeconds: Double = 2

    let seconds: Double
    var playSeconds: Double { seconds + Self.tailSeconds }
    var deviceLabel: String { "file" }
    private let format: AVAudioFormat
    private let buffers: [AVAudioPCMBuffer]
    private var playing: Task<Void, Never>?

    init(url: URL) throws {
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat
        self.format = format
        seconds = Double(file.length) / format.sampleRate
        let size = AVAudioFrameCount(format.sampleRate / 20)
        var buffers: [AVAudioPCMBuffer] = []
        while file.framePosition < file.length {
            guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: size) else { break }
            try file.read(into: buffer, frameCount: size)
            guard buffer.frameLength > 0 else { break }
            buffers.append(buffer)
        }
        for _ in 0..<Int(Self.tailSeconds * 20) {
            guard let silence = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: size) else { break }
            silence.frameLength = size
            buffers.append(silence)
        }
        self.buffers = buffers
    }

    func start(onBuffer: @escaping (AVAudioPCMBuffer) -> Void) throws -> AVAudioFormat {
        playing = Task { @MainActor [buffers] in
            for buffer in buffers {
                guard !Task.isCancelled else { return }
                onBuffer(buffer)
                try? await Task.sleep(for: .seconds(Double(buffer.frameLength) / buffer.format.sampleRate))
            }
        }
        return format
    }

    func stop() {
        playing?.cancel()
        playing = nil
    }
}

/// A Mac with nothing that rests the listener: a file is not a room.
@MainActor
final class WakeIdleSystem: WakeSystem {
    let conditions = WakeConditions()
    var onChange: (() -> Void)?
    func start() {}
    func stop() {}
}

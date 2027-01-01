import AVFoundation
import GenesisToolsHost

// GenesisTools --speak-file --voice <name> --text <text> --into <file.aiff>
//   Writes a sentence with a voice of macOS into a file, without a sound, and prints one JSON line with its length and the
//   start and end of each word, or one with an "error" and exit 1. The sound is the one of `say -o`.
package func runSpeakFile(_ args: [String]) -> Never {
    let answer = { (line: [String: Any], code: Int32) -> Never in
        if var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys, .withoutEscapingSlashes]) {
            data.append(0x0A)
            AnswerPipe.write(data)
        }
        exit(code)
    }
    guard let request = SpeakFileRequest(args) else { answer(["error": "--speak-file needs --voice <name>, --text <text> and --into <file.aiff>"], 64) }
    guard let voice = SpeakFileRequest.voice(named: request.voice, in: AVSpeechSynthesisVoice.speechVoices().map { ($0.name, $0.identifier) }).flatMap(AVSpeechSynthesisVoice.init(identifier:)) else {
        answer(["error": "macOS has no voice \"\(request.voice)\" that names its words"], 1)
    }
    let speech = AVSpeechUtterance(string: request.text), synthesizer = AVSpeechSynthesizer(), sound = SpokenSound(text: request.text, into: request.into)
    speech.voice = voice
    synthesizer.write(speech, toBufferCallback: { buffer in
        guard let pcm = buffer as? AVAudioPCMBuffer else { return }
        // An empty buffer is the end.
        guard pcm.frameLength > 0 else { answer(sound.line, sound.line["error"] == nil ? 0 : 1) }
        sound.take(pcm)
    }, toMarkerCallback: { marks in sound.take(marks.filter { $0.mark == .word }.map { ($0.textRange, $0.byteSampleOffset) }) })
    dispatchMain()
}

struct SpeakFileRequest: Equatable {
    var voice = "", text = "", into = URL(fileURLWithPath: "/")

    init?(_ args: [String]) {
        var index = 0
        while index + 1 < args.count {
            let value = args[index + 1]
            switch args[index] {
            case "--voice": voice = value
            case "--text": text = value
            case "--into": into = URL(fileURLWithPath: value)
            default: return nil
            }
            index += 2
        }
        guard index == args.count, !voice.isEmpty, !text.isEmpty, into.pathExtension == "aiff" else { return nil }
    }

    /// The identifier of a voice by its name in `say`, which adds a language that the name here does not have: "Laura (Slovak (Slovakia))".
    static func voice(named name: String, in voices: [(name: String, id: String)]) -> String? {
        (voices.first { $0.name == name } ?? voices.first { name.hasPrefix($0.name + " (") })?.id
    }
}

/// The sound of one sentence while it is made: written to its file, with the words that macOS named.
final class SpokenSound: @unchecked Sendable {
    /// Below this nobody hears a voice, and a word ends a little after the last louder sample.
    private static let quiet: Float = 0.01, tailSec = 0.05
    private let lock = NSLock()
    private let text: NSString
    private let into: URL
    private var file: AVAudioFile?
    private var samples: [Float] = []
    private var rate = 0.0, bytesPerFrame = 4
    private var starts: [(range: NSRange, byte: Int)] = []
    private var failure: String?

    init(text: String, into: URL) { (self.text, self.into) = (text as NSString, into) }

    func take(_ marks: [(range: NSRange, byte: Int)]) { lock.withLock { starts += marks } }

    func take(_ pcm: AVAudioPCMBuffer) {
        lock.withLock {
            guard failure == nil else { return }
            do {
                if file == nil {
                    (rate, bytesPerFrame) = (pcm.format.sampleRate, Int(pcm.format.streamDescription.pointee.mBytesPerFrame))
                    let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: pcm.format.channelCount,
                                                   AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: true]
                    file = try AVAudioFile(forWriting: into, settings: settings, commonFormat: pcm.format.commonFormat, interleaved: pcm.format.isInterleaved)
                }
                try file?.write(from: pcm)
                guard let channel = pcm.floatChannelData?[0] else { return samples += [Float](repeating: 1, count: Int(pcm.frameLength)) }
                samples += UnsafeBufferPointer(start: channel, count: Int(pcm.frameLength))
            } catch { failure = error.localizedDescription }
        }
    }

    /// What the face prints. Closing the file here writes its length.
    var line: [String: Any] {
        lock.withLock {
            file = nil
            if let failure { return ["error": failure] }
            guard rate > 0 else { return ["error": "the voice made no sound"] }
            let words = Self.words(text, starts: starts.map { ($0.range, $0.byte / max(1, bytesPerFrame)) }, samples: samples, rate: rate)
            return ["seconds": Double(samples.count) / rate, "words": words.map { ["word": $0.word, "start": $0.start, "end": $0.end] as [String: Any] }]
        }
    }

    /// Each word from its mark to where its voice ends, which is before the pause of a comma.
    static func words(_ text: NSString, starts: [(range: NSRange, frame: Int)], samples: [Float], rate: Double) -> [(word: String, start: Double, end: Double)] {
        let marks = starts.filter { $0.range.location != NSNotFound && NSMaxRange($0.range) <= text.length && $0.frame < samples.count }.sorted { $0.frame < $1.frame }
        return marks.enumerated().map { index, mark in
            let next = index + 1 < marks.count ? marks[index + 1].frame : samples.count
            let last = samples[mark.frame..<next].lastIndex { abs($0) > quiet } ?? next - 1
            let end = min(next, last + 1 + Int(tailSec * rate))
            let at = { (frame: Int) in (Double(frame) / rate * 1000).rounded() / 1000 }
            return (text.substring(with: mark.range), at(mark.frame), at(end))
        }
    }
}

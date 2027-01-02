// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Voice/ChatVoice.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatVoice.swift
//
//  Reads an answer with a voice of macOS, only after a press and one at a time.
//

import AVFoundation
import Combine
import NaturalLanguage

/// A voice that reads aloud. An app can give one of its own.
@MainActor public protocol ChatSpeaking: AnyObject {
    /// False when this Mac has no voice for the language. `done` is called when it ended by itself.
    func speak(_ text: String, language: String, done: @escaping @MainActor @Sendable () -> Void) -> Bool
    func stop()
}

/// The voice of macOS.
@MainActor public final class SystemSpeaker: NSObject, ChatSpeaking, AVSpeechSynthesizerDelegate {
    public override init() { super.init() }

    private var synthesizer: AVSpeechSynthesizer?
    private var current: (utterance: ObjectIdentifier, done: @MainActor @Sendable () -> Void)?

    public func speak(_ text: String, language: String, done: @escaping @MainActor @Sendable () -> Void) -> Bool {
        guard let voice = AVSpeechSynthesisVoice(language: language)
            ?? AVSpeechSynthesisVoice.speechVoices().first(where: { $0.language.hasPrefix(language + "-") })
        else { return false }
        let synthesizer = self.synthesizer ?? AVSpeechSynthesizer()
        synthesizer.delegate = self
        self.synthesizer = synthesizer
        let utterance = AVSpeechUtterance(string: text)
        utterance.voice = voice
        current = (ObjectIdentifier(utterance), done)
        synthesizer.speak(utterance)
        return true
    }

    public func stop() {
        current = nil
        synthesizer?.stopSpeaking(at: .immediate)
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let ended = ObjectIdentifier(utterance)
        Task { @MainActor in
            guard let current, current.utterance == ended else { return }
            self.current = nil
            current.done()
        }
    }
}

/// An answer as it is spoken: without the numbers of the sources and without the marks of Markdown.
public nonisolated enum SpokenText {
    /// The languages that count for more than a near one, such as Czech before Slovak. An app can give others.
    public static let languageHints: [NLLanguage: Double] = [.czech: 0.5, .english: 0.5]

    public static func of(_ answer: String) -> String {
        let lines = answer.components(separatedBy: "\n").compactMap { line -> String? in
            var line = line.trimmingCharacters(in: .whitespaces)
            // The line under the head of a table says nothing.
            if line.hasPrefix("|"), line.allSatisfy({ "|-: ".contains($0) }) { return nil }
            if line.hasPrefix("```") { return nil }
            line = line.replacing(#/^(#{1,6}|>|[-*+])\s+/#, with: "")
            if line.hasPrefix("|") {
                line = line.split(separator: "|").map { $0.trimmingCharacters(in: .whitespaces) }
                    .joined(separator: ", ")
            }
            return line
        }
        return lines.joined(separator: "\n")
            .replacing(#/\[([^\]]+)\]\([^)]*\)/#) { String($0.output.1) }
            .replacing(#/ ?\[\d+(\s*,\s*\d+)*\]/#, with: "")
            .replacing(#/\*\*|__|`/#, with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func language(of text: String, hints: [NLLanguage: Double] = languageHints) -> String {
        let recognizer = NLLanguageRecognizer()
        recognizer.languageHints = hints
        recognizer.processString(text)
        return recognizer.dominantLanguage?.rawValue ?? "en"
    }
}

/// Reads one answer at a time, only after a press.
@MainActor public final class ChatVoice: ObservableObject {
    /// The answer that is read now.
    @Published public private(set) var speaking: UUID?
    /// An answer for whose language there is no voice.
    @Published public private(set) var missing: (answer: UUID, text: String)?

    private let speaker: any ChatSpeaking
    private let languageHints: [NLLanguage: Double]

    public init(speaker: (any ChatSpeaking)? = nil, languageHints: [NLLanguage: Double] = SpokenText.languageHints) {
        self.speaker = speaker ?? SystemSpeaker()
        self.languageHints = languageHints
    }

    /// Reads the answer, or stops when it is the one that is read.
    public func toggle(_ answer: UUID, text: String) {
        let again = speaking == answer
        stop()
        guard !again else { return }
        let words = SpokenText.of(text)
        guard !words.isEmpty else { return }
        let language = SpokenText.language(of: words, hints: languageHints)
        if speaker.speak(words, language: language, done: { [weak self] in
            if self?.speaking == answer { self?.speaking = nil }
        }) {
            speaking = answer
        } else {
            let name = Locale.current.localizedString(forLanguageCode: language) ?? language
            missing = (answer, String(localized: "This Mac has no voice for \(name)."))
        }
    }

    /// False: nothing was read.
    @discardableResult
    public func stop() -> Bool {
        if missing != nil { missing = nil }
        guard speaking != nil else { return false }
        speaker.stop()
        speaking = nil
        return true
    }
}

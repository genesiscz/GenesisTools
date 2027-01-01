import AppKit

/// The voices that a video can speak with: the ones that the service names in its series, and the ones of this Mac for a
/// try. A voice of the Mac is heard at once, because it speaks here and costs nothing.
@MainActor
final class StudioVoices {
    struct Installed: Equatable { let name: String; let language: String; let id: String }

    /// Says the words now. A test and a picture have their own, so nothing is ever heard there.
    var speak: (String, ClipsStudio.Voice) -> Void
    /// Plays a sentence that was spoken already, for a voice that is not of this Mac.
    var play: (String) -> Void
    /// What a voice can be asked for in its sentences.
    var cues: (ClipsStudio.Voice) async throws -> [SpeechCue]
    private var speaker: NSSpeechSynthesizer?
    private var sound: NSSound?

    init(silent: Bool) {
        speak = { _, _ in }
        play = { _ in }
        cues = { _ in [] }
        guard !silent else { return }
        cues = { try await SpeechCue.performed(by: $0.provider, model: $0.model) }
        speak = { [weak self] in self?.say($0, $1) }
        play = { [weak self] path in
            self?.stop()
            self?.sound = NSSound(contentsOfFile: path, byReference: true)
            self?.sound?.play()
        }
    }

    static let installed: [Installed] = {
        var names: Set<String> = []
        return NSSpeechSynthesizer.availableVoices.compactMap { voice in
            let about = NSSpeechSynthesizer.attributes(forVoice: voice)
            // The voices without a gender are the jokes of the system: bells, bubbles, robots.
            guard let name = about[.name] as? String, let locale = about[.localeIdentifier] as? String, about[.gender] as? String != "VoiceGenderNeuter",
                  names.insert(name).inserted else { return nil }
            return Installed(name: name, language: locale.replacingOccurrences(of: "_", with: "-"), id: voice.rawValue)
        }
    }()

    static func installed(for language: String) -> [Installed] {
        let short = language.prefix(2)
        return installed.filter { $0.language.hasPrefix(short) }.sorted { $0.name < $1.name }
    }

    /// The languages that a new video can have: the ones that a voice of this Mac speaks.
    static let languages: [(code: String, name: String)] = {
        let english = Locale(identifier: "en")
        return Set(installed.map { String($0.language.prefix(2)) }).compactMap { code in
            english.localizedString(forLanguageCode: code).map { (code, $0) }
        }
        .sorted { $0.name < $1.name }
    }()

    static func language(_ code: String) -> String { Locale(identifier: "en").localizedString(forLanguageCode: String(code.prefix(2))) ?? code }

    func stop() {
        speaker?.stopSpeaking()
        sound?.stop()
    }

    private func say(_ words: String, _ voice: ClipsStudio.Voice) {
        stop()
        guard let known = Self.installed.first(where: { $0.name == voice.name }) else { return NSSound.beep() }
        speaker = NSSpeechSynthesizer(voice: .init(rawValue: known.id))
        speaker?.startSpeaking(words)
    }
}

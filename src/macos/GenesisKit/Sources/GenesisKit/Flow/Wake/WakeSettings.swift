import Foundation

/// The wake word's settings, kept with Clicky's preferences (`clicky.preferences.v1`, key `wakeWord`).
public struct WakeSettings: Codable, Equatable, Sendable {
    public static let defaultPhrase = "hey genesis"
    public static let silenceRange = 1...10

    public var enabled = false
    public var phrase = WakeSettings.defaultPhrase
    public var localeIdentifier = "en-US"
    public var restOnBattery = true
    public var sound = true
    /// Quiet after the last word that ends a turn the wake word started. There is no key to let go.
    public var silenceSeconds = 2

    public init() {}

    /// Every key is optional, so preferences saved by an older build keep their values and take the new defaults.
    public init(from decoder: Decoder) throws {
        self.init()
        let values = try decoder.container(keyedBy: CodingKeys.self)
        enabled = try values.decodeIfPresent(Bool.self, forKey: .enabled) ?? enabled
        phrase = try values.decodeIfPresent(String.self, forKey: .phrase) ?? phrase
        localeIdentifier = try values.decodeIfPresent(String.self, forKey: .localeIdentifier) ?? localeIdentifier
        restOnBattery = try values.decodeIfPresent(Bool.self, forKey: .restOnBattery) ?? restOnBattery
        sound = try values.decodeIfPresent(Bool.self, forKey: .sound) ?? sound
        silenceSeconds = try values.decodeIfPresent(Int.self, forKey: .silenceSeconds) ?? silenceSeconds
        normalize()
    }

    public mutating func normalize() {
        if WakePhrase.normalize(phrase).isEmpty { phrase = Self.defaultPhrase }
        silenceSeconds = min(Self.silenceRange.upperBound, max(Self.silenceRange.lowerBound, silenceSeconds))
    }

    /// What the owner of dictation reads at its start; a later change arrives with `FlowSession.reloadWake`.
    static func stored(in defaults: UserDefaults = .standard) -> WakeSettings {
        guard let data = defaults.data(forKey: "clicky.preferences.v1"),
              let saved = try? JSONDecoder().decode(ClickyPreferences.self, from: data) else { return WakeSettings() }
        return saved.wakeWord
    }
}

/// What the listener does now. It carries no word that was heard, so it may cross to another process and into a log.
public struct WakeStatus: Codable, Equatable, Sendable {
    public enum State: String, Codable, Sendable {
        case off, resting, listening, heard
    }

    public var state: State
    /// Why it rests, as a sentence.
    public var reason: String?

    public init(_ state: State, reason: String? = nil) {
        self.state = state
        self.reason = reason
    }

    public static let off = WakeStatus(.off)

    public var sentence: String {
        switch state {
        case .off: return "Off. The microphone is closed."
        case .resting: return "Resting, the microphone is closed. \(reason ?? "")"
        case .listening: return "Listening for the phrase."
        case .heard: return "Heard you. Dictating."
        }
    }
}

/// Why an enabled listener keeps the microphone closed. The first that applies is shown.
enum WakeRest: Equatable {
    case permission
    case language(String)
    case dictation(String)
    case turn
    case call
    case microphoneUseUnknown
    case locked
    case screenSaver
    case asleep
    case battery
    case microphoneFailed
    case microphoneChanged
    case recognitionFailed

    var sentence: String {
        switch self {
        case .permission: return "Allow Microphone and Speech Recognition first."
        case .language(let id):
            return "\(Self.languageName(id)) has no on-device speech model on this Mac, and the wake word never uses Apple's server."
        case .dictation(let reason): return reason
        case .turn: return "A dictation turn is running."
        case .call: return "Another app or recording uses the microphone."
        case .microphoneUseUnknown: return "macOS does not say which apps use the microphone."
        case .locked: return "The screen is locked."
        case .screenSaver: return "The screen saver runs."
        case .asleep: return "The screens are asleep."
        case .battery: return "The Mac runs on battery."
        case .microphoneFailed: return "The microphone did not open. It tries again later."
        case .microphoneChanged: return "The microphone changed. It opens again shortly."
        case .recognitionFailed: return "Speech recognition does not work now. It tries again later."
        }
    }

    /// The name of a language for a person: "Czech (Czechia)", not "cs-CZ".
    static func languageName(_ identifier: String) -> String {
        Locale(identifier: "en_US").localizedString(forIdentifier: identifier) ?? identifier
    }
}

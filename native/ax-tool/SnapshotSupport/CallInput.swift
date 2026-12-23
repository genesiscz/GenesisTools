import Foundation

/// Which microphone a recording keeps to: the one the call app has open, the system's default input, or the one it
/// started with.
public enum MicrophoneFollow: String, CaseIterable {
    case call, system, off
}

/// Why a recording uses its microphone. The recording stores the raw value beside the device.
public enum MicrophoneReason: String {
    /// The call app has this device open.
    case call
    /// The system's default input.
    case system = "default"
    /// The device a person named.
    case fixed
    /// The device before it went away or stopped.
    case gone
    /// The default input is a Bluetooth microphone that no app uses, so another device is used.
    case bluetoothIdle = "bluetooth-idle"
    /// This Mac has no default input, or it could not be opened.
    case noDefault = "no-default"
}

public struct InputDevice: Equatable {
    public let id: String
    public let name: String
    /// `built-in`, `usb`, `bluetooth`, `bluetooth-le`, `aggregate`, `virtual`, …
    public let transport: String

    public init(id: String, name: String, transport: String) {
        self.id = id
        self.name = name
        self.transport = transport
    }

    public var isBluetooth: Bool { transport.hasPrefix("bluetooth") }
    fileprivate var isSoftware: Bool { ["aggregate", "virtual"].contains(transport) }
    /// A microphone at this Mac: a cable or the Mac itself, no wireless device and no software one.
    fileprivate var isWired: Bool { !isBluetooth && !isSoftware && !["continuity", "airplay", "unknown"].contains(transport) }
}

/// A process that has an input device open now.
public struct ListeningProcess: Equatable {
    /// Its own bundle id and the one of the app it works for.
    public let bundleIds: [String]
    /// The input devices it has open, by id.
    public let devices: [String]
    /// This recorder, or another one of the same program.
    public let isOurs: Bool

    public init(bundleIds: [String], devices: [String], isOurs: Bool = false) {
        self.bundleIds = bundleIds
        self.devices = devices
        self.isOurs = isOurs
    }
}

/// What Core Audio says now, in plain data.
public struct InputScene: Equatable {
    public var devices: [InputDevice]
    public var defaultInput: String?
    public var listeners: [ListeningProcess]

    public init(devices: [InputDevice], defaultInput: String?, listeners: [ListeningProcess] = []) {
        self.devices = devices
        self.defaultInput = defaultInput
        self.listeners = listeners
    }
}

public struct InputChoice: Equatable {
    public let device: InputDevice
    public let reason: MicrophoneReason

    public init(device: InputDevice, reason: MicrophoneReason) {
        self.device = device
        self.reason = reason
    }
}

/// The rule of the choice, without Core Audio and without time.
///
/// The recorder is never the first to open a Bluetooth microphone, because opening it switches the headphones to the
/// poor telephone sound. Only a device that a person named is exempt.
public struct CallInputRule: Equatable {
    public var follow: MicrophoneFollow
    /// A device that a person named; it wins while it is there.
    public var fixed: String?
    /// The bundle ids of the apps whose use of a microphone counts as a call.
    public var callApps: Set<String>

    public init(follow: MicrophoneFollow, fixed: String? = nil, callApps: Set<String> = []) {
        self.follow = follow
        self.fixed = fixed
        self.callApps = callApps
    }

    /// The right device now; nil when none may be opened. `skipping`: devices that refused to open a moment ago.
    public func choose(in scene: InputScene, current: String?, skipping: Set<String> = []) -> InputChoice? {
        let usable = scene.devices.filter { !skipping.contains($0.id) }
        func device(_ id: String?) -> InputDevice? { usable.first { $0.id == id } }
        func mayOpen(_ device: InputDevice) -> Bool {
            !device.isBluetooth || scene.listeners.contains { !$0.isOurs && $0.devices.contains(device.id) }
        }

        if let named = device(fixed) { return InputChoice(device: named, reason: .fixed) }
        let held = device(current)
        if follow == .off, let held { return InputChoice(device: held, reason: .system) }

        if follow == .call {
            let open = scene.listeners
                .filter { !$0.isOurs && $0.bundleIds.contains(where: callApps.contains) }
                .flatMap(\.devices)
                .compactMap { device($0) }
                // Teams opens its own loopback device while it shares sound. A software device is the microphone only
                // when the person made it the default input.
                .filter { !$0.isSoftware || $0.id == scene.defaultInput }
            // Two calls at once, or an app with two devices: stay, else take the one the system prefers.
            if let call = open.first(where: { $0.id == current }) ?? open.first(where: { $0.id == scene.defaultInput }) ?? open.first {
                return InputChoice(device: call, reason: .call)
            }
        }

        let standard = device(scene.defaultInput)
        if let standard, mayOpen(standard) { return InputChoice(device: standard, reason: .system) }
        let other = held.flatMap { mayOpen($0) ? $0 : nil }
            ?? usable.first { $0.transport == "built-in" }
            ?? usable.first(where: \.isWired)
        return other.map { InputChoice(device: $0, reason: standard == nil ? .noDefault : .bluetoothIdle) }
    }
}

/// The rule over time: a change counts once it has been the same for `settleSeconds`, because headphones report several
/// changes while they connect. A device that went away is left at once.
public struct InputFollower {
    public enum Step: Equatable {
        case keep
        /// Look again at this time; nothing else will report it.
        case wait(until: TimeInterval)
        case open(InputChoice)
        /// No device records and none may be opened. The next change of the scene decides, or this time.
        case nothing(retryAt: TimeInterval?)
    }

    public var rule: CallInputRule
    public private(set) var current: String?
    private let settleSeconds: TimeInterval
    private var pending: (id: String, since: TimeInterval)?
    private var refusals: [String: (until: TimeInterval, wait: TimeInterval)] = [:]
    private static let firstRefusalWait: TimeInterval = 5
    private static let longestRefusalWait: TimeInterval = 60

    public init(rule: CallInputRule, settleSeconds: TimeInterval = 1) {
        self.rule = rule
        self.settleSeconds = settleSeconds
    }

    public mutating func look(at scene: InputScene, now: TimeInterval) -> Step {
        let refused = refusals.filter { $0.value.until > now }
        let skipping = Set(refused.keys)
        let choice = rule.choose(in: scene, current: current, skipping: skipping)
        let alive = current.map { id in !skipping.contains(id) && scene.devices.contains { $0.id == id } } ?? false
        // A device that refused is asked again later, and no change of the scene reports that moment.
        let retry = refused.filter { id, _ in scene.devices.contains { $0.id == id } }.values.map(\.until).min()
        let idle: Step = retry.map { .wait(until: $0) } ?? .keep

        guard let choice else {
            pending = nil
            return alive ? idle : .nothing(retryAt: retry)
        }

        guard alive else {
            pending = nil
            return .open(choice)
        }

        guard choice.device.id != current else {
            pending = nil
            return idle
        }

        if let pending, pending.id == choice.device.id {
            // A timer for exactly that moment may fire a hair early.
            guard now - pending.since < settleSeconds - 0.001 else {
                self.pending = nil
                return .open(choice)
            }
            return .wait(until: pending.since + settleSeconds)
        }

        pending = (choice.device.id, now)
        return .wait(until: now + settleSeconds)
    }

    /// The device delivers sound now.
    public mutating func opened(_ id: String) {
        current = id
        refusals[id] = nil
    }

    /// Nothing records any more.
    public mutating func lost() {
        current = nil
        pending = nil
    }

    /// The device did not open, gave no sound, or stopped with an error: it is left out for a while, each time longer.
    public mutating func refused(_ id: String, now: TimeInterval) {
        let wait = min(Self.longestRefusalWait, (refusals[id]?.wait).map { $0 * 2 } ?? Self.firstRefusalWait)
        refusals[id] = (now + wait, wait)
    }
}

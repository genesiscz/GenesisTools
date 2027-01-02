import AppKit
import CoreAudio
import Foundation

/// What the Mac does that keeps the listener quiet.
struct WakeConditions: Equatable {
    var locked = false
    var screenSaver = false
    var asleep = false
    var onBattery = false
    /// Nil: macOS does not say, and the listener then rests.
    var otherAppUsesMicrophone: Bool? = false
    /// The default input device: a change means the open engine listens to the wrong one.
    var inputDevice: UInt32 = 0
}

@MainActor
protocol WakeSystem: AnyObject {
    var conditions: WakeConditions { get }
    var onChange: (() -> Void)? { get set }
    func start()
    func stop()
}

/// By events only: `ActivityGate` for the screen and the power, Core Audio for the microphone. No timer.
final class MacWakeSystem: WakeSystem {
    var onChange: (() -> Void)?
    private let gate = ActivityGate()
    private let microphone = MicrophoneUseWatch()
    private var started = false

    private let center: NotificationCenter
    private var active: NSObjectProtocol?

    init(center: NotificationCenter = .default) {
        self.center = center
    }

    var conditions: WakeConditions {
        Self.conditions(gate.reasons, otherAppUsesMicrophone: microphone.otherAppUsesMicrophone(),
                        inputDevice: microphone.defaultInput())
    }

    static func conditions(_ reasons: Set<ActivityPauseReason>, otherAppUsesMicrophone: Bool?,
                           inputDevice: UInt32) -> WakeConditions {
        WakeConditions(
            locked: reasons.contains(.screenLocked) || reasons.contains(.sessionInactive),
            screenSaver: reasons.contains(.screenSaver),
            asleep: reasons.contains(.screensAsleep) || reasons.contains(.systemSleep),
            onBattery: reasons.contains(.onBattery),
            otherAppUsesMicrophone: otherAppUsesMicrophone,
            inputDevice: inputDevice)
    }

    func start() {
        guard !started else { return }
        started = true
        // Both read the current state as they start; the caller reads it once after, never half of it.
        gate.start()
        microphone.start()
        gate.onChange = { [weak self] _ in self?.onChange?() }
        microphone.onChange = { [weak self] in self?.onChange?() }
        // A grant given or taken away in System Settings posts nothing; coming back to the app is the sign to look.
        active = center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) {
            [weak self] _ in
            MainActor.assumeIsolated { self?.onChange?() }
        }
    }

    func stop() {
        guard started else { return }
        started = false
        gate.onChange = nil
        gate.stop()
        microphone.onChange = nil
        microphone.stop()
        if let active { center.removeObserver(active) }
        active = nil
    }
}

/// Which processes record now, from Core Audio's process objects (macOS 14.2), the facts `ax-tool audio-inputs` gives
/// the meeting detection. Reading them needs no permission: it says who listens, never what.
@MainActor
final class MicrophoneUseWatch {
    struct Process: Equatable {
        var pid: pid_t
        var bundleId: String?
        var recording: Bool
    }

    var onChange: (() -> Void)?
    private var listened: [AudioObjectID: AudioObjectPropertyListenerBlock] = [:]
    private var systemBlock: AudioObjectPropertyListenerBlock?
    private static let system = AudioObjectID(kAudioObjectSystemObject)

    /// macOS's own listeners that stay on.
    static let notACall: Set<String> = ["com.apple.CoreSpeech", "com.apple.Siri"]

    /// `ownPid` is the process of the listener, which is also dictation's with its pre-roll. Every other process counts,
    /// also another face of this app: it records for a meeting, a voice note or a terminal.
    static func anotherProcessRecords(_ processes: [Process], ownPid: pid_t) -> Bool {
        processes.contains { process in
            guard process.recording, process.pid != ownPid else { return false }
            guard let bundle = process.bundleId else { return true }
            return !notACall.contains(bundle)
        }
    }

    func start() {
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            MainActor.assumeIsolated {
                self?.follow()
                self?.onChange?()
            }
        }
        systemBlock = block
        var selectors = [kAudioHardwarePropertyDefaultInputDevice]
        if #available(macOS 14.2, *) { selectors.append(kAudioHardwarePropertyProcessObjectList) }
        for selector in selectors {
            var address = Self.address(selector)
            AudioObjectAddPropertyListenerBlock(Self.system, &address, .main, block)
        }
        follow()
    }

    func stop() {
        if let systemBlock {
            var selectors = [kAudioHardwarePropertyDefaultInputDevice]
            if #available(macOS 14.2, *) { selectors.append(kAudioHardwarePropertyProcessObjectList) }
            for selector in selectors {
                var address = Self.address(selector)
                AudioObjectRemovePropertyListenerBlock(Self.system, &address, .main, systemBlock)
            }
        }
        systemBlock = nil
        guard #available(macOS 14.2, *) else { return }
        for (object, block) in listened {
            var address = Self.address(kAudioProcessPropertyIsRunningInput)
            AudioObjectRemovePropertyListenerBlock(object, &address, .main, block)
        }
        listened = [:]
    }

    func defaultInput() -> UInt32 {
        AudioDevices.systemDefaultInput()?.id ?? 0
    }

    func otherAppUsesMicrophone() -> Bool? {
        guard #available(macOS 14.2, *), let objects = processObjects() else { return nil }
        let processes = objects.map { object in
            Process(pid: Self.number(object, kAudioProcessPropertyPID) ?? 0,
                    bundleId: Self.bundleId(object),
                    recording: (Self.number(object, kAudioProcessPropertyIsRunningInput) as UInt32? ?? 0) != 0)
        }
        return Self.anotherProcessRecords(processes, ownPid: getpid())
    }

    /// Listens to each process that came; one that ended takes its listener along.
    private func follow() {
        guard #available(macOS 14.2, *), let now = processObjects() else { return }
        let current = Set(now)
        listened = listened.filter { current.contains($0.key) }
        for object in now where listened[object] == nil {
            let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                MainActor.assumeIsolated { self?.onChange?() }
            }
            var address = Self.address(kAudioProcessPropertyIsRunningInput)
            if AudioObjectAddPropertyListenerBlock(object, &address, .main, block) == noErr { listened[object] = block }
        }
    }

    @available(macOS 14.2, *)
    private func processObjects() -> [AudioObjectID]? {
        var address = Self.address(kAudioHardwarePropertyProcessObjectList)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(Self.system, &address, 0, nil, &size) == noErr else { return nil }
        var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        guard !objects.isEmpty else { return [] }
        guard AudioObjectGetPropertyData(Self.system, &address, 0, nil, &size, &objects) == noErr else { return nil }
        return Array(objects.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    private static func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                   mElement: kAudioObjectPropertyElementMain)
    }

    private static func number<T: FixedWidthInteger>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> T? {
        var address = address(selector)
        var value: T = 0
        var size = UInt32(MemoryLayout<T>.size)
        return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : nil
    }

    @available(macOS 14.2, *)
    private static func bundleId(_ object: AudioObjectID) -> String? {
        var address = address(kAudioProcessPropertyBundleID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr,
              let text = value?.takeRetainedValue() as String?, !text.isEmpty else { return nil }
        return text
    }
}

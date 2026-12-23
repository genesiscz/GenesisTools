import CoreMedia
import Foundation
import SnapshotSupport

/// One open microphone.
protocol MicrophoneConnection: AnyObject {
    /// Ends the sound. No buffer comes after it returned.
    func close()
}

/// What `FollowedMicrophone` needs of Core Audio and AVFoundation, so a test scripts both.
protocol MicrophoneHardware: AnyObject {
    func scene() -> InputScene
    /// Calls `changed` when the scene may be another one. It polls nothing.
    func watch(_ changed: @escaping () -> Void)
    func unwatch()
    /// Opens a device and delivers its buffers on `queue`, with host-clock times. `lost`: it stopped by itself.
    func open(_ id: String, queue: DispatchQueue, deliver: @escaping (CMSampleBuffer) -> Void,
              lost: @escaping (String) -> Void) throws -> MicrophoneConnection
}

/// The microphone of a recording: opens the right device, changes to another one while it records, and says so.
///
/// The new device opens while the old one still records, and takes over with its first buffer, so a change of a device
/// that is still there loses no sound. The segment writer stays; it trims the overlap by capture time.
final class FollowedMicrophone {
    /// A microphone that records from now on. `lostMs`: the sound that is missing before it.
    struct Change {
        let choice: InputChoice
        let time: CMTime
        let lostMs: Int?
        /// Why the device before it stopped, when it did.
        let cause: String?
    }

    private final class Link {
        let choice: InputChoice
        let cause: String?
        var connection: MicrophoneConnection?
        init(_ choice: InputChoice, cause: String?) {
            self.choice = choice
            self.cause = cause
        }
    }

    /// How long an opened device may take to give its first sound; headphones need about a second.
    static let firstSoundSeconds: TimeInterval = 4

    var changed: ((Change) -> Void)?
    /// No microphone records until further notice, and why.
    var lost: ((String) -> Void)?
    /// A recording that follows nothing ends here with the reason, as before.
    var failed: ((String) -> Void)?
    var warned: ((String) -> Void)?

    private let hardware: MicrophoneHardware
    private let samples: DispatchQueue
    private let append: (CMSampleBuffer) -> Void
    private let now: () -> TimeInterval
    /// Opening a device blocks, so it never runs on the sample queue.
    private let work = DispatchQueue(label: "ax-tool.microphone", qos: .userInitiated)

    // On `work`.
    private var follower: InputFollower
    private let follows: Bool
    private var recording: Link?
    private var arriving: Link?
    private var stopped = false
    /// Why nothing records, from the moment a device was lost until the next one gives sound.
    private var silentCause: String?
    private var silenceReported = false
    private var startedAt: TimeInterval = 0
    /// A device failed, or none could open: what is missing before the first sound is then a loss, not a start-up.
    private var soundMissed = false
    private var timer: DispatchWorkItem?

    // On `samples`.
    private var live: Link?
    private var next: Link?
    private var soundEnd: CMTime?

    /// `rule` nil: the default input at the start, or `fixed`, and no change by itself.
    init(hardware: MicrophoneHardware, rule: CallInputRule?, fixed: String?, samples: DispatchQueue,
         settleSeconds: TimeInterval = 1, now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
         append: @escaping (CMSampleBuffer) -> Void) {
        self.hardware = hardware
        self.samples = samples
        self.append = append
        self.now = now
        follows = rule != nil
        var kept = rule ?? CallInputRule(follow: .off)
        kept.fixed = fixed
        follower = InputFollower(rule: kept, settleSeconds: settleSeconds)
    }

    /// Answers after the first device is open. It throws when no device opened, unless one may still come: a Mac whose
    /// only microphones are Bluetooth ones that nobody uses starts without a microphone.
    func start() throws {
        try work.sync {
            startedAt = now()
            guard follows else { return try openPlain() }
            hardware.watch { [weak self] in
                self?.work.async { self?.look() }
            }
            var firstError: Error?
            while recording == nil, arriving == nil {
                switch follower.look(at: hardware.scene(), now: now()) {
                case .open(let choice):
                    do { try open(choice, cause: nil) } catch {
                        firstError = firstError ?? error
                        follower.refused(choice.device.id, now: now())
                    }
                case .keep, .wait, .nothing:
                    if let firstError {
                        hardware.unwatch()
                        throw firstError
                    }
                    guard hardware.scene().devices.contains(where: \.isBluetooth) else {
                        hardware.unwatch()
                        throw audioInputError("The microphone is unavailable.")
                    }
                    silentCause = "only Bluetooth microphones are here and no app uses one"
                    soundMissed = true
                    return reportSilence()
                }
            }
        }
    }

    /// A person chose this device. It stays chosen while it is there.
    func choose(_ id: String) throws {
        try work.sync {
            guard !stopped else { return }
            guard let device = hardware.scene().devices.first(where: { $0.id == id }) else {
                throw audioInputError("Microphone unavailable.")
            }
            let before = follower.rule.fixed
            follower.rule.fixed = id
            if follower.current == id, arriving == nil { return }
            do { try open(InputChoice(device: device, reason: .fixed), cause: nil) } catch {
                follower.rule.fixed = before
                // The attempt replaced a device that gave no sound yet, so nothing may be open now.
                if recording == nil, arriving == nil {
                    if follows { look() } else { failed?(error.localizedDescription) }
                }
                throw error
            }
        }
    }

    func stop() {
        work.sync {
            stopped = true
            timer?.cancel()
            hardware.unwatch()
            samples.sync {
                live = nil
                next = nil
            }
            arriving?.connection?.close()
            recording?.connection?.close()
            arriving = nil
            recording = nil
        }
    }

    private func openPlain() throws {
        let scene = hardware.scene()
        let wanted = follower.rule.fixed ?? scene.defaultInput
        guard let device = scene.devices.first(where: { $0.id == wanted }) else {
            throw audioInputError("The microphone is unavailable.")
        }
        try open(InputChoice(device: device, reason: follower.rule.fixed == nil ? .system : .fixed), cause: nil)
    }

    private func look() {
        guard follows, !stopped else { return }
        // A device that is about to take over is judged by its first sound or by its deadline.
        if let arriving {
            guard !hardware.scene().devices.contains(where: { $0.id == arriving.choice.device.id }) else { return }
            drop(arriving, cause: "\(arriving.choice.device.name) went away")
        }
        let scene = hardware.scene()
        let gone = recording.flatMap { link in
            scene.devices.contains { $0.id == link.choice.device.id } ? nil : "\(link.choice.device.name) went away"
        }
        switch follower.look(at: scene, now: now()) {
        case .keep:
            break
        case .wait(let until):
            lookAgain(at: until)
        case .open(let choice):
            if let gone { release(gone) }
            let next = silentCause == nil ? choice : InputChoice(device: choice.device, reason: .gone)
            do { try open(next, cause: silentCause) } catch {
                refuse(choice, error.localizedDescription)
            }
        case .nothing(let retryAt):
            if let retryAt { lookAgain(at: retryAt) }
            if let gone { release(gone) }
            reportSilence()
        }
    }

    private func lookAgain(at time: TimeInterval) {
        timer?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.look() }
        timer = item
        work.asyncAfter(deadline: .now() + max(0.01, time - now()), execute: item)
    }

    private func open(_ choice: InputChoice, cause: String?) throws {
        if let arriving { drop(arriving, cause: nil) }
        let link = Link(choice, cause: cause)
        samples.sync { next = link }
        do {
            link.connection = try hardware.open(choice.device.id, queue: samples, deliver: { [weak self, weak link] buffer in
                guard let self, let link else { return }
                receive(buffer, from: link)
            }, lost: { [weak self, weak link] reason in
                self?.work.async { [weak self] in
                    guard let self, let link else { return }
                    ended(link, reason)
                }
            })
        } catch {
            samples.sync { if next === link { next = nil } }
            throw error
        }
        arriving = link
        // The first device of a recording that follows nothing may take as long as it wants: there is no other.
        guard follows || recording != nil else { return }
        work.asyncAfter(deadline: .now() + Self.firstSoundSeconds) { [weak self, weak link] in
            guard let self, let link, arriving === link else { return }
            drop(link, cause: nil)
            refuse(link.choice, "no sound within \(Int(Self.firstSoundSeconds)) s")
        }
    }

    /// On `samples`: the first buffer of the new device ends the old one.
    private func receive(_ buffer: CMSampleBuffer, from link: Link) {
        let time = CMSampleBufferGetPresentationTimeStamp(buffer)
        if next === link {
            next = nil
            live = link
            let first = soundEnd == nil
            let missing = soundEnd.map { CMTimeGetSeconds(CMTimeSubtract(time, $0)) }
            let lostMs = missing.flatMap { $0 > 0.005 ? Int(($0 * 1000).rounded()) : nil }
            work.async { [weak self] in self?.tookOver(link, at: time, first: first, lostMs: lostMs) }
        }
        guard live === link else { return }
        soundEnd = CMTimeAdd(time, CMSampleBufferGetDuration(buffer))
        append(buffer)
    }

    private func tookOver(_ link: Link, at time: CMTime, first: Bool, lostMs: Int?) {
        guard !stopped, arriving === link else { return }
        let lostMs = lostMs ?? (first && soundMissed ? Int(((now() - startedAt) * 1000).rounded()) : nil)
        let old = recording
        recording = link
        arriving = nil
        silentCause = nil
        silenceReported = false
        follower.opened(link.choice.device.id)
        old?.connection?.close()
        changed?(Change(choice: link.choice, time: time, lostMs: lostMs, cause: link.cause))
        look()
    }

    /// The connection stopped by itself: its device reported an error or was unplugged.
    private func ended(_ link: Link, _ reason: String) {
        guard !stopped else { return }
        if arriving === link {
            drop(link, cause: nil)
            return refuse(link.choice, reason)
        }
        guard recording === link else { return }
        // Without a rule a chosen device that is still opening takes over; with none, this is the end.
        guard follows || arriving != nil else {
            failed?(reason)
            return
        }
        warned?("The microphone \(link.choice.device.name) stopped: \(reason)")
        release("\(link.choice.device.name) stopped")
        follower.refused(link.choice.device.id, now: now())
        look()
    }

    private func refuse(_ choice: InputChoice, _ reason: String) {
        // Without a rule nothing else is ever opened, so a recording with no microphone left ends here.
        guard follows || recording != nil else {
            failed?(reason)
            return
        }
        warned?("The microphone \(choice.device.name) did not open: \(reason)")
        soundMissed = true
        follower.refused(choice.device.id, now: now())
        look()
    }

    private func drop(_ link: Link, cause: String?) {
        samples.sync {
            if next === link { next = nil }
            // Its first buffer came in the same moment: the device before it goes on.
            if live === link { live = recording }
        }
        link.connection?.close()
        if arriving === link { arriving = nil }
        if let cause, recording == nil { silentCause = silentCause ?? cause }
    }

    private func release(_ cause: String) {
        // The next device may already have given its first buffer; it stays the one that is written.
        samples.sync { if live === recording { live = nil } }
        recording?.connection?.close()
        recording = nil
        silentCause = cause
        follower.lost()
    }

    private func reportSilence() {
        guard recording == nil, arriving == nil, !silenceReported else { return }
        silenceReported = true
        lost?(silentCause ?? "no microphone is available")
    }
}

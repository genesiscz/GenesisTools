import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import SnapshotSupport

/// Core Audio reports several changed properties in one call, in no given order.
func audioAddresses(_ addresses: UnsafePointer<AudioObjectPropertyAddress>, count: UInt32,
                    name selector: AudioObjectPropertySelector) -> Bool {
    UnsafeBufferPointer(start: addresses, count: Int(count)).contains { $0.mSelector == selector }
}

/// The microphones of this Mac: Core Audio says which there are, which is the default and who uses one, and
/// AVFoundation records from one.
final class CoreAudioMicrophones: MicrophoneHardware {
    private let events = DispatchQueue(label: "ax-tool.microphone.events")
    private var listeners: [(object: AudioObjectID, address: AudioObjectPropertyAddress)] = []
    private var watchedProcesses: Set<AudioObjectID> = []
    private var block: AudioObjectPropertyListenerBlock?
    private var changed: (() -> Void)?
    private var reported = false

    func scene() -> InputScene {
        let all = audioDevices()
        let devices = all.filter { $0.inputChannels > 0 && !isPrivateAggregate($0.objectID) }
        let input: AudioObjectID? = processNumber(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultInputDevice)
        let ownName = processName(getpid())
        // Before macOS 14.2 nobody can be asked: then no app counts as a user, and a Bluetooth microphone stays closed.
        let apps = (try? listeningApps(devices: all)) ?? []
        return InputScene(
            devices: devices.map { InputDevice(id: $0.uid, name: $0.name, transport: audioTransport($0.objectID)) },
            defaultInput: devices.first { $0.objectID == input }?.uid,
            listeners: apps.map { app in
                ListeningProcess(bundleIds: [app.bundleId, app.appBundleId].compactMap { $0 }, devices: app.devices.map(\.id),
                                 isOurs: app.pid == getpid() || (ownName != nil && processName(app.pid) == ownName))
            })
    }

    /// The tap of the system sound is an aggregate device of this process. It has input channels and is no microphone.
    private func isPrivateAggregate(_ device: AudioObjectID) -> Bool {
        guard audioTransport(device) == "aggregate" else { return false }
        var address = AudioObjectPropertyAddress(mSelector: kAudioAggregateDevicePropertyComposition,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var value: Unmanaged<CFDictionary>?
        var size = UInt32(MemoryLayout<Unmanaged<CFDictionary>?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr,
              let composition = value?.takeRetainedValue() as? [String: Any] else { return false }
        return (composition[kAudioAggregateDeviceIsPrivateKey] as? NSNumber)?.boolValue ?? false
    }

    func watch(_ changed: @escaping () -> Void) {
        events.sync {
            self.changed = changed
            block = { [weak self] count, addresses in
                // On `events`. One plug of a device makes many calls; they are one change.
                guard let self else { return }
                if audioAddresses(addresses, count: count, name: kAudioHardwarePropertyProcessObjectList) { watchProcesses() }
                guard !reported else { return }
                reported = true
                events.asyncAfter(deadline: .now() + 0.1) { [weak self] in
                    guard let self else { return }
                    reported = false
                    self.changed?()
                }
            }
            let system = AudioObjectID(kAudioObjectSystemObject)
            for selector in [kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDevices, kAudioHardwarePropertyProcessObjectList] {
                listen(system, selector, kAudioObjectPropertyScopeGlobal)
            }
            watchProcesses()
        }
    }

    func unwatch() {
        events.sync {
            changed = nil
            guard let block else { return }
            for listener in listeners {
                var address = listener.address
                // An object that is gone took its listener with it, so the status says nothing.
                AudioObjectRemovePropertyListenerBlock(listener.object, &address, events, block)
            }
            listeners = []
            watchedProcesses = []
            self.block = nil
        }
    }

    private func listen(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope) {
        guard let block else { return }
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
        if AudioObjectAddPropertyListenerBlock(object, &address, events, block) == noErr { listeners.append((object, address)) }
    }

    /// Follows the processes that came; one that ended takes its listeners along.
    private func watchProcesses() {
        guard let now = try? Set(audioProcessObjects()) else { return }
        listeners.removeAll { watchedProcesses.contains($0.object) && !now.contains($0.object) }
        for process in now.subtracting(watchedProcesses) {
            listen(process, kAudioProcessPropertyIsRunningInput, kAudioObjectPropertyScopeGlobal)
            listen(process, kAudioProcessPropertyDevices, kAudioObjectPropertyScopeInput)
        }
        watchedProcesses = now
    }

    func open(_ id: String, queue: DispatchQueue, deliver: @escaping (CMSampleBuffer) -> Void,
              lost: @escaping (String) -> Void) throws -> MicrophoneConnection {
        try CaptureMicrophone(id, queue: queue, deliver: deliver, lost: lost)
    }
}

/// One capture session with one microphone.
private final class CaptureMicrophone: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, MicrophoneConnection {
    private let session = AVCaptureSession()
    private let deliver: (CMSampleBuffer) -> Void
    private var observers: [NSObjectProtocol] = []

    init(_ id: String, queue: DispatchQueue, deliver: @escaping (CMSampleBuffer) -> Void, lost: @escaping (String) -> Void) throws {
        self.deliver = deliver
        super.init()
        guard let device = AVCaptureDevice(uniqueID: id) else { throw audioInputError("The microphone is unavailable.") }
        let output = AVCaptureAudioDataOutput()
        // Every microphone arrives in one format, so the segment writer goes on through a change: headphones give 16 or
        // 24 kHz, the Mac 48 kHz with one to four channels. The file is 48 kHz mono in any case.
        output.audioSettings = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: 48_000, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        output.setSampleBufferDelegate(self, queue: queue)
        let input = try AVCaptureDeviceInput(device: device)
        guard session.canAddInput(input) else { throw audioInputError("Cannot open the microphone input.") }
        session.addInput(input)
        guard session.canAddOutput(output) else { throw audioInputError("Cannot open the microphone output.") }
        session.addOutput(output)
        let center = NotificationCenter.default
        observers = [
            center.addObserver(forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil) { note in
                let error = note.userInfo?[AVCaptureSessionErrorKey] as? NSError
                lost(error?.localizedDescription ?? "Microphone capture stopped.")
            },
            center.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: device, queue: nil) { _ in
                lost("it was disconnected")
            },
        ]
        session.startRunning()
        guard session.isRunning else {
            close()
            throw audioInputError("Microphone capture did not start.")
        }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        deliver(onHostClock(sampleBuffer))
    }

    /// The session stamps its buffers with its own clock, which for a sound device can be the device's. Two devices then
    /// have two clocks, and the recording has one: the host's.
    private func onHostClock(_ buffer: CMSampleBuffer) -> CMSampleBuffer {
        let host = CMClockGetHostTimeClock()
        guard let clock = session.synchronizationClock, !CFEqual(clock, host) else { return buffer }
        let count = CMSampleBufferGetNumSamples(buffer)
        guard count > 0 else { return buffer }
        let duration = CMSampleBufferGetDuration(buffer)
        var timing = CMSampleTimingInfo(
            duration: CMTimeMultiplyByRatio(duration, multiplier: 1, divisor: Int32(count)),
            presentationTimeStamp: CMSyncConvertTime(CMSampleBufferGetPresentationTimeStamp(buffer), from: clock, to: host),
            decodeTimeStamp: .invalid)
        var copy: CMSampleBuffer?
        guard CMSampleBufferCreateCopyWithNewTiming(allocator: kCFAllocatorDefault, sampleBuffer: buffer,
            sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleBufferOut: &copy) == noErr, let copy else { return buffer }
        return copy
    }

    func close() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        session.stopRunning()
    }
}

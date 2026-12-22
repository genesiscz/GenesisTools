import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import SnapshotSupport

func audioInputError(_ message: String) -> NSError {
    NSError(domain: "ax-tool.audio-input", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
}

/// The sound inputs that need no display stream: the microphone, and the system sound through the Core Audio tap. Both
/// feed the ordinary segment writer on its queue.
final class IndependentAudio {
    let audio: SegmentedAudio
    private let rule: CallInputRule?
    private var microphone: FollowedMicrophone?
    private var stopTap: (() -> Void)?

    /// `rule` nil: the microphone of the start stays.
    init(audio: SegmentedAudio, rule: CallInputRule? = nil) {
        self.audio = audio
        self.rule = rule
    }

    func start(_ source: CaptureAudioSource, micDevice: String?) throws {
        switch source {
        case .mic:
            guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
                throw audioInputError("Microphone access is not granted.")
            }
            let followed = FollowedMicrophone(hardware: CoreAudioMicrophones(), rule: rule, fixed: micDevice, samples: audio.queue) {
                [audio] in audio.append($0, source: .mic)
            }
            followed.changed = { [audio] change in audio.microphoneChanged(change) }
            followed.lost = { [audio] reason in audio.microphoneLost(reason) }
            followed.failed = { [audio] reason in audio.failed?(reason) }
            followed.warned = { CaptureEvents.emit(["event": "warning", "message": $0]) }
            try followed.start()
            microphone = followed
        case .system:
            guard #available(macOS 14.4, *) else {
                throw audioInputError("System Audio Recording without Screen Recording requires macOS 14.4 or newer.")
            }
            let tap = SystemAudioTap()
            try tap.start(audio)
            stopTap = { tap.stop() }
        }
    }

    func switchMicrophone(_ id: String) throws {
        guard let microphone else { throw audioInputError("Microphone unavailable.") }
        try microphone.choose(id)
    }

    func stop() {
        microphone?.stop()
        microphone = nil
        stopTap?()
        stopTap = nil
    }
}

/// Core Audio authorizes system-output taps independently. No display, window list or SCStream is involved.
@available(macOS 14.4, *)
private final class SystemAudioTap {
    private var tap = AudioObjectID(kAudioObjectUnknown)
    private var device = AudioObjectID(kAudioObjectUnknown)
    private var proc: AudioDeviceIOProcID?

    private func check(_ status: OSStatus, _ operation: String) throws {
        guard status == noErr else { throw audioInputError("\(operation) (Core Audio \(status)).") }
    }

    func start(_ audio: SegmentedAudio) throws {
        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        description.name = "Meeting system sound"
        description.isPrivate = true
        try check(AudioHardwareCreateProcessTap(description, &tap), "Could not open the System Audio Recording tap")
        do {
            var address = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat,
                mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
            var asbd = AudioStreamBasicDescription()
            var size = UInt32(MemoryLayout.size(ofValue: asbd))
            try check(AudioObjectGetPropertyData(tap, &address, 0, nil, &size, &asbd), "Could not read the tap format")
            guard asbd.mFormatID == kAudioFormatLinearPCM, asbd.mBytesPerFrame > 0,
                  let format = AVAudioFormat(streamDescription: &asbd) else {
                throw audioInputError("Unsupported system audio format.")
            }
            let aggregate: [String: Any] = [
                kAudioAggregateDeviceNameKey: "Meeting system sound",
                kAudioAggregateDeviceUIDKey: UUID().uuidString,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceTapListKey: [[kAudioSubTapUIDKey: description.uuid.uuidString]],
            ]
            try check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device), "Could not create the audio input")
            let bytesPerFrame = asbd.mBytesPerFrame
            let delivery = DispatchQueue(label: "ax-tool.audio-session.tap")
            // The tap's thread cannot wait for the writer: at most 10 s of sound waits for it, then the recording fails.
            let backlog = AudioBacklog(sampleRate: format.sampleRate)
            try check(AudioDeviceCreateIOProcIDWithBlock(&proc, device, delivery) { _, input, time, _, _ in
                let count = Int(input.pointee.mBuffers.mDataByteSize / bytesPerFrame)
                guard count > 0 else { return }
                var buffer: CMSampleBuffer?
                var timing = CMSampleTimingInfo(duration: CMTime(value: 1, timescale: CMTimeScale(format.sampleRate)),
                    presentationTimeStamp: CMClockMakeHostTimeFromSystemUnits(time.pointee.mHostTime), decodeTimeStamp: .invalid)
                guard CMSampleBufferCreate(allocator: kCFAllocatorDefault, dataBuffer: nil, dataReady: false,
                    makeDataReadyCallback: nil, refcon: nil, formatDescription: format.formatDescription, sampleCount: count,
                    sampleTimingEntryCount: 1, sampleTimingArray: &timing, sampleSizeEntryCount: 0, sampleSizeArray: nil,
                    sampleBufferOut: &buffer) == noErr, let buffer,
                    CMSampleBufferSetDataBufferFromAudioBufferList(buffer, blockBufferAllocator: kCFAllocatorDefault,
                        blockBufferMemoryAllocator: kCFAllocatorDefault, flags: 0, bufferList: input) == noErr,
                    CMSampleBufferSetDataReady(buffer) == noErr else {
                    audio.failed?("Could not copy a system audio buffer.")
                    return
                }
                switch backlog.add(count) {
                case .queue:
                    audio.queue.async {
                        audio.append(buffer, source: .system)
                        backlog.written(count)
                    }
                case .overflow(let reason):
                    audio.failed?(reason)
                case .drop:
                    return
                }
            }, "Could not connect the system audio writer")
            try check(AudioDeviceStart(device, proc), "Could not start System Audio Recording")
        } catch {
            stop()
            throw error
        }
    }

    func stop() {
        if let proc {
            AudioDeviceStop(device, proc)
            AudioDeviceDestroyIOProcID(device, proc)
            self.proc = nil
        }
        if device != kAudioObjectUnknown { AudioHardwareDestroyAggregateDevice(device); device = kAudioObjectUnknown }
        if tap != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tap); tap = kAudioObjectUnknown }
    }
}

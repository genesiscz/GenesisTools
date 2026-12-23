import AppKit
import CoreAudio
import Foundation
import SnapshotSupport

// MARK: - audio-inputs: the processes that use a microphone now

/// One process that uses a microphone now, with the input devices it has open.
struct ListeningApp {
    let pid: pid_t
    let appPid: pid_t
    let bundleId: String?
    let appBundleId: String?
    let app: String?
    let devices: [InputDevice]
}

struct AudioInputsError: Error {
    let code: String
    let message: String
}

func audioProcessObjects() throws -> [AudioObjectID] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    guard AudioObjectHasProperty(system, &address) else {
        throw AudioInputsError(code: "unsupported", message: "this macOS does not list the processes that use sound (it needs 14.2)")
    }
    let answer = audioObjects(system, &address)
    guard let objects = answer.objects else {
        throw AudioInputsError(code: "read-failed", message: "Core Audio gave no process list (OSStatus \(answer.status))")
    }
    return objects
}

/// Core Audio's process objects (macOS 14.2). Reading them needs no permission: it says who listens, never what.
func listeningApps(devices: [AudioDevice] = audioDevices()) throws -> [ListeningApp] {
    try audioProcessObjects().compactMap { object in
        guard let running: UInt32 = processNumber(object, kAudioProcessPropertyIsRunningInput), running != 0,
              let pid: pid_t = processNumber(object, kAudioProcessPropertyPID) else { return nil }
        // A browser and Teams record in a helper process. The app it works for is the one macOS holds responsible.
        let owner = responsibility_get_pid_responsible_for_pid(pid)
        let app = NSRunningApplication(processIdentifier: owner > 0 ? owner : pid)
        return ListeningApp(pid: pid, appPid: app?.processIdentifier ?? pid,
                            bundleId: processBundleID(object) ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier,
                            appBundleId: app?.bundleIdentifier, app: app?.localizedName ?? processName(pid),
                            devices: processInputs(object, devices: devices))
    }
}

func readAudioInputs() -> [String: Any] {
    do {
        return ["ok": true, "processes": try listeningApps().map { one in
            var row: [String: Any] = ["pid": Int(one.pid), "appPid": Int(one.appPid)]
            row["bundleId"] = one.bundleId
            row["appBundleId"] = one.appBundleId
            row["app"] = one.app
            row["devices"] = one.devices.map { ["id": $0.id, "name": $0.name, "transport": $0.transport] }
            return row
        }]
    } catch let error as AudioInputsError {
        return ["ok": false, "code": error.code, "error": error.message]
    } catch {
        return ["ok": false, "code": "read-failed", "error": error.localizedDescription]
    }
}

/// The input devices a process has open. An app that cancels echo opens a private aggregate device; its members are the
/// real ones. A device that cannot be named is left out.
private func processInputs(_ process: AudioObjectID, devices: [AudioDevice]) -> [InputDevice] {
    var address = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyDevices, mScope: kAudioObjectPropertyScopeInput,
                                             mElement: kAudioObjectPropertyElementMain)
    let known = Dictionary(devices.map { ($0.objectID, $0) }, uniquingKeysWith: { first, _ in first })
    var seen: Set<AudioObjectID> = []
    return (audioObjects(process, &address).objects ?? []).flatMap { id -> [AudioObjectID] in
        if known[id] != nil { return [id] }
        var members = AudioObjectPropertyAddress(mSelector: kAudioAggregateDevicePropertyActiveSubDeviceList,
                                                 mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        return audioObjects(id, &members).objects ?? []
    }.compactMap { id in
        guard let device = known[id], device.inputChannels > 0, seen.insert(id).inserted else { return nil }
        return InputDevice(id: device.uid, name: device.name, transport: audioTransport(id))
    }
}

func audioObjects(_ object: AudioObjectID, _ address: inout AudioObjectPropertyAddress) -> (objects: [AudioObjectID]?, status: OSStatus) {
    var size: UInt32 = 0
    var status = AudioObjectGetPropertyDataSize(object, &address, 0, nil, &size)
    guard status == noErr else { return (nil, status) }
    var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    guard !objects.isEmpty else { return ([], noErr) }
    status = AudioObjectGetPropertyData(object, &address, 0, nil, &size, &objects)
    // An object that ended between the two reads makes the list shorter.
    return status == noErr ? (Array(objects.prefix(Int(size) / MemoryLayout<AudioObjectID>.size)), noErr) : (nil, status)
}

/// How a device is connected, in the words the recording stores.
func audioTransport(_ device: AudioObjectID) -> String {
    let code: UInt32? = processNumber(device, kAudioDevicePropertyTransportType)
    switch code {
    case kAudioDeviceTransportTypeBuiltIn: return "built-in"
    case kAudioDeviceTransportTypeBluetooth: return "bluetooth"
    case kAudioDeviceTransportTypeBluetoothLE: return "bluetooth-le"
    case kAudioDeviceTransportTypeUSB: return "usb"
    case kAudioDeviceTransportTypeAggregate, kAudioDeviceTransportTypeAutoAggregate: return "aggregate"
    case kAudioDeviceTransportTypeVirtual: return "virtual"
    case kAudioDeviceTransportTypeContinuityCaptureWired, kAudioDeviceTransportTypeContinuityCaptureWireless: return "continuity"
    case kAudioDeviceTransportTypeAirPlay: return "airplay"
    case kAudioDeviceTransportTypeHDMI: return "hdmi"
    case kAudioDeviceTransportTypeDisplayPort: return "displayport"
    case kAudioDeviceTransportTypeThunderbolt: return "thunderbolt"
    case kAudioDeviceTransportTypePCI: return "pci"
    default: return "unknown"
    }
}

func processName(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 256)
    return proc_name(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
}

func processNumber<T: FixedWidthInteger>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal,
                                             mElement: kAudioObjectPropertyElementMain)
    var value: T = 0
    var size = UInt32(MemoryLayout<T>.size)
    return AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr ? value : nil
}

private func processBundleID(_ object: AudioObjectID) -> String? {
    var address = AudioObjectPropertyAddress(mSelector: kAudioProcessPropertyBundleID,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var value: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &value) == noErr,
          let text = value?.takeRetainedValue() as String?, !text.isEmpty else { return nil }
    return text
}

func cmdAudioInputs() {
    let answer = readAudioInputs()
    jsonOutput(answer)
    exit(answer["ok"] as? Bool == true ? 0 : 1)
}

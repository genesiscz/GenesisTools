import AppKit
import CoreAudio
import Foundation

// MARK: - audio-inputs: the processes that use a microphone now

/// Core Audio's process objects (macOS 14.2). Reading them needs no permission: it says who listens, never what.
func readAudioInputs() -> [String: Any] {
    let system = AudioObjectID(kAudioObjectSystemObject)
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyProcessObjectList,
                                             mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    guard AudioObjectHasProperty(system, &address) else {
        return ["ok": false, "code": "unsupported", "error": "this macOS does not list the processes that use sound (it needs 14.2)"]
    }
    var size: UInt32 = 0
    var status = AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size)
    var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
    if status == noErr, !objects.isEmpty {
        status = AudioObjectGetPropertyData(system, &address, 0, nil, &size, &objects)
        // A process that ended between the two reads makes the list shorter.
        objects = Array(objects.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }
    guard status == noErr else {
        return ["ok": false, "code": "read-failed", "error": "Core Audio gave no process list (OSStatus \(status))"]
    }

    let rows: [[String: Any]] = objects.compactMap { object in
        guard let running: UInt32 = processNumber(object, kAudioProcessPropertyIsRunningInput), running != 0,
              let pid: pid_t = processNumber(object, kAudioProcessPropertyPID) else { return nil }
        // A browser and Teams record in a helper process. The app it works for is the one macOS holds responsible.
        let owner = responsibility_get_pid_responsible_for_pid(pid)
        let app = NSRunningApplication(processIdentifier: owner > 0 ? owner : pid)
        var row: [String: Any] = ["pid": Int(pid), "appPid": Int(app?.processIdentifier ?? pid)]
        row["bundleId"] = processBundleID(object) ?? NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
        row["appBundleId"] = app?.bundleIdentifier
        row["app"] = app?.localizedName ?? processName(pid)
        return row
    }
    return ["ok": true, "processes": rows]
}

private func processName(_ pid: pid_t) -> String? {
    var buffer = [CChar](repeating: 0, count: 256)
    return proc_name(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
}

private func processNumber<T: FixedWidthInteger>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> T? {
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

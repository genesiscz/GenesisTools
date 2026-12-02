import AppKit
import CoreGraphics
import Foundation
import SnapshotSupport

/// Why the never-capture probe could not read the screen: a failed probe is not a clean display, so no caller may read it
/// as "no blockers".
struct NeverCaptureProbeError: Error, CustomStringConvertible {
    let description: String
}

/// The on-screen windows with their sharing state and owner names. The window list gives these without the Screen
/// Recording grant (only titles need it).
private func sharingWindows() throws -> (facts: [SharingWindowFacts], names: [Int32: String]) {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[CFString: Any]] else {
        throw NeverCaptureProbeError(description: "the window server gave no window list")
    }
    var facts: [SharingWindowFacts] = []
    var names: [Int32: String] = [:]
    for window in list {
        guard let pid = window[kCGWindowOwnerPID] as? Int32, let state = window[kCGWindowSharingState] as? Int,
              let raw = window[kCGWindowBounds] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: raw) else {
            continue
        }
        facts.append(SharingWindowFacts(ownerPID: pid, sharingState: state, bounds: bounds))
        if let name = window[kCGWindowOwnerName] as? String {
            names[pid] = name
        }
    }
    return (facts, names)
}

private func connectedDisplays() throws -> [DisplayFrame] {
    var count: UInt32 = 0
    var status = CGGetActiveDisplayList(0, nil, &count)
    guard status == .success else {
        throw NeverCaptureProbeError(description: "the active display count failed (CGError \(status.rawValue))")
    }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    status = CGGetActiveDisplayList(count, &ids, &count)
    guard status == .success else {
        throw NeverCaptureProbeError(description: "the active display list failed (CGError \(status.rawValue))")
    }
    return ids.prefix(Int(count)).map { DisplayFrame(id: $0, bounds: CGDisplayBounds($0)) }
}

/// One app that keeps a never-capture window on a display, as `capture-blockers` and a capture's result name it.
struct NeverCaptureApp {
    let owner: NeverCaptureOwner
    let name: String
    let bundleID: String?
    let path: String?
    /// What `quit-app --launch` takes, so a caller quits the process it saw here.
    let launch: Double?

    var row: [String: Any] {
        var row: [String: Any] = ["pid": Int(owner.pid), "name": name, "windows": owner.windows,
                                  "displays": owner.displays.map { Int($0) }]
        if let bundleID { row["bundleId"] = bundleID }
        if let path { row["path"] = path }
        if let launch { row["processLaunch"] = launch }
        return row
    }
}

/// The apps that keep a never-capture window on `display` (`nil`: on any display) right now (`NeverCaptureRule`).
/// Throws `NeverCaptureProbeError` when the window list or the display list cannot be read.
func neverCaptureApps(on display: CGDirectDisplayID? = nil) throws -> [NeverCaptureApp] {
    let listed = try sharingWindows()
    let owners = NeverCaptureRule.owners(listed.facts, displays: try connectedDisplays(), own: getpid())
    return NeverCaptureRule.blocking(owners, display: display).map { owner in
        let app = NSRunningApplication(processIdentifier: owner.pid)
        return NeverCaptureApp(owner: owner, name: app?.localizedName ?? listed.names[owner.pid] ?? "pid \(owner.pid)",
                               bundleID: app?.bundleIdentifier,
                               path: app?.bundleURL?.resolvingSymlinksInPath().standardizedFileURL.path,
                               launch: try? observedLaunch(owner.pid))
    }
}

/// `ax-tool capture-blockers`: the apps that make every capture stream on a display costly.
func cmdCaptureBlockers() {
    do {
        jsonOutput(["ok": true, "apps": try neverCaptureApps().map(\.row)])
    } catch {
        errorExit("capture-blockers could not probe the screen: \(error)", code: "probe-failed")
    }
}

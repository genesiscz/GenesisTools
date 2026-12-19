import ApplicationServices
import AppKit
import CoreText
import Foundation
import SnapshotSupport
import Vision

// MARK: - JSON output

func jsonOutput(_ dict: [String: Any]) {
    // The resident protocol consumes objects, never their key order. Snapshot
    // digests have their own canonical encoding independent of this transport.
    var opts: JSONSerialization.WritingOptions = command == "live-session" ? [] : [.sortedKeys]
    if CommandLine.arguments.contains("--pretty") { opts.insert(.prettyPrinted) }
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: opts),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    }
}

/// The `code` an error carries when its call site names none. `capture` sets it to "failed", so every capture error
/// has a code (display-missing, no-permission, invalid-argument, failed); other commands print none.
var defaultErrorCode: String?

func errorExit(_ message: String, code: String? = nil) -> Never {
    var payload: [String: Any] = ["ok": false, "error": message]
    if let code = code ?? defaultErrorCode {
        payload["code"] = code
    }
    jsonOutput(payload)
    exit(1)
}

/// WindowServer-truth frontmost pid. NSWorkspace.frontmostApplication caches
/// and lags in a runloop-less CLI — the AX system-wide focused application
/// reflects activation immediately (round-7 regression: scroll aborted right
/// as its own activation landed).
func frontmostPid() -> pid_t? {
    let sys = AXUIElementCreateSystemWide()
    var v: CFTypeRef?
    if AXUIElementCopyAttributeValue(sys, "AXFocusedApplication" as CFString, &v) == .success, let appRef = v {
        let appEl = appRef as! AXUIElement
        var pid: pid_t = 0
        if AXUIElementGetPid(appEl, &pid) == .success { return pid }
    }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier
}

/// Activate an app and poll until it is actually frontmost. One activate()
/// call + fixed sleep races when another activation is still in flight —
/// re-request each poll (up to ~3s), pumping the runloop so NSWorkspace
/// state can update too.
///
/// `restoring`: putting the user's own app back in front, which the foreground guard never refuses. An app that is
/// already in front is checked too: its callers go on to raise a window and move keyboard focus inside it.
func bringFrontmost(_ pid: pid_t, restoring: Bool = false) -> Bool {
    if !restoring {
        do {
            try checkForegroundAllowed()
        } catch let refusal as UserActiveError {
            userActiveExit(refusal)
        } catch {
            fputs("foreground check failed: \(error.localizedDescription)\n", stderr)
        }
    }
    let runningApp = NSWorkspace.shared.runningApplications.first { $0.processIdentifier == pid }
    return activateFrontmost(
        isFrontmost: { frontmostPid() == pid },
        activate: { runningApp?.activate(options: [.activateIgnoringOtherApps]) },
        openViaLaunchServices: {
            guard let url = runningApp?.bundleURL else { return }
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            configuration.addsToRecentItems = false
            configuration.promptsUserIfNeeded = false
            NSWorkspace.shared.openApplication(at: url, configuration: configuration) { _, error in
                if let error {
                    fputs("LaunchServices activation of pid \(pid) failed: \(error.localizedDescription)\n", stderr)
                }
            }
        },
        pump: { CFRunLoopRunInMode(.defaultMode, $0, false) }).ok
}

/// True while the login session's screen is locked. macOS then reports no geometry for other apps'
/// windows, which reads exactly like a broken window unless the reason is named.
func sessionScreenLocked() -> Bool {
    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
    return (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
}

/// "Name (pid N)" of the frontmost app, for a refusal that has to say who holds the front.
func frontmostDescription() -> String {
    guard let pid = frontmostPid() else { return "no frontmost app" }
    let name = NSWorkspace.shared.runningApplications.first { $0.processIdentifier == pid }?.localizedName ?? "pid"
    return "\(name) (pid \(pid))"
}

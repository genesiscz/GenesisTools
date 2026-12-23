import Darwin
import Foundation
import SnapshotSupport

/// Every command that can take a picture of a window.
let picturingCommands: Set<String> = ["see", "act", "live-session", "control-session", "menu-see", "menu-act", "screenshot", "ocr"]

/// Continues in a copy of this program when another process already takes pictures from this path. The process, its
/// input and its output stay the same. Without a free copy the command runs from here, and a picture may take longer.
func continueInFreeCaptureSlot() {
    if let descriptor = CaptureSlot.inherited(ProcessInfo.processInfo.environment[CaptureSlot.environmentKey]) {
        unsetenv(CaptureSlot.environmentKey)
        // A program that this one starts must not keep the slot.
        _ = fcntl(descriptor, F_SETFD, FD_CLOEXEC)
        return
    }
    guard let program = Bundle.main.executableURL?.resolvingSymlinksInPath() else { return }
    do {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("ax-tool-capture", isDirectory: true)
        let folder = try CaptureSlot.folder(for: program, under: root)
        let zero = CaptureSlot.pathLock(for: program, under: root)
        guard let slot = try CaptureSlot.take(in: folder, zero: zero), slot.number > 0 else { return }
        try CaptureSlot.continueIn(slot, copying: program, in: folder) { copy in
            _ = fcntl(slot.descriptor, F_SETFD, 0)
            setenv(CaptureSlot.environmentKey, "\(slot.number):\(slot.descriptor)", 1)
            var argv = CommandLine.arguments.map { strdup($0) } + [nil]
            execv(copy.path, &argv)
            throw POSIXError(.init(rawValue: errno) ?? .ENOEXEC)
        }
    } catch {
        unsetenv(CaptureSlot.environmentKey)
        fputs("ax-tool: no program copy for pictures (\(error.localizedDescription)); two sessions at once can slow each other down\n", stderr)
    }
}

import AppKit

/// Opens the recorder's editor in its own `GenesisTools --recorder` process (Parts/Recorder). In the host, not a part:
/// the Clips window opens it, and a build without the recorder part answers with the command that adds it
/// (AppParts.swift). A recorder that runs already takes the request over from the new process.
@MainActor
package enum RecorderLaunch {
    static let face = "--recorder"

    package static func edit(_ path: String, failed: @escaping @MainActor (Error) -> Void) {
        guard AppParts.canLaunch(face: face) else { return }
        FaceLaunch.start(arguments(edit: path), failed: failed)
    }

    package static func arguments(edit path: String) -> [String] { [face, "--edit", path] }
}

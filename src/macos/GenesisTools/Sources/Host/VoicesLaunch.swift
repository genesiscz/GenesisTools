import AppKit

/// Opens the Voices window in its own `GenesisTools --voices` process (Parts/Voices). In the host, not a part: the Clips
/// window opens it, and a build without the part answers with the command that adds it (AppParts.swift). A Voices window
/// that is open already comes to the front.
@MainActor
package enum VoicesLaunch {
    package static let face = "--voices"

    package static func open(failed: @escaping @MainActor (Error) -> Void) {
        guard AppParts.canLaunch(face: face) else { return }
        FaceLaunch.start([face], failed: failed)
    }
}

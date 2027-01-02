// The floating panel of the chat and of the small bar.
//
// AppKit raises "Update Constraints in Window pass" and ends the process when a window keeps asking for constraint
// passes while SwiftUI and AppKit negotiate its size. The same negotiation can call setFrame while a setFrame runs.
// Both guards stop that. It is the smaller form of GenesisKit's ConstraintSafePanel, which lives in the big library.

import AppKit

class AssistantPanel: NSPanel {
    var onEscape: (() -> Void)?
    private var isSettingFrame = false
    private var passes = 0
    /// More passes than this in one turn of the run loop is a loop.
    private static let mostPasses = 100

    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onEscape?() }

    override func updateConstraintsIfNeeded() {
        if passes == 0 { RunLoop.main.perform { [weak self] in MainActor.assumeIsolated { self?.passes = 0 } } }
        passes += 1
        guard passes <= Self.mostPasses else { return }
        super.updateConstraintsIfNeeded()
    }

    override func setFrame(_ frameRect: NSRect, display flag: Bool) {
        guard !isSettingFrame, frameRect != frame else { return }
        isSettingFrame = true
        super.setFrame(frameRect, display: flag)
        isSettingFrame = false
    }

    /// No flag here: AppKit sets the frame from inside this call, at each step of an animated change.
    override func setFrame(_ frameRect: NSRect, display displayFlag: Bool, animate animateFlag: Bool) {
        guard !isSettingFrame, frameRect != frame else { return }
        super.setFrame(frameRect, display: displayFlag, animate: animateFlag)
    }
}

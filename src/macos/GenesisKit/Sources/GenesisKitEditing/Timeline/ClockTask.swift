import GenesisKitBase
import SwiftUI

extension View {
    /// `task(id:)` for a view that has to do something when a clock has moved, and shows nothing of the clock itself. An
    /// identity that a body reads makes that body a reader of the clock, and a stage or a page is then drawn again ten
    /// times a second while the movie plays. Here only an empty view behind it follows the identity, and it is drawn only
    /// when the identity differs.
    public func clockTask<ID: Equatable>(_ id: @escaping @MainActor () -> ID, _ act: @escaping @MainActor () async -> Void) -> some View {
        background(ClockTask(id: id, act: act))
    }
}

private struct ClockTask<ID: Equatable>: View {
    let id: @MainActor () -> ID
    let act: @MainActor () async -> Void

    var body: some View {
        ClockReader(id) { value in
            let _ = RenderProbe.hit("kit.clockTask")
            Color.clear.allowsHitTesting(false).accessibilityHidden(true).task(id: value) { await act() }
        }
    }
}

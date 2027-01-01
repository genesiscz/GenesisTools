import SwiftUI

/// Every movement of the pages in one place, so that a person can tune them by looking. What only opens or closes (a panel,
/// a list) keeps the curve of GenMotion.
enum ClipsMotion {
    /// How much moves. It is a setting; the Mac's own "Reduce motion" always wins.
    enum Amount: String, CaseIterable, Sendable {
        case full, little, none
        var title: String { rawValue.capitalized }
    }

    static let press = Animation.easeOut(duration: 0.09)
    static let release = Animation.spring(duration: 0.22, bounce: 0.25)
    static let pointIn = Animation.spring(duration: 0.28, bounce: 0.30)
    static let pointOut = Animation.spring(duration: 0.30, bounce: 0)
    static let stamp = Animation.spring(duration: 0.30, bounce: 0.42)
    static let next = Animation.spring(duration: 0.30, bounce: 0.18)
    static let stageFade = Animation.easeOut(duration: 0.20)
    static let drop = Animation.easeOut(duration: 0.20)
    static let land = Animation.spring(duration: 0.25, bounce: 0.20)
    static let number = Animation.easeOut(duration: 0.25)
    static let night = Animation.easeOut(duration: 0.30)
    /// What every one of them becomes when less should move.
    static let fade = Animation.easeOut(duration: 0.12)

    /// The pointer rests this long on a card before it plays.
    static let hoverDelay = Duration.milliseconds(120)
    /// The next clip comes this long after the stamp.
    static let nextDelay = Duration.milliseconds(300)
    /// One cut of the scissors while they work.
    static let cutSeconds = 1.2
}

private struct ClipsAmountKey: EnvironmentKey {
    static let defaultValue = ClipsMotion.Amount.full
}

extension EnvironmentValues {
    var clipsMotion: ClipsMotion.Amount {
        get { self[ClipsAmountKey.self] }
        set { self[ClipsAmountKey.self] = newValue }
    }
}

/// What may move here now: the setting, the Mac's "Reduce motion" and the one of the app.
@propertyWrapper
struct ClipsMoves: DynamicProperty {
    @Environment(\.clipsMotion) private var amount
    @GenReduceMotion private var reduced

    var wrappedValue: ClipsMotion.Amount { reduced ? .none : amount }
}

extension ClipsMotion.Amount {
    /// The movement itself, or the short fade in its place.
    func animation(_ full: Animation) -> Animation { self == .none ? ClipsMotion.fade : full }
    /// Large movements (a card that grows, a stamp that falls) only happen with "full".
    var isFull: Bool { self == .full }
}

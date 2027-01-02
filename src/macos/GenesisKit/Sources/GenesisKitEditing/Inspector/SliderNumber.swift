import SwiftUI

/// Whether a slider has its number beside it, where it can be typed over. Every slider of an editor has one: a hand finds
/// "about there", and only a number gives the same value twice.
public enum SliderNumber: Equatable, Sendable {
    case none, typed
    /// It sets no value of the edit, with the reason: how far the timeline is zoomed.
    case needless(String)
}

private struct SliderNumberKey: EnvironmentKey { static let defaultValue = SliderNumber.none }

public extension EnvironmentValues {
    /// Set by the view that puts a slider and its number together.
    var sliderNumber: SliderNumber {
        get { self[SliderNumberKey.self] }
        set { self[SliderNumberKey.self] = newValue }
    }
}

/// Tells a test of every slider that a page draws.
@MainActor
public enum SliderAudit {
    public static var saw: ((SliderNumber, ClosedRange<Double>) -> Void)?
}

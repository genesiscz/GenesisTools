import Foundation
import GenesisKitBase
import Observation
import SwiftUI

/// A value that follows the clock (or anything else that changes often). It is read outside every body and written only when
/// it differs, so a view is drawn when what it shows changes, not thirty times a second with the clock.
@MainActor
@Observable
public final class ClockWatch<Value: Equatable> {
    private var revision = 0
    @ObservationIgnored private var value: Value?
    @ObservationIgnored private var read: (@MainActor () -> Value)?
    @ObservationIgnored private var turn = 0
    /// For a view of AppKit, which draws by itself: each new value goes here.
    @ObservationIgnored public var took: (@MainActor (Value) -> Void)?

    public init() {}

    /// Reads `read` from the next turn on, and again whenever something that it read has changed.
    public func follow(_ read: @escaping @MainActor () -> Value) {
        self.read = read
        turn += 1
        let asked = turn
        DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.look(asked) } }
    }

    /// Lets both closures go. An owner that `took` or `read` holds would otherwise keep this watch and itself alive.
    public func stop() {
        turn += 1
        (read, took) = (nil, nil)
    }

    private func look(_ asked: Int) {
        guard asked == turn, let read else { return }
        let now = withObservationTracking { read() } onChange: { [weak self] in
            // lint-rules-ignore: the next look reads the value anew, so a change before that turn is seen there; one look a turn is wanted
            DispatchQueue.main.async { [weak self] in MainActor.assumeIsolated { self?.look(asked) } }
        }
        guard value != now else { return }
        value = now
        revision += 1
        took?(now)
    }

    /// What a body shows now. A first body, and one for another key, reads it there and then, so nothing on screen is a turn late.
    fileprivate func shown<Key: Equatable>(_ key: Key, last: inout Key?, _ read: @escaping @MainActor () -> Value) -> Value {
        _ = revision
        if value == nil || last != key {
            value = read()
            last = key
        }
        follow(read)
        return value!
    }
}

/// Draws its content with a value that follows the clock, and again only when that value differs. `key` holds what the value
/// is computed from that the watch cannot see change: a value that the caller was given and that is no model.
public struct ClockReader<Key: Equatable, Value: Equatable, Content: View>: View {
    private let key: Key
    private let read: @MainActor () -> Value
    private let content: (Value) -> Content
    @State private var box: Box

    @MainActor private final class Box {
        let watch = ClockWatch<Value>()
        var key: Key?
    }

    public init(key: Key, _ read: @escaping @MainActor () -> Value, @ViewBuilder content: @escaping (Value) -> Content) {
        self.key = key
        self.read = read
        self.content = content
        _box = State(initialValue: Box())
    }

    public var body: some View {
        content(box.watch.shown(key, last: &box.key, read))
    }
}

extension ClockReader where Key == Int {
    public init(_ read: @escaping @MainActor () -> Value, @ViewBuilder content: @escaping (Value) -> Content) {
        self.init(key: 0, read, content: content)
    }
}

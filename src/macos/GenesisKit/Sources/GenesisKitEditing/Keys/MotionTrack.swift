import Foundation

/// How something reaches a key: it starts and lands softly, moves evenly, or jumps when the key is there.
public enum MotionEase: String, Codable, Sendable, CaseIterable { case smooth, linear, cut }

/// A key of something that moves, as an edit file writes it. Without an `ease` it is reached evenly.
public protocol MotionTimed {
    var atUs: Int64 { get }
    var ease: MotionEase? { get }
}

public enum MotionCurve {
    /// The keys around a time and how far it is from the first to the second, 0...1 and eased; the ends hold. The TypeScript
    /// twin is keysAround in src/utils/recording-editor/keys.ts, and keys.cases.json pins both.
    public static func around<Key: MotionTimed>(_ keys: [Key], us: Int64, absent: MotionEase = .linear) -> (from: Key, to: Key, share: Double)? {
        guard let first = keys.first, let last = keys.last else { return nil }
        guard let next = keys.firstIndex(where: { $0.atUs > us }) else { return (last, last, 0) }
        guard next > 0 else { return (first, first, 0) }
        let from = keys[next - 1], to = keys[next], share = Double(us - from.atUs) / Double(to.atUs - from.atUs)
        return switch to.ease ?? absent {
        case .cut: (from, to, 0)
        case .linear: (from, to, share)
        case .smooth: (from, to, share * share * (3 - 2 * share))
        }
    }

    public static func mix(_ a: Double, _ b: Double, _ share: Double) -> Double { a + (b - a) * share }
}

/// Where something stands on the picture and how it is seen there. `size` is the size of a text, the width of a layer and the
/// strength of a zoom.
public struct MotionPlace: Equatable, Sendable {
    public var x: Double
    public var y: Double
    public var size: Double
    public var opacity: Double
    /// Degrees, clockwise.
    public var turn: Double

    public init(x: Double, y: Double, size: Double, opacity: Double = 1, turn: Double = 0) {
        (self.x, self.y, self.size, self.opacity, self.turn) = (x, y, size, opacity, turn)
    }

    public func mixed(with other: MotionPlace, _ share: Double) -> MotionPlace {
        let mix = { (word: KeyPath<MotionPlace, Double>) in MotionCurve.mix(self[keyPath: word], other[keyPath: word], share) }
        return MotionPlace(x: mix(\.x), y: mix(\.y), size: mix(\.size), opacity: mix(\.opacity), turn: mix(\.turn))
    }
}

public struct MotionKey: MotionTimed, Equatable, Sendable {
    public var atUs: Int64
    public var place: MotionPlace
    public var ease: MotionEase?

    public init(atUs: Int64, place: MotionPlace, ease: MotionEase? = nil) { (self.atUs, self.place, self.ease) = (atUs, place, ease) }
}

/// The keys of one thing in time order, and what a hand does with them.
public struct MotionTrack: Equatable, Sendable {
    public private(set) var keys: [MotionKey]

    /// Nil for no keys: what does not move has no track.
    public init?(_ keys: [MotionKey]) {
        guard !keys.isEmpty else { return nil }
        self.keys = keys
    }

    /// Two keys nearer than this are one: a playhead stands on a frame, and the key was typed beside it.
    public static let reachUs: Int64 = 20_000

    /// A person or an agent set the keys, and they can be changed one by one. A movement that was measured in the movie has
    /// many keys and says of none how it is reached.
    public var isByHand: Bool { keys.count <= 8 || keys.count { $0.ease != nil } * 2 >= keys.count }

    public func place(at us: Int64) -> MotionPlace {
        guard let (from, to, share) = MotionCurve.around(keys, us: us) else { return keys[0].place }
        return from.place.mixed(with: to.place, share)
    }

    /// The key that a time stands on.
    public func index(at us: Int64) -> Int? {
        keys.indices.filter { abs(keys[$0].atUs - us) < Self.reachUs }.min { abs(keys[$0].atUs - us) < abs(keys[$1].atUs - us) }
    }

    public func before(_ us: Int64) -> MotionKey? { keys.last { $0.atUs <= us - Self.reachUs } }
    public func after(_ us: Int64) -> MotionKey? { keys.first { $0.atUs >= us + Self.reachUs } }

    /// A new key at a time, or another place for the one that stands there.
    public mutating func set(at us: Int64, _ place: MotionPlace) {
        if let index = index(at: us) {
            keys[index].place = place
        } else {
            keys.insert(MotionKey(atUs: us, place: place, ease: .smooth), at: keys.firstIndex { $0.atUs > us } ?? keys.count)
        }
    }

    public mutating func setEase(_ ease: MotionEase, at index: Int) { keys[index].ease = ease }

    /// The keys without one; nil when it was the last one.
    public func without(_ index: Int) -> MotionTrack? {
        var left = keys
        left.remove(at: index)
        return MotionTrack(left)
    }

    /// Where a key that a hand pulls may stand: between its neighbours, inside the time of the thing.
    public func held(_ us: Int64, moving index: Int, in span: ClosedRange<Int64>) -> Int64 {
        let low = max(span.lowerBound, index > 0 ? keys[index - 1].atUs + Self.reachUs : span.lowerBound)
        let high = min(span.upperBound, index + 1 < keys.count ? keys[index + 1].atUs - Self.reachUs : span.upperBound)
        return low <= high ? min(high, max(low, us)) : keys[index].atUs
    }

    public mutating func move(_ index: Int, to us: Int64) { keys[index].atUs = us }

    /// The same movement for another thing: at its place and in its time. A shorter one gets all of it, only faster.
    public func carried(from startUs: Int64, to span: ClosedRange<Int64>, at place: MotionPlace) -> MotionTrack? {
        let first = keys[0].place, held = { (value: Double) in min(1, max(0, value)) }
        let lasts = Double(span.upperBound - span.lowerBound), pace = min(1, lasts / max(lasts, Double(keys[keys.count - 1].atUs - startUs), 1))
        return MotionTrack(keys.map { key in
            var next = key
            next.atUs = max(span.lowerBound, span.lowerBound + Int64((Double(key.atUs - startUs) * pace).rounded()))
            (next.place.x, next.place.y) = (held(place.x + key.place.x - first.x), held(place.y + key.place.y - first.y))
            return next
        })
    }

    /// The same movement so much later.
    public func shifted(by us: Int64) -> MotionTrack {
        var next = self
        for index in keys.indices { next.keys[index].atUs = max(0, keys[index].atUs + us) }
        return next
    }
}

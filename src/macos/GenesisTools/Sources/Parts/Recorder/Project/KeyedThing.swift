import Foundation
import GenesisKitEditing

/// A thing of the edit whose place, size, opacity and turn keys can change over time: a text, a layer or a zoom.
protocol KeyedThing: Equatable {
    associatedtype Key: Equatable
    /// Its keys as the edit file has them. A number that they leave out is the one of the thing.
    var track: [Key]? { get }
    var startUs: Int64 { get }
    var endUs: Int64 { get }
    /// What it has without keys.
    var place: MotionPlace { get set }
    var motion: MotionTrack? { get set }
    /// Its movement follows something in the movie, which stays at its second when the thing is moved in time.
    var followsMovie: Bool { get }
}

extension KeyedThing {
    var followsMovie: Bool { false }
    var span: ClosedRange<Int64> { startUs...max(startUs, endUs) }

    /// The thing as it stands at a time of the source.
    func placed(atSourceUs us: Int64) -> Self {
        guard let motion else { return self }
        var next = self
        next.place = motion.place(at: us)
        return next
    }

    /// The thing after a hand changed it with the playhead at `us`. Where it has keys, a new place, size, opacity or turn is a
    /// key there. A measured movement ends with a new place, as in the engine (src/utils/recording-editor/layers.ts).
    func changed(atSourceUs us: Int64, _ change: (inout Self) -> Void) -> Self {
        var next = self
        change(&next)
        guard let motion, next.track == track else { return next }
        let at = min(span.upperBound, max(span.lowerBound, us))
        if motion.isByHand {
            var now = placed(atSourceUs: at)
            let was = now.place
            change(&now)
            next.place = place
            if now.place != was {
                var track = motion
                track.set(at: at, now.place)
                next.motion = track
            }
        } else if (next.place.x, next.place.y, next.place.size) != (place.x, place.y, place.size) {
            next.motion = nil
        }
        let by = next.startUs - startUs
        if by != 0, next.endUs - endUs == by, !followsMovie { next.motion = next.motion?.shifted(by: by) }
        return next
    }

    // MARK: What a hand does with the keys

    /// A key at a time, or away with the one that is there.
    mutating func toggleKey(atSourceUs us: Int64) {
        let at = min(span.upperBound, max(span.lowerBound, us)), now = placed(atSourceUs: at).place
        guard let motion, let index = motion.index(at: at) else {
            guard var track = motion else { return motion = MotionTrack([MotionKey(atUs: at, place: now, ease: .smooth)]) }
            track.set(at: at, now)
            return motion = track
        }
        let left = motion.without(index)
        // With its last key gone it stays as that key had it.
        if left == nil { place = motion.keys[index].place }
        self.motion = left
    }

    mutating func clearKeys(atSourceUs us: Int64) {
        place = placed(atSourceUs: us).place
        motion = nil
    }
}

/// A key whose time can be counted from somewhere else.
protocol MotionMovable { var atUs: Int64 { get set } }

extension MotionMovable {
    func moved(by us: Int64) -> Self {
        var next = self
        next.atUs = max(0, atUs + us)
        return next
    }
}

extension EditProject.TextKey: MotionMovable {}
extension EditProject.ZoomKey: MotionMovable {}

extension EditProject.TextNote: KeyedThing {
    var place: MotionPlace {
        get { MotionPlace(x: x, y: y, size: size, opacity: opacity ?? 1, turn: turn ?? 0) }
        set {
            (x, y, size) = (newValue.x, newValue.y, newValue.size)
            (opacity, turn) = (newValue.opacity == 1 ? nil : newValue.opacity, newValue.turn == 0 ? nil : newValue.turn)
        }
    }

    var motion: MotionTrack? {
        get {
            track.flatMap { keys in
                MotionTrack(keys.map { MotionKey(atUs: $0.atUs, place: .init(x: $0.x, y: $0.y, size: $0.size ?? size, opacity: $0.opacity ?? opacity ?? 1, turn: $0.turn ?? turn ?? 0), ease: $0.ease) })
            }
        }
        set {
            guard let newValue else { return track = nil }
            let says = MotionWords(newValue, own: place)
            track = newValue.keys.map { key in
                .init(atUs: key.atUs, x: key.place.x, y: key.place.y, size: says.size ? key.place.size : nil, opacity: says.opacity ? key.place.opacity : nil,
                      turn: says.turn ? key.place.turn : nil, ease: key.ease)
            }
        }
    }
}

extension EditProject.MediaLayer: KeyedThing {
    var followsMovie: Bool { source == .movie }
    var place: MotionPlace {
        get { MotionPlace(x: x, y: y, size: width, opacity: opacity, turn: turn ?? 0) }
        set { (x, y, width, opacity, turn) = (newValue.x, newValue.y, newValue.size, newValue.opacity, newValue.turn == 0 ? nil : newValue.turn) }
    }

    var motion: MotionTrack? {
        get {
            track.flatMap { keys in
                MotionTrack(keys.map { MotionKey(atUs: $0.atUs, place: .init(x: $0.x, y: $0.y, size: $0.width, opacity: $0.opacity ?? opacity, turn: $0.turn ?? turn ?? 0), ease: $0.ease) })
            }
        }
        set {
            guard let newValue else { return track = nil }
            let says = MotionWords(newValue, own: place), old = track ?? []
            track = newValue.keys.map { key in
                .init(atUs: key.atUs, x: key.place.x, y: key.place.y, width: key.place.size, crop: MotionKeys.crop(old, atUs: key.atUs),
                      opacity: says.opacity ? key.place.opacity : nil, turn: says.turn ? key.place.turn : nil, ease: key.ease)
            }
        }
    }
}

extension EditProject.Zoom: KeyedThing {
    var place: MotionPlace {
        get { MotionPlace(x: focusX, y: focusY, size: scale) }
        set { (focusX, focusY, scale) = (newValue.x, newValue.y, newValue.size) }
    }

    var motion: MotionTrack? {
        get { track.flatMap { keys in MotionTrack(keys.map { MotionKey(atUs: $0.atUs, place: .init(x: $0.x, y: $0.y, size: $0.scale), ease: $0.ease) }) } }
        set { track = newValue?.keys.map { .init(atUs: $0.atUs, scale: $0.place.size, x: $0.place.x, y: $0.place.y, ease: $0.ease) } }
    }
}

/// Which numbers the keys of a thing have to say: the ones that differ from what the thing itself has.
private struct MotionWords {
    let size: Bool
    let opacity: Bool
    let turn: Bool

    init(_ track: MotionTrack, own: MotionPlace) {
        size = track.keys.contains { $0.place.size != own.size }
        opacity = track.keys.contains { $0.place.opacity != own.opacity }
        turn = track.keys.contains { $0.place.turn != own.turn }
    }
}

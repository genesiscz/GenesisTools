import Foundation

/// The sound of a join with a transition: the piece that leaves goes down while the next one comes up, over the length of
/// the transition, with equal power so that the loudness does not sink in the middle. Both sides then need more sound
/// than their pieces keep: the leaving piece plays on past its end and the next one starts before its start, as far as
/// the source has sound. Pure numbers; EditRenderer lays the sound by them, for the preview and for every export.
enum JoinSound {
    /// One join whose sound can cross: the two pieces beside it and half the transition's length.
    struct Crossing: Equatable {
        var outgoing: EditProject.Clip
        var incoming: EditProject.Clip
        var atUs: Int64
        var halfUs: Int64
    }

    /// A crossing as one source of sound can play it, in output microseconds.
    struct Window: Equatable {
        var outgoingID: String
        var incomingID: String
        var atUs: Int64
        var fromUs: Int64
        var toUs: Int64
    }

    /// How many straight ramps draw one quarter wave; at 8 the level is within 0.05 dB of the curve.
    static let steps: Int64 = 8

    /// What the sound does where `clip` follows `previous`: the join's own word, then the words cut out before the
    /// piece, then the edit's default. transitionJoins in fx.ts has the same rule.
    static func sound(of clip: EditProject.Clip, after previous: EditProject.Clip,
                      _ transitions: EditProject.Transitions) -> EditProject.TransitionSound {
        transitions.joins?[clip.id]?.sound ?? (previous.toUs != clip.fromUs ? clip.joinSound : nil) ?? transitions.default.sound ?? .fade
    }

    /// The sound of the join before a piece, and whether it is `cut` only because words were cut out there.
    static func sound(atJoinOf clip: String, in project: EditProject) -> (sound: EditProject.TransitionSound, forCutWords: Bool) {
        let clips = project.clips.filter { $0.sourceDurationUs > 0 }
        let settings = project.transitions ?? EditProject.Transitions()
        guard let at = clips.firstIndex(where: { $0.id == clip }), at > 0 else { return (settings.default.sound ?? .fade, false) }
        let piece = clips[at], previous = clips[at - 1]
        let forCutWords = settings.joins?[clip]?.sound == nil && previous.toUs != piece.fromUs && piece.joinSound == .cut
        return (sound(of: piece, after: previous, settings), forCutWords)
    }

    /// The joins whose sound crosses: those with a transition, unless its `sound` is `cut` or the sound goes straight on
    /// there (the same source at the same speed, which would only play itself twice).
    static func crossings(in project: EditProject) -> [Crossing] {
        let joins = Dictionary(TransitionLook.joins(in: project).map { ($0.clip, $0) }, uniquingKeysWith: { first, _ in first })
        guard let settings = project.transitions, !joins.isEmpty else { return [] }
        let clips = TimelineMap.placed(project).filter { $0.clip.sourceDurationUs > 0 }
        return zip(clips, clips.dropFirst()).compactMap { previous, next in
            guard let join = joins[next.clip.id], sound(of: next.clip, after: previous.clip, settings) != .cut,
                  previous.clip.toUs != next.clip.fromUs || previous.clip.speed != next.clip.speed else { return nil }
            return Crossing(outgoing: previous.clip, incoming: next.clip, atUs: next.outStartUs, halfUs: join.halfUs)
        }
    }

    /// The windows of `crossings` for a source whose sound runs over `sound` (source microseconds). Where a side has no
    /// more sound, the window ends at the join on that side, so the fade is over what there is. A window too short to be
    /// heard as a fade is left out, and that join stays a hard cut.
    static func windows(_ crossings: [Crossing], sound: Range<Int64>) -> [Window] {
        crossings.compactMap { crossing in
            func reach(_ sourceUs: Int64, speed: Double) -> Int64 {
                guard speed.isFinite, speed >= EditProject.slowestSound else { return 0 }
                return min(crossing.halfUs, Int64((Double(max(0, sourceUs)) / speed).rounded(.down)))
            }
            let head = reach(crossing.incoming.fromUs - sound.lowerBound, speed: crossing.incoming.speed)
            let tail = reach(sound.upperBound - crossing.outgoing.toUs, speed: crossing.outgoing.speed)
            guard head + tail >= Declick.halfUs * 2 else { return nil }
            return Window(outgoingID: crossing.outgoing.id, incomingID: crossing.incoming.id, atUs: crossing.atUs,
                          fromUs: crossing.atUs - head, toUs: crossing.atUs + tail)
        }
    }

    /// How much more of its source `clip` plays before its start and after its end.
    static func handles(of clip: EditProject.Clip, windows: [Window]) -> (headUs: Int64, tailUs: Int64) {
        let speed = clip.speed.isFinite && clip.speed > 0 ? clip.speed : 1
        let head = windows.first { $0.incomingID == clip.id }.map { $0.atUs - $0.fromUs } ?? 0
        let tail = windows.first { $0.outgoingID == clip.id }.map { $0.toUs - $0.atUs } ?? 0
        return (Int64((Double(head) * speed).rounded(.down)), Int64((Double(tail) * speed).rounded(.down)))
    }

    /// Which of the two tracks of a source holds the piece that starts at `outStartUs`: they take turns at each window,
    /// because the two sides of a window play at the same time.
    static func lane(outStartUs: Int64, windows: [Window]) -> Int {
        windows.count { $0.atUs <= outStartUs } % 2
    }

    /// The share of its volume that `lane` has at `us`. In window n the lane n % 2 goes down as a cosine and the other
    /// comes up as a sine, so the two powers always add up to one.
    static func level(lane: Int, atUs us: Int64, windows: [Window]) -> Double {
        var level = lane == 0 ? 1.0 : 0.0
        for (index, window) in windows.enumerated() {
            guard us > window.fromUs else { break }
            let leaves = index % 2 == lane
            guard us < window.toUs else {
                level = leaves ? 0 : 1
                continue
            }
            let angle = Double(us - window.fromUs) / Double(window.toUs - window.fromUs) * .pi / 2
            return leaves ? cos(angle) : sin(angle)
        }
        return level
    }

    /// The volume of `lane` over 0 to `lengthUs` as points with a straight ramp between each pair: the fades of the
    /// windows times the short dips at the hard cuts. One list for both, because AVFoundation refuses ramps that overlap.
    static func envelope(lane: Int, windows: [Window], dips: [(startUs: Int64, endUs: Int64, from: Double, to: Double)],
                         lengthUs: Int64) -> [(us: Int64, volume: Double)] {
        var times: Set<Int64> = [0, lengthUs]
        for window in windows {
            for step in 0...steps { times.insert(window.fromUs + (window.toUs - window.fromUs) * step / steps) }
        }
        for dip in dips { times.formUnion([dip.startUs, dip.endUs]) }
        return times.filter { $0 >= 0 && $0 <= lengthUs }.sorted().map { us in
            let dip = dips.first { us >= $0.startUs && us <= $0.endUs }.map {
                $0.from + ($0.to - $0.from) * Double(us - $0.startUs) / Double(max(1, $0.endUs - $0.startUs))
            } ?? 1
            return (us, level(lane: lane, atUs: us, windows: windows) * dip)
        }
    }
}

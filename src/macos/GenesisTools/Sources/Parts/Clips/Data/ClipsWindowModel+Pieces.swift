import Foundation

/// A stretch of the movie that plays. A clip that nobody cut inside is one of them.
struct ClipsPiece: Decodable, Equatable {
    let id: String
    var fromSec: Double
    var toSec: Double
    /// Its place in what plays, from 1; nil while the pieces play as the recording has them.
    var plays: Int? = nil
}

/// The place where two pieces meet, with what was taken out between them.
struct ClipsJoin: Equatable, Identifiable {
    /// The pieces on both sides.
    let before: String
    let after: String
    let from: Double
    let to: Double

    var id: String { after }
    var length: Double { to - from }
    /// Seconds are missing here; else the clip was only cut in two.
    var isOpen: Bool { length > 0.03 }
}

extension ClipsTrim {
    var joins: [ClipsJoin] {
        let pieces = pieces ?? []
        return zip(pieces, pieces.dropFirst()).map { ClipsJoin(before: $0.id, after: $1.id, from: $0.toSec, to: max($0.toSec, $1.fromSec)) }
    }
    var gaps: [ClosedRange<Double>] { joins.filter(\.isOpen).map { $0.from...$0.to } }

    /// What the person took out at a cut; an effect can have taken out more beside it.
    func own(_ join: ClipsJoin) -> Cut? { Self.inside(ownCuts, join) }
    func effect(_ join: ClipsJoin) -> Cut? { Self.inside(effectCuts, join) }
    private static func inside(_ cuts: [Cut]?, _ join: ClipsJoin) -> Cut? {
        join.isOpen ? cuts?.first { join.from - 0.05 <= $0.fromSec && $0.toSec <= join.to + 0.05 } : nil
    }
}

// What a person cuts inside a clip. Every change is one step, and an agent makes the same ones.
extension ClipsWindowModel {
    var pieces: [ClipsPiece] { clip.value?.trim?.pieces ?? [] }
    var joins: [ClipsJoin] { clip.value?.trim?.joins ?? [] }

    var takenPiece: ClipsPiece? { if case .piece(let id) = timeline.taken { pieces.first { $0.id == id } } else { nil } }
    var takenJoin: ClipsJoin? { if case .join(let id) = timeline.taken { joins.first { $0.id == id } } else { nil } }

    /// How long the clip is when it plays; the ends and the cuts are not in it.
    var playedSeconds: Double? {
        guard let detail = clip.value else { return nil }
        return pieces.isEmpty ? detail.clip.durationSec : pieces.reduce(0) { $0 + $1.toSec - $1.fromSec }
    }

    /// The second that the small pictures of the layouts show: the one on the stage, or the nearest one that is in the clip.
    var tileSecond: Double {
        let second = player.second
        let near = pieces.map { min(max(second, $0.fromSec), max($0.fromSec, $0.toSec - 0.1)) }
        return near.min { abs($0 - second) < abs($1 - second) } ?? second
    }

    /// The time line and the player leave out what was taken out.
    func followCuts() {
        let gaps = clip.value?.trim?.gaps ?? []
        if timeline.scale.gaps != gaps { timeline.scale = timeline.scale.with(gaps: gaps) }
        player.gaps = gaps
        if timeline.taken != nil, takenPiece == nil, takenJoin == nil { timeline.taken = nil }
    }

    /// Why there can be no cut at the playhead; nil when there can.
    var splitRefusal: String? {
        let second = player.second
        guard let piece = pieces.first(where: { $0.fromSec <= second && second <= $0.toSec }) else { return "The playhead stands on nothing that plays" }
        return second - piece.fromSec < 0.1 || piece.toSec - second < 0.1 ? "There is a cut here already. Move the playhead" : nil
    }

    /// S: two pieces at the playhead.
    func split() {
        guard isClip, clip.value != nil else { return }
        if let refusal = splitRefusal { return notice = Notice(text: refusal + ".") }
        let second = player.second
        timeline.range = nil
        change("Cut at \(ClipsTime.fine(second))") { [backend] id in try await backend.call(ClipsAPI.SplitPiece.self, .init(clipId: id, atSec: second)) }
    }

    /// Takes these seconds out. The rest closes up, and nothing else moves in time.
    func takeOut(_ range: ClosedRange<Double>) {
        let first = pieces.first?.fromSec ?? 0, last = pieces.last?.toSec ?? .infinity
        guard range.lowerBound > first + 0.1 || range.upperBound < last - 0.1 else { return notice = Notice(text: "That is the whole clip. D drops it.") }
        timeline.range = nil
        timeline.taken = nil
        if range.contains(player.second) { player.seek(range.upperBound < last - 0.05 ? range.upperBound : max(first, range.lowerBound - 1)) }
        change("Take Out \(Self.seconds(range.length))") { [backend] id in
            try await backend.call(ClipsAPI.CutPiece.self, .init(clipId: id, fromSec: range.lowerBound, toSec: range.upperBound))
        }
    }

    /// ⌫ on the timeline: the chosen stretch or piece goes out, a chosen cut closes. False when none is chosen.
    func removeTaken() -> Bool {
        if let range = timeline.range {
            takeOut(range)
        } else if let piece = takenPiece {
            takeOut(piece.fromSec...piece.toSec)
        } else if let join = takenJoin {
            close(join)
        } else {
            return false
        }
        return true
    }

    /// Moves one side of a cut to another second.
    func pull(_ join: ClipsJoin, isAfter: Bool, to second: Double) {
        let isBack = isAfter == (second < (isAfter ? join.to : join.from))
        let change = abs(second - (isAfter ? join.to : join.from))
        self.change("\(isBack ? "Bring Back" : "Take Out") \(Self.seconds(change))") { [backend] id in
            try await backend.call(ClipsAPI.PieceEdge.self, .init(clipId: id, piece: isAfter ? join.after : join.before, fromSec: isAfter ? second : nil, toSec: isAfter ? nil : second))
        }
    }

    /// The two pieces are one again, with all that was between them.
    func close(_ join: ClipsJoin) {
        timeline.taken = nil
        if let own = clip.value?.trim?.own(join) {
            return change("Bring Back \(Self.seconds(own.toSec - own.fromSec))") { [backend] id in
                try await backend.call(ClipsAPI.PieceBack.self, .init(clipId: id, fromSec: own.fromSec, toSec: own.toSec))
            }
        }
        change(join.isOpen ? "Bring Back \(Self.seconds(join.length))" : "Close the Cut") { [backend] id in
            try await backend.call(ClipsAPI.JoinPieces.self, .init(clipId: id, atSec: join.from))
        }
    }
}

extension ClipsAPI {
    enum SplitPiece: ClipsMethod {
        static let name = "piece.split"
        struct Params: Encodable { let clipId: String; let atSec: Double }
        typealias Result = EditAnswer
    }

    enum CutPiece: ClipsMethod {
        static let name = "piece.cut"
        struct Part: Encodable { let fromSec: Double; let toSec: Double }
        /// `also`: more parts of the same step.
        struct Params: Encodable { let clipId: String; let fromSec: Double; let toSec: Double; var also: [Part]? }
        typealias Result = EditAnswer
    }

    enum PieceEdge: ClipsMethod {
        static let name = "piece.edge"
        struct Params: Encodable { let clipId: String; let piece: String; let fromSec: Double?; let toSec: Double? }
        typealias Result = EditAnswer
    }

    /// One cut of the person plays again. What an effect took out beside it stays out.
    enum PieceBack: ClipsMethod {
        static let name = "piece.back"
        struct Params: Encodable { let clipId: String; let fromSec: Double; let toSec: Double }
        typealias Result = EditAnswer
    }

    enum JoinPieces: ClipsMethod {
        static let name = "piece.join"
        struct Params: Encodable { let clipId: String; let atSec: Double }
        typealias Result = EditAnswer
    }
}

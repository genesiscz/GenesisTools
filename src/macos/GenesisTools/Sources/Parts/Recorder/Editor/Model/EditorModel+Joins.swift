import SwiftUI

/// The place where one piece of the edit goes over into the next.
struct EditJoin: Identifiable, Equatable {
    /// The piece that starts here: the edit keeps a transition under its id.
    var id: String { after.id }
    /// 1 for the first join of the edit.
    let number: Int
    let atUs: Int64
    let before: EditProject.Clip
    let after: EditProject.Clip
    /// What the join plays: its own transition, or the one of all joins. A split plays none, so it is a cut.
    let transition: EditProject.Transition
    let isOwn: Bool
    /// The movie goes on here without a gap, and nobody asked for a transition: a split, which nobody sees.
    let isSplit: Bool

    /// How much of the movie is left out here; below 0 it jumps back.
    var awayUs: Int64 { after.fromUs - before.toUs }
    /// The longest transition that has room: half of each neighbour, on both sides.
    var roomMs: Int { Int(min(before.outputDurationUs, after.outputDurationUs) / 1000) }

    func isEdge(of piece: String?) -> Bool { piece == before.id || piece == after.id }

    /// Every one in the order of playing. The rule is `transitionJoins` of fx.ts, with the splits in it.
    static func all(_ project: EditProject) -> [EditJoin] {
        let settings = project.transitions
        var joins: [EditJoin] = [], at: Int64 = 0, previous: EditProject.Clip?
        for clip in project.clips where clip.sourceDurationUs > 0 {
            if let previous {
                let own = settings?.joins?[clip.id], isSplit = own == nil && previous.toUs == clip.fromUs
                joins.append(EditJoin(number: joins.count + 1, atUs: at, before: previous, after: clip,
                                      transition: own ?? (isSplit ? nil : settings?.default) ?? .init(look: EditProject.Transition.cut), isOwn: own != nil, isSplit: isSplit))
            }
            at += clip.outputDurationUs
            previous = clip
        }
        return joins
    }
}

/// Which joins a change is for.
enum JoinScope: Equatable {
    case one(String)
    /// Every join, and each cut that is made later.
    case all
}

/// The transitions of the edit, as the Transitions page writes them.
extension EditorModel {
    var joins: [EditJoin] { EditJoin.all(project) }

    /// The joins that a person sees: a split alone plays straight on.
    var seenJoins: [EditJoin] { joins.filter { !$0.isSplit } }

    func shape(of join: EditJoin) -> EditProject.TransitionShape? { project.transitions?.shape(of: join.transition) }

    // MARK: A look

    /// Gives joins a look of the library or of the edit, with its own length.
    func setTransition(_ look: EditOp.TransitionLookChoice, ms: Int? = nil, sound: EditProject.TransitionSound? = nil, for scope: JoinScope) {
        let ops = Self.transitionOps(look, ms: ms, for: scope, joins: joins).map { op in
            var op = op
            if op.kind != .default { op.sound = sound }
            return EditOp.transition(op)
        }
        edit(ops)
    }

    nonisolated static func transitionOps(_ look: EditOp.TransitionLookChoice, ms: Int?, for scope: JoinScope, joins: [EditJoin]) -> [EditOp.Transition] {
        guard scope == .all else {
            guard case .one(let clip) = scope else { return [] }
            return [EditOp.Transition(look: look, ms: ms, clip: clip)]
        }
        // One rule for all, and nothing of its own at a join. Where the movie goes on, only an own transition plays: these are
        // the parts of a joined movie.
        return [EditOp.Transition(look: look, ms: ms)] + joins.filter(\.isOwn).map { join in
            join.awayUs == 0 ? EditOp.Transition(look: look, ms: ms, clip: join.id) : EditOp.Transition(kind: .default, clip: join.id)
        }
    }

    /// The transition of one join everywhere, with every number that was changed.
    func useAtAllJoins(_ join: EditJoin) {
        // The join's sound goes with it; `fade` is said, because the service keeps what a place had otherwise.
        // Only what the transition says: a piece that starts at once for its cut words does not make every join cut.
        let sound = join.transition.sound ?? project.transitions?.default.sound ?? .fade
        setTransition(.id(join.transition.lookID), ms: join.transition.ms, sound: sound, for: .all)
        show("All \(Plural.count(seenJoins.count, "join")) play this now.", error: false)
    }

    /// Another look at each join, never the same one twice in a row.
    func mixTransitions(_ looks: [EditOp.TransitionLookChoice], seed: UInt64 = .random(in: 0 ... .max)) {
        let joins = seenJoins, order = Self.mixed(looks.count, over: joins.count, seed: seed)
        guard !order.isEmpty else { return }
        edit(zip(joins, order).map { .transition(EditOp.Transition(look: looks[$1], clip: $0.id)) })
    }

    /// For each of `places` the number of a look: every look once before one comes again, and no two neighbours alike.
    nonisolated static func mixed(_ looks: Int, over places: Int, seed: UInt64) -> [Int] {
        guard looks > 0 else { return [] }
        var state = seed, order: [Int] = []
        // SplitMix64: the same seed mixes the same way, on every Mac.
        func next(_ limit: Int) -> Int {
            state &+= 0x9E37_79B9_7F4A_7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
            z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
            return Int((z ^ (z >> 31)) % UInt64(limit))
        }
        while order.count < places {
            var round = Array(0..<looks)
            for at in stride(from: looks - 1, to: 0, by: -1) { round.swapAt(at, next(at + 1)) }
            if looks > 1, round.first == order.last { round.swapAt(0, 1 + next(looks - 1)) }
            order += round
        }
        return Array(order.prefix(places))
    }

    // MARK: The numbers

    /// Changes the numbers of what joins play now. A join gets its own copy of the look, so that no other one changes with it.
    func changeTransition(_ scope: JoinScope, _ change: (inout EditProject.Transition, inout EditProject.TransitionShape) -> Void) {
        setLooks { project in
            var settings = project.transitions ?? EditProject.Transitions()
            switch scope {
            case .all: settings.changeAll(change)
            case .one(let clip): settings.change(clip, change)
            }
            project.transitions = settings
        }
    }

    // MARK: Playing

    /// Plays from a second before the join to a second after it.
    func play(_ join: EditJoin) {
        let aroundUs = Int64(join.transition.ms) * 500 + 1_000_000
        play(fromUs: join.atUs - aroundUs, untilUs: join.atUs + aroundUs)
    }

    // MARK: Names

    /// What plays from a piece on: the chapter that starts with it.
    func pieceName(_ clip: EditProject.Clip) -> String? {
        project.markers?.first { abs($0.atUs - clip.fromUs) < 200_000 && !$0.label.isEmpty }?.label
    }

    /// What is on both sides of a join, or how much it leaves out.
    func neighbours(_ join: EditJoin) -> String {
        if let after = pieceName(join.after) { return [pieceName(join.before), after].compactMap { $0 }.joined(separator: ", ") }
        if join.awayUs == 0 { return "nothing is out" }
        return join.awayUs > 0 ? "\(Self.seconds(join.awayUs)) out" : "goes back \(Self.seconds(-join.awayUs))"
    }
}

extension EditProject.Transitions {
    /// The ids that joins name now, each with how many name it.
    private var named: [String: Int] {
        ([`default`] + (joins ?? [:]).values).reduce(into: [:]) { $0[$1.lookID, default: 0] += 1 }
    }

    /// One join gets its own numbers.
    mutating func change(_ clip: String, _ change: (inout EditProject.Transition, inout EditProject.TransitionShape) -> Void) {
        var own = joins?[clip] ?? `default`
        guard let before = shape(of: own) else { return }
        var after = before
        change(&own, &after)
        if after != before {
            let isShared = (named[own.lookID] ?? 0) > (joins?[clip] == nil ? 0 : 1)
            rename(&own, to: isShared ? freeID(own.lookID) : own.lookID, with: &after)
        }
        joins = (joins ?? [:]).merging([clip: own]) { $1 }
        forgetUnnamed()
    }

    /// Every join keeps its look, and each look gets the change.
    mutating func changeAll(_ change: (inout EditProject.Transition, inout EditProject.TransitionShape) -> Void) {
        let old = self
        func changed(_ transition: EditProject.Transition, _ settings: inout EditProject.Transitions) -> EditProject.Transition {
            var next = transition
            guard let before = old.shape(of: transition) else { return transition }
            var after = before
            change(&next, &after)
            if after != before { settings.rename(&next, to: next.lookID, with: &after) }
            return next
        }
        let all = changed(old.default, &self)
        `default` = all
        for (clip, transition) in old.joins ?? [:] {
            let own = changed(transition, &self)
            joins?[clip] = own
        }
    }

    /// Numbers of a person's own are a copy that knows its origin.
    private mutating func rename(_ transition: inout EditProject.Transition, to id: String, with shape: inout EditProject.TransitionShape) {
        shape.from = shape.from ?? .init(style: transition.lookID, revision: 1)
        transition.look = id
        transition.kind = EditProject.TransitionKind(rawValue: id) ?? .crossfade
        looks = (looks ?? [:]).merging([id: shape]) { $1 }
    }

    private func freeID(_ id: String) -> String {
        let base = looks?[id]?.from?.style ?? id
        return (2...).lazy.map { "\(base)-\($0)" }.first { looks?[$0] == nil } ?? base
    }

    private mutating func forgetUnnamed() {
        let named = named
        looks = looks?.filter { named[$0.key] != nil }
    }
}

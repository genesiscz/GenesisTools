import Foundation

/// What the timeline draws for one clip. A value: the view redraws when it changes.
struct TimelineContent: Equatable {
    /// An effect of a clip, drawn from its first to its last second.
    struct Bar: Equatable {
        let id: String
        let title: String
        let from: Double
        let to: Double
        let state: ClipsProposal.State
        var row: Int
        /// The kind of an effect, for its sign.
        var tint = ClipsReason.game
        /// The sign of the effect itself, when it has one.
        var own: String?
        var lane = TimelineLane.effects
        /// The tool that owns it, for its colour.
        var tool = EditorToolID.effects
        /// What a click chooses.
        var kind = ClipsKind.effect
        /// What a drag may do with it.
        var moves = false
        var stretches = false
        var copies = false
        /// When it has a key, in seconds of the clip.
        var keys: [Double] = []
        var ref: ItemRef { ItemRef(kind: kind, id: id) }
        /// The sign in the block. What has no reason of its own, as a picture, has the sign of its tool and never an empty dot.
        var symbol: String { own ?? (tint == .other ? ToolNames[tool].symbol : tint.symbol) }
    }

    let duration: Double
    var bars: [Bar] = []
    /// The words of the clip, how they stand together, and whether the clip shows them.
    var words: [ClipsSpoken] = []
    var showsWords = true
    var phrases: [TimelineWords.Phrase] = []
    /// Every rude word by itself, hidden or heard.
    var rude: [Rude] = []
    /// Where music plays that another person owns.
    var music: [ClosedRange<Double>] = []
    /// The lane of the open tool.
    var focus: TimelineLane?
    /// Where the condition of the selected effect holds.
    var moments: [ClipsMoment] = []
    /// The layouts one after the other; empty for a clip that is arranged in one way.
    var scenes: [Scene] = []
    /// The seconds that play; nil when nobody can move them.
    var trim: ClosedRange<Double>?
    /// How far the ends can go, and where they like to stand.
    var room: ClipsTrim?
    /// Where the clip was cut inside.
    var joins: [ClipsJoin] { room?.joins ?? [] }
    /// The place of each piece in what plays; empty while they play as the recording has them.
    var order: [String: Int] { Dictionary(uniqueKeysWithValues: (room?.pieces ?? []).compactMap { piece in piece.plays.map { (piece.id, $0) } }) }
    /// Where the clip starts, ends and goes on after a cut.
    var edges: [Double] { joins.map(\.to) + [trim?.lowerBound, trim?.upperBound].compactMap { $0 } }
    /// The titles of the effects that took something out, by the id of the cut.
    var cutters: [String: String] = [:]

    /// Who took out what is missing at a cut.
    @MainActor func says(_ join: ClipsJoin) -> String {
        guard join.isOpen else { return "A cut at \(ClipsTime.fine(join.from))" }
        if let own = room?.own(join) { return "You cut \(ClipsWindowModel.seconds(own.toSec - own.fromSec)) here" }
        let length = ClipsWindowModel.seconds(join.length)
        return cutters[join.id].map { "\($0) took \(length) out here" } ?? "\(length) are out here"
    }

    var barRows: Int { (bars.map(\.row).max() ?? -1) + 1 }

    /// The effects of a clip as blocks, packed so that no two of a row overlap; the short ones stand on top. The layout and
    /// the captions have questions of their own, and a warning is no effect.
    init(clip: ClipsDetail, titles: [String: String], tints: [String: ClipsReason] = [:], moments: [ClipsMoment] = [], scene shown: String? = nil, items: [ClipsItem] = [], notes: Set<String> = [],
         tool: EditorToolID? = nil, rude: [Rude] = []) {
        let span = HubPerf.begin("clips.timeline.content", "\(clip.words?.count ?? 0) words \(items.count) items")
        defer { span.end() }
        focus = TimelineLane.of(tool: tool)
        duration = clip.clip.durationSec
        words = clip.words ?? []
        showsWords = clip.captions?.state == .accepted
        music = clip.proposals.filter { $0.effect == "music-warning" && $0.toSec > $0.atSec }.map { $0.atSec...$0.toSec }
        let joins = clip.trim?.joins ?? [], gaps = clip.trim?.gaps ?? []
        phrases = TimelineWords.phrases(words, joins: joins)
        func isOut(_ from: Double, _ to: Double) -> Bool { gaps.contains { $0.lowerBound - 0.01 <= from && to <= $0.upperBound + 0.01 } }
        self.moments = moments.filter { !isOut($0.fromSec, $0.toSec) }
        self.rude = rude.filter { !isOut($0.from, $0.to) }
        if let spans = clip.spans {
            let isIdea = clip.isLayoutIdea
            scenes = spans.map { Scene(id: $0.id, title: ClipsWords.layout($0.layout), say: $0.say, from: $0.fromSec, to: $0.toSec, isUnsure: $0.isUnsure, isShown: $0.id == shown, isIdea: isIdea) }
        }
        room = clip.trim
        for join in joins {
            guard let id = clip.trim?.effect(join)?.id, let effect = clip.proposals.first(where: { $0.id == id })?.effect else { continue }
            cutters[join.id] = titles[effect] ?? ClipsWords.effect(effect)
        }
        trim = clip.trim.flatMap { $0.fromSec < $0.toSec ? $0.fromSec...$0.toSec : nil }
        for proposal in clip.proposals.sorted(by: { ($0.toSec - $0.atSec, $0.atSec) < ($1.toSec - $1.atSec, $1.atSec) })
        where proposal.state != .dropped && !ClipsWindowModel.asked.contains(proposal.effect) && !ClipsWindowModel.warnings.contains(proposal.effect) && !isOut(proposal.atSec, proposal.toSec) {
            let isHook = proposal.effect == ClipsWindowModel.hookEffect
            // Taken apart it is no block any more: each of its parts stands in its own lane.
            guard proposal.apart != true else { continue }
            place(Bar(id: proposal.id, title: isHook ? clip.hook?.text ?? titles[proposal.effect] ?? "Hook" : titles[proposal.effect] ?? ClipsWords.effect(proposal.effect),
                      from: proposal.atSec, to: proposal.toSec, state: proposal.state, row: 0, tint: isHook ? .shout : tints[proposal.effect] ?? .other, own: isHook ? nil : EffectPicture.sign(of: proposal.effect),
                      lane: isHook ? .text : .effects, tool: isHook ? .text : .effects,
                      moves: proposal.may?.move ?? false, stretches: proposal.may?.stretch ?? false,
                      copies: proposal.may?.move == true && clip.effects?.first { $0.effect == proposal.effect }?.notByHand == nil))
        }
        for item in items.sorted(by: { ($0.toSec - $0.fromSec, $0.fromSec) < ($1.toSec - $1.fromSec, $1.fromSec) }) where item.by.who != .effect && !isOut(item.fromSec, item.toSec) {
            guard let lane = TimelineLane.of(kind: item.kind) else { continue }
            let isNote = item.look.map(notes.contains) == true, isSound = lane == .music
            place(Bar(id: item.id, title: item.title, from: item.fromSec, to: max(item.toSec, item.fromSec + (isSound ? 0.6 : 0.1)), state: .accepted, row: 0, tint: Self.sign(item.kind), lane: lane,
                      tool: isNote ? .notes : Self.tool(item.kind), kind: isNote ? ClipsKind.note : item.kind, moves: item.kind != "mute" && item.kind != "music", stretches: !isSound, keys: item.keys?.map(\.at) ?? []))
        }
    }

    /// Puts a block into the first row of its lane that has room for it.
    private mutating func place(_ bar: Bar) {
        var bar = bar
        let there = bars.filter { $0.lane == bar.lane }
        bar.row = (0...).first { row in !there.contains { $0.row == row && $0.from < bar.to && $0.to > bar.from } } ?? 0
        bars.append(bar)
    }

    /// The tool that owns an element of this kind.
    static func tool(_ kind: String) -> EditorToolID {
        switch kind {
        case "zoom": .zoom
        case "layer": .picture
        case "shape": .mark
        case "redaction": .hide
        case "voiceover", "music", "mute": .sound
        default: .text
        }
    }

    private static func sign(_ kind: String) -> ClipsReason { kind == "text" ? .shout : kind == "zoom" ? .game : ["voiceover", "music", "mute"].contains(kind) ? .sound : .other }
}

/// Words for the ids of the service.
enum ClipsWords {
    /// A title for more than one line: "100 000 Kč" stays one piece, so that no line ends inside a number or before its unit.
    static func title(_ words: String) -> String {
        words.replacingOccurrences(of: #"(?<=\d) (?=\d{3}(?!\d)|(?:Kč|Eur|EUR|€|%)(?!\w))"#, with: "\u{00A0}", options: .regularExpression)
    }

    /// "head-center" as "Head center", for an effect whose title is not known yet.
    static func effect(_ id: String) -> String {
        let words = id.replacingOccurrences(of: "-", with: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }

    /// The layouts of src/clips/lib/scenes/layouts.ts by their names.
    static func layout(_ id: String) -> String {
        ["split": "Face on top", "camera-below": "Face below", "half": "Half and half", "game-full": "Only the game", "camera-full": "Only the face", "camera-wide": "Whole camera",
         "whole": "Whole picture", "small-camera": "Face in a card", "round-camera": "Round camera", "watching": "He watches", "two-cameras": "Two cameras", "two-people": "Two people",
         "speaker": "The one who speaks", "two-games": "Two games", "detail": "Detail", "as-streamed": "As it was streamed", "game-corner": "Face in a corner", "face-beside": "Face beside the game",
         "face-fills": "Only the face", "two-halves": "Two people", "two-windows": "Two cameras"][id] ?? effect(id)
    }

    static func site(_ id: String) -> String {
        switch id {
        case "twitch": "Twitch"
        case "kick": "Kick"
        case "youtube": "YouTube"
        case "tiktok": "TikTok"
        case "instagram": "Instagram"
        case "facebook": "Facebook"
        default: id
        }
    }
}
